/**
 * `@apsis-ai/llm-pi`: Apsis's drop-in replacement for `@deepseek-ai/dsh-llm-pi-ai`
 * powered by `@earendil-works/pi-ai@^1.10.0`.
 *
 * Preserves 100% compatibility with `settingsNs: 'llm-pi-ai'`, `.credentials.yaml`
 * `RECORD_SCOPE = 'llm-pi-ai'`, and `ReplayEnvelope` v2, while adding:
 * - Dual-layer protocol-gated model catalog hot-refresh (`$DSH_HOME/storages/pi-catalog-cache.json`)
 * - Zero-patch Gemini OpenAI-compat `thought_signature` capture & replay
 * - Opt-in `googleAiUltra` custom OAuth client seam (zero bundled credentials)
 * - Fail-closed Host diagnostics & catalog refresh endpoints
 *
 * @module @apsis-ai/llm-pi
 */

import type { IncomingMessage } from 'node:http'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-authorization'
import type {} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-settings'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import { credentialRef, normalizeApiKey, type ApiKeyRejection } from '@deepseek-ai/dsh-credentials'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import {
  INVALID_CREDENTIAL_CODE,
  LlmError,
  resolveImageAttachmentAccess,
  type AdapterRegistrationHandle,
  type DirectoryRegistrationHandle,
  type LlmConfigurableProvider,
} from '@deepseek-ai/dsh-llm'
import { deepEqualJson } from '@deepseek-ai/dsh-util-values'
import { PI_AI_VERSION } from '@earendil-works/pi-ai'
import { PiAiAdapter } from './adapter.js'
import { authContextFrom, credentialStoreFrom } from './auth.js'
import {
  catalogProvider,
  catalogProviderIds,
  PiCatalogRegistry,
} from './catalog.js'
import {
  DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
  DEFAULT_CATALOG_REFRESH_TIMEOUT_MS,
  isValidHttpUrl,
  OMITTED_COST_SYMBOL,
  PiCatalogCacheManager,
} from './catalog-cache.js'
import {
  assertSafeRawProviderConfig,
  assertServiceable,
  Config,
  resolveConfinedCatalogCachePath,
  resolveProfiles,
} from './config.js'
import type { ResolvedPiAiProviderProfile } from './config.js'
import { discoverModels } from './discovery.js'
import type { StoredModelDiscoveryProfile } from './discovery.js'
import {
  GOOGLE_AI_ULTRA_PRIVACY_NOTICE,
  GOOGLE_AI_ULTRA_PROVIDER_ID,
  resolveGoogleAiUltra,
} from './google-ai-ultra.js'
import { registerProviderFlow } from './login.js'
import { captureMedia } from './media.js'
import { providerDefaultsOf } from './provider-data.js'
import type {
  ApsisLlmPiService,
  ApsisLlmPiSnapshot,
  CatalogCacheSnapshot,
  CatalogRefreshOutcome,
  GoogleAiUltraPrivacyNotice,
  GoogleAiUltraStatus,
  PiAiRequestHeaderContext,
  RefreshCatalogOptions,
} from './types.js'
import { mountLlmPiWebRoutes, type LlmPiWebBridgeHandle } from './web-routes.js'

export { PiAiAdapter } from './adapter.js'
export type { PiAiAdapterOptions, PiAiAuthInjection } from './adapter.js'
export { RECORD_SCOPE, recordKeyFor } from './auth.js'
export {
  catalogModels,
  catalogProvider,
  catalogProviderIds,
  defaultCatalogRegistry,
  isKnownChatApi,
  KNOWN_CHAT_APIS,
  knownCompatFieldsForApi,
  PiAiCatalogError,
  PiCatalogRegistry,
} from './catalog.js'
export {
  CATALOG_CACHE_SCHEMA_VERSION,
  DEFAULT_CATALOG_CACHE_FILENAME,
  DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
  DEFAULT_CATALOG_REFRESH_TIMEOUT_MS,
  isValidHttpUrl,
  parseAndValidateCatalogPayload,
  PiCatalogCacheManager,
  sanitizeUrlForDisplay,
} from './catalog-cache.js'
export type { CatalogRefreshConfig, ParsedCatalogOverlay, PiCatalogCacheDocument } from './catalog-cache.js'
export {
  assertSafeRawProviderConfig,
  assertServiceable,
  assertValidExtensionConfig,
  Config,
  CUSTOM_PROVIDER_ID_PATTERN,
  FORBIDDEN_CONFIG_OBJECT_KEYS,
  isForbiddenConfigObjectKey,
  isForbiddenHeaderValue,
  resolveConfinedCatalogCachePath,
  resolveProfiles,
} from './config.js'
export type {
  GoogleAiUltraConfig,
  Options,
  PiAiCompatProfile,
  PiAiModality,
  PiAiModelOverride,
  PiAiModelProfile,
  PiAiProviderProfile,
  PiAiReasoningEfforts,
  PiAiThinkingFormat,
  ResolvedPiAiProviderProfile,
} from './config.js'
export { discoverModels } from './discovery.js'
export type { StoredModelDiscoveryProfile } from './discovery.js'
export {
  collectGeminiReplaySignatures,
  createGeminiThoughtSignatureTracker,
  hasReplayableGeminiSignatures,
  injectGeminiReplaySignatures,
  isLegacyEncryptedReasoningDetail,
} from './gemini-openai-compat.js'
export type { GeminiAssistantReplayTurn, GeminiToolCallReplayEntry } from './gemini-openai-compat.js'
export {
  assertValidGoogleAiUltraConfig,
  GOOGLE_AI_ULTRA_PRIVACY_NOTICE,
  GOOGLE_AI_ULTRA_PROVIDER_ID,
  GOOGLE_AI_ULTRA_TERMS_URL,
  resolveGoogleAiUltra,
} from './google-ai-ultra.js'
export type { ResolvedGoogleAiUltra } from './google-ai-ultra.js'
export { registerPiAiFlows, registerProviderFlow } from './login.js'
export { supportedProtocols } from './provider.js'
export {
  LLM_PI_CATALOG_REFRESH_PATH,
  LLM_PI_SNAPSHOT_PATH,
  type ApsisLlmPiService,
  type ApsisLlmPiSnapshot,
  type CatalogCacheSnapshot,
  type CatalogRefreshOutcome,
  type GoogleAiUltraPrivacyNotice,
  type GoogleAiUltraStatus,
  type PiAiRequestHeaderContext,
  type RefreshCatalogOptions,
} from './types.js'
export { mountLlmPiWebRoutes, type LlmPiWebBridgeHandle } from './web-routes.js'

export const name = 'llm-pi-ai'
export const inject = ['llm']

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisLlmPi: ApsisLlmPiService
  }

  interface Events {
    /**
     * Prepare headers for one pi-ai inference call, excluding model discovery.
     * @mode waterfall
     */
    'llm-pi-ai/request-headers'(request: PiAiRequestHeaderContext, headers: Headers, next: () => Headers): Headers
  }
}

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

const NS = 'llm-pi-ai'

function readVolatile<T>(field: Volatile<T> | T | undefined, fallback: T): T {
  if (field !== null && typeof field === 'object' && 'get' in field && typeof field.get === 'function') {
    const val = (field as { get(): unknown }).get()
    return val === undefined ? fallback : (val as T)
  }
  return field === undefined ? fallback : (field as T)
}

function registrationFacts(
  profiles: ReadonlyMap<string, ResolvedPiAiProviderProfile>,
  ultraActive: boolean,
): unknown {
  return [...profiles.entries()]
    .filter(([provider]) => provider !== GOOGLE_AI_ULTRA_PROVIDER_ID || ultraActive)
    .map(([provider, profile]) => ({
      provider,
      displayName: profile.displayName,
      retryPolicy: profile.retryPolicy,
    }))
    .sort((left, right) => left.provider.localeCompare(right.provider))
}

function directoryEntries(
  profiles: ReadonlyMap<string, ResolvedPiAiProviderProfile>,
  settingsNs: string,
  registry: PiCatalogRegistry,
  ultraActive: boolean,
): LlmConfigurableProvider[] {
  const entries = new Map<string, LlmConfigurableProvider>()
  const declare = (provider: string, displayName: string, error?: string): void => {
    const installed = catalogProvider(provider, registry)
    entries.set(provider, {
      provider,
      displayName,
      settingsNs,
      settingsPath: ['providers', provider],
      declared: installed === undefined,
      ...(installed === undefined ? {} : providerDefaultsOf(installed)),
      ...(error === undefined ? {} : { error }),
    })
  }
  for (const provider of catalogProviderIds(registry)) declare(provider, provider)
  for (const [provider, profile] of profiles) {
    if (provider === GOOGLE_AI_ULTRA_PROVIDER_ID && !ultraActive) continue
    declare(provider, profile.displayName, profile.catalogError)
  }
  return [...entries.values()]
}

function providerModelSignature(profile: ResolvedPiAiProviderProfile): string {
  const models = profile.piProvider?.getModels() ?? []
  return JSON.stringify({
    defaultReasoning: profile.reasoning ?? null,
    configuredMaxTokens: [...profile.configuredMaxTokens.entries()].sort(([a], [b]) => a.localeCompare(b)),
    models: models.map(m => ({
      id: m.id,
      name: m.name,
      api: m.api,
      baseUrl: m.baseUrl,
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens,
      input: m.input,
      reasoning: m.reasoning,
      thinkingLevelMap: m.thinkingLevelMap ?? null,
      compat: m.compat ?? null,
      inputLimits: m.inputLimits ?? null,
      promptCache: m.promptCache ?? null,
      samplingParams: m.samplingParams ?? null,
      samplingParamsByThinkingLevel: m.samplingParamsByThinkingLevel ?? null,
    })),
  })
}

/** Register one generic pi-ai adapter for all configured provider routes. */
export function apply(ctx: Context, config: Config): void {
  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  const settingsNs = ctx.fiber.entry?.options.id ?? NS

  const catalogRegistry = new PiCatalogRegistry()
  const cachePath = resolveConfinedCatalogCachePath(config.catalogCachePath)

  let disposed = false
  let lastRaw: Record<string, import('./config.js').PiAiProviderProfile> | undefined
  let lastCatalogGeneration = -1
  let memoized: ReadonlyMap<string, ResolvedPiAiProviderProfile> | undefined

  const profiles = (): ReadonlyMap<string, ResolvedPiAiProviderProfile> => {
    const raw = readVolatile(config.providers, {})
    const gen = catalogRegistry.generation
    if (raw === lastRaw && gen === lastCatalogGeneration && memoized !== undefined) return memoized
    const next = resolveProfiles(
      structuredClone(raw) as import('./config.js').Options['providers'],
      'deferred',
      catalogRegistry,
    )
    lastRaw = raw
    lastCatalogGeneration = gen
    memoized = next
    return next
  }

  let googleAiUltraStatus: GoogleAiUltraStatus = {
    enabled: false,
    termsAccepted: false,
    credentialsConfigured: false,
    active: false,
    notice: GOOGLE_AI_ULTRA_PRIVACY_NOTICE,
  }
  let googleAiUltraFingerprint: string | undefined
  let googleAiUltraSyncSeq = 0
  let googleAiUltraAbortController = new AbortController()
  let authorizationCtx: Context | undefined
  let disposeGoogleAiUltraFlow: (() => void) | undefined
  let webBridge: LlmPiWebBridgeHandle | undefined
  let refreshTimer: ReturnType<typeof setInterval> | undefined
  let refreshTimerKey = ''
  const lifecycleAbort = new AbortController()

  let directory: DirectoryRegistrationHandle | undefined
  let directoryFacts: unknown
  let registration: AdapterRegistrationHandle | undefined
  let registeredFacts: unknown
  const lastActiveModelSignatures = new Map<string, string>()

  const notifyActiveModelUpdates = (candidateProviders?: readonly string[]): void => {
    const current = profiles()
    const candidateSet = candidateProviders === undefined ? undefined : new Set(candidateProviders)
    const changedActive: string[] = []

    for (const key of [...lastActiveModelSignatures.keys()]) {
      if (!current.has(key)) lastActiveModelSignatures.delete(key)
    }

    for (const [provider, profile] of current) {
      const nextSig = providerModelSignature(profile)
      const prevSig = lastActiveModelSignatures.get(provider)
      lastActiveModelSignatures.set(provider, nextSig)
      if (prevSig !== undefined && prevSig !== nextSig) {
        if (candidateSet === undefined || candidateSet.has(provider)) {
          changedActive.push(provider)
        }
      }
    }

    for (const provider of changedActive) {
      try {
        ctx.emit('llm/models-updated', provider)
      } catch (err) {
        ctx.logger.warn('llm-pi-ai: failed to emit llm/models-updated for "%s": %s', provider, String(err))
      }
    }
  }

  let handleCatalogTopologyChange = (_candidateProviders?: readonly string[]): void => {}

  const cacheManager = new PiCatalogCacheManager({
    cachePath,
    registry: catalogRegistry,
    onOverlayChanged: changedProviders => {
      handleCatalogTopologyChange(changedProviders)
    },
    logger: ctx.logger,
  })

  // Cold-load validated overlay cache synchronously before initial profile resolution.
  cacheManager.loadFromDiskSync()

  const initialProfiles = profiles()
  for (const [provider, profile] of initialProfiles) {
    lastActiveModelSignatures.set(provider, providerModelSignature(profile))
  }

  ctx.on('internal/config', (fiber, next) => {
    const raw: unknown = next()
    if (fiber !== ctx.fiber) return raw
    assertSafeRawProviderConfig(raw)
    const candidate = Config(raw as import('./config.js').Options)
    assertServiceable(
      {
        providers: structuredClone(readVolatile(candidate.providers, {})),
        catalogRefresh: structuredClone(readVolatile(candidate.catalogRefresh, {})),
        googleAiUltra: structuredClone(readVolatile(candidate.googleAiUltra, {})),
        ...(candidate.catalogCachePath === undefined ? {} : { catalogCachePath: candidate.catalogCachePath }),
      } as import('./config.js').Options,
      {
        providers: structuredClone(readVolatile(config.providers, {})),
        catalogRefresh: structuredClone(readVolatile(config.catalogRefresh, {})),
        googleAiUltra: structuredClone(readVolatile(config.googleAiUltra, {})),
        ...(config.catalogCachePath === undefined ? {} : { catalogCachePath: config.catalogCachePath }),
      } as import('./config.js').Options,
      catalogRegistry,
    )
    return raw
  })

  const resolveCredentialRefValue = async (refName: string): Promise<string | undefined> => {
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
      return (await credentials.resolve(credentialRef(refName)))?.value
    }
    return launchEnvironmentOf(ctx).get(refName)?.value
  }

  const resolveApiKey = async (
    provider: string,
    profile: ResolvedPiAiProviderProfile,
  ): Promise<string | undefined> => {
    const ref = profile.apiKeyEnv
    if (ref === undefined) {
      if (profile.usesCustomNonOfficialOrigin) {
        if (profile.allowUnauthenticated === true) return undefined
        throw new LlmError(
          `llm-pi-ai: provider route "${provider}" sets a custom non-official baseURL without apiKeyEnv;`
            + ' refusing to send official vendor credentials to a third-party origin — bind an explicit'
            + ' apiKeyEnv for this relay, or set allowUnauthenticated: true for a keyless local endpoint',
          'MISSING_CREDENTIAL',
        )
      }
      return undefined
    }
    const credentials = ctx.get('credentials')
    const hit = credentials !== undefined
      ? (await credentials.resolve(ref))?.value
      : launchEnvironmentOf(ctx).get(ref)?.value
    if (hit !== undefined && hit.length > 0) {
      // A stored key picks up surrounding whitespace, which is trimmed. Any other defect fails here, where the
      // reference to fix can be named, instead of inside `fetch`. The key never enters the text.
      const checked = normalizeApiKey(hit)
      if (checked.ok) return checked.value
      const defect: Record<ApiKeyRejection, string> = {
        empty: `is blank; set ${ref} to the raw key (the web Models page writes it) or export it in the launching environment`,
        illegalCharacters: 'contains characters no HTTP header can carry;'
          + ` set ${ref} to the raw key alone (the web Models page writes it)`,
      }
      throw new LlmError(`llm-pi-ai: the API key resolved from ${ref} ${defect[checked.reason]}`, INVALID_CREDENTIAL_CODE)
    }
    throw new LlmError(
      `llm-pi-ai: no credential for provider route "${provider}"; its profile resolves ${ref}, which is not`
        + ` set — store ${ref} through the credentials service (the web Models page writes it) or export it,`
        + " and remove apiKeyEnv only if this provider should authenticate from pi-ai's own environment discovery",
      'MISSING_CREDENTIAL',
    )
  }

  const auth = { credentials: credentialStoreFrom(ctx), authContext: authContextFrom(ctx) }
  ctx.on('llm/stream', captureMedia)
  const adapter = new PiAiAdapter({
    profiles,
    resolveApiKey,
    auth,
    assertRouteAuthorized: provider => {
      if (provider === GOOGLE_AI_ULTRA_PROVIDER_ID && !googleAiUltraStatus.active) {
        throw new LlmError(
          'llm-pi-ai: google-ai-ultra is disabled or Unpaid Services consent was revoked',
          'AUTH',
        )
      }
    },
    revocationSignalFor: provider =>
      provider === GOOGLE_AI_ULTRA_PROVIDER_ID ? googleAiUltraAbortController.signal : undefined,
    prepareHeaders: (request, headers) => ctx.waterfall('llm-pi-ai/request-headers', request, headers, () => headers),
    resolveAttachments: () => ctx.get('attachments'),
    media: {
      events: id => {
        const sessions = (ctx as unknown as {
          get(k: 'sessions'): { get(key: string): { id: string; snapshotEvents(): readonly unknown[] } | undefined } | undefined
        }).get('sessions')
        const session = sessions?.get(id)
        return session?.id === id ? session.snapshotEvents() : undefined
      },
      handle: ref => ctx.llm.fileRequestText(ref),
    },
    resolveImageAccess: (attachments, ref) =>
      resolveImageAttachmentAccess(
        attachments,
        hostPath => ctx.get('fs')?.processPathFromHostPath(hostPath),
        ref,
      ),
    onReplayDegrade: ({ provider, model, reason }) => {
      ctx.logger.warn(
        `llm-pi-ai: unusable replay state on assistant history for route "${provider}/${model}";`
          + ` sending that message as provider-neutral content (${reason})`,
      )
    },
    onThinkingOmitted: ({ provider, model, count }) => {
      ctx.logger.debug(
        `llm-pi-ai: omitted stale thinking from ${count} assistant message(s) for route "${provider}/${model}"`,
      )
    },
  })

  ctx.inject(['authorization'], authorized => {
    authorized.effect(() => {
      authorizationCtx = authorized
      for (const providerId of catalogProviderIds(catalogRegistry)) {
        if (providerId === GOOGLE_AI_ULTRA_PROVIDER_ID) continue
        const provider = catalogProvider(providerId, catalogRegistry)
        if (provider !== undefined) registerProviderFlow(authorized, auth, provider)
      }
      const ultraProvider = catalogProvider(GOOGLE_AI_ULTRA_PROVIDER_ID, catalogRegistry)
      if (ultraProvider !== undefined) {
        disposeGoogleAiUltraFlow?.()
        disposeGoogleAiUltraFlow = registerProviderFlow(authorized, auth, ultraProvider)
      }
      return () => {
        disposeGoogleAiUltraFlow?.()
        disposeGoogleAiUltraFlow = undefined
        if (authorizationCtx === authorized) authorizationCtx = undefined
      }
    })
  })

  const ensureDirectory = (): void => {
    const entries = directoryEntries(profiles(), settingsNs, catalogRegistry, googleAiUltraStatus.active)
    if (deepEqualJson(entries, directoryFacts)) return
    if (directory === undefined) {
      directory = ctx.llm.registerConfigurableProviders(entries)
    } else {
      directory.replace(entries)
    }
    directoryFacts = entries
  }
  ensureDirectory()

  const storedDiscoveryProfile = (provider: string | undefined): StoredModelDiscoveryProfile | undefined => {
    if (provider === undefined) return undefined
    const profile = profiles().get(provider)
    if (profile === undefined) return undefined
    const storedBaseURL = profile.baseURL ?? profile.piProvider?.baseUrl ?? catalogProvider(provider, catalogRegistry)?.baseUrl
    return {
      baseURL: storedBaseURL,
      headers: profile.headers,
      resolveApiKey: () => resolveApiKey(provider, profile),
    }
  }

  ctx.llm.registerModelDiscovery(settingsNs, (request, signal) =>
    discoverModels(
      { ...request, ...(signal === undefined ? {} : { signal }) },
      () => storedDiscoveryProfile(request.provider),
      catalogRegistry,
    ),
  )

  const ensureRegistrationFacts = (): void => {
    const currentProfiles = profiles()
    const facts = registrationFacts(currentProfiles, googleAiUltraStatus.active)
    if (deepEqualJson(facts, registeredFacts)) return
    const routes = [...currentProfiles.keys()].filter(
      provider => provider !== GOOGLE_AI_ULTRA_PROVIDER_ID || googleAiUltraStatus.active,
    )
    if (registration === undefined) {
      if (routes.length === 0) {
        registeredFacts = facts
        return
      }
      registration = ctx.llm.registerAdapter(routes, adapter)
    } else {
      registration.replace(routes)
    }
    registeredFacts = facts
  }
  ensureRegistrationFacts()

  handleCatalogTopologyChange = (candidateProviders?: readonly string[]): void => {
    if (disposed) return
    try {
      ensureRegistrationFacts()
      ensureDirectory()
      notifyActiveModelUpdates(candidateProviders)
    } catch (error) {
      ctx.logger.error('llm-pi-ai: configuration conflicts with an existing provider route')
      ctx.logger.error(error)
    }
  }

  const teardownGoogleAiUltra = (nextStatus: GoogleAiUltraStatus): void => {
    const wasActive = googleAiUltraStatus.active
    googleAiUltraStatus = nextStatus
    googleAiUltraFingerprint = undefined
    if (wasActive) {
      googleAiUltraAbortController.abort('google-ai-ultra consent revoked or disabled')
      googleAiUltraAbortController = new AbortController()
    }
    const removed = catalogRegistry.removeExtraProvider(GOOGLE_AI_ULTRA_PROVIDER_ID)
    if (disposeGoogleAiUltraFlow !== undefined) {
      disposeGoogleAiUltraFlow()
      disposeGoogleAiUltraFlow = undefined
    }
    if (removed || wasActive) {
      handleCatalogTopologyChange([GOOGLE_AI_ULTRA_PROVIDER_ID])
    }
  }

  const syncGoogleAiUltra = async (): Promise<void> => {
    const seq = ++googleAiUltraSyncSeq
    const ultraCfg = readVolatile(config.googleAiUltra, {})
    const enabled = ultraCfg.enabled === true
    const termsAccepted = ultraCfg.unpaidServicesTermsAccepted === true
    const clientIdEnv = typeof ultraCfg.clientIdEnv === 'string' && ultraCfg.clientIdEnv.trim().length > 0
      ? ultraCfg.clientIdEnv.trim()
      : undefined
    const clientSecretEnv = typeof ultraCfg.clientSecretEnv === 'string' && ultraCfg.clientSecretEnv.trim().length > 0
      ? ultraCfg.clientSecretEnv.trim()
      : undefined

    // Synchronous immediate teardown on disable or terms revocation BEFORE any async credential lookup.
    if (!enabled || !termsAccepted) {
      teardownGoogleAiUltra({
        enabled,
        termsAccepted,
        credentialsConfigured: false,
        active: false,
        ...(clientIdEnv === undefined ? {} : { clientIdEnv }),
        ...(clientSecretEnv === undefined ? {} : { clientSecretEnv }),
        notice: GOOGLE_AI_ULTRA_PRIVACY_NOTICE,
      })
      return
    }

    const resolved = await resolveGoogleAiUltra(ultraCfg, resolveCredentialRefValue)
    if (disposed || seq !== googleAiUltraSyncSeq) return

    if (resolved.provider !== undefined) {
      googleAiUltraStatus = resolved.status
      if (googleAiUltraFingerprint !== resolved.fingerprint) {
        googleAiUltraFingerprint = resolved.fingerprint
        catalogRegistry.setExtraProvider(resolved.provider)
        disposeGoogleAiUltraFlow?.()
        disposeGoogleAiUltraFlow = authorizationCtx !== undefined
          ? registerProviderFlow(authorizationCtx, auth, resolved.provider)
          : undefined
        handleCatalogTopologyChange([GOOGLE_AI_ULTRA_PROVIDER_ID])
      }
      return
    }

    teardownGoogleAiUltra(resolved.status)
  }

  const syncCatalogRefreshTimer = (): void => {
    const refreshCfg = readVolatile(config.catalogRefresh, {})
    const enabled = refreshCfg.enabled === true
    const url = typeof refreshCfg.url === 'string' ? refreshCfg.url.trim() : ''
    const intervalMs = typeof refreshCfg.intervalMs === 'number' && Number.isFinite(refreshCfg.intervalMs)
      ? refreshCfg.intervalMs
      : DEFAULT_CATALOG_REFRESH_INTERVAL_MS
    const timeoutMs = typeof refreshCfg.timeoutMs === 'number' && Number.isFinite(refreshCfg.timeoutMs)
      ? refreshCfg.timeoutMs
      : DEFAULT_CATALOG_REFRESH_TIMEOUT_MS
    const nextKey = enabled && isValidHttpUrl(url) ? `${url}|${intervalMs}|${timeoutMs}` : ''
    if (nextKey === refreshTimerKey) return
    if (refreshTimer !== undefined) {
      clearInterval(refreshTimer)
      refreshTimer = undefined
    }
    refreshTimerKey = nextKey
    if (disposed || nextKey === '') return

    const tick = (): void => {
      if (disposed) return
      void cacheManager
        .refresh({ url, timeoutMs, signal: lifecycleAbort.signal })
        .catch(err => {
          ctx.logger.warn('llm-pi-ai: background catalog refresh failed: %s', String(err))
        })
    }
    tick()
    refreshTimer = setInterval(tick, intervalMs)
    refreshTimer.unref?.()
  }

  const service: ApsisLlmPiService = {
    mediaCapabilities: (provider, model) => adapter.mediaCapabilities(provider, model),
    getSnapshot(): ApsisLlmPiSnapshot {
      const currentProfiles = profiles()
      return {
        settingsNs,
        piAiVersion: PI_AI_VERSION,
        configuredProviders: [...currentProfiles.keys()].sort((a, b) => a.localeCompare(b)),
        catalogProviderCount: catalogProviderIds(catalogRegistry).length,
        catalog: cacheManager.getSnapshot(readVolatile(config.catalogRefresh, {})),
        googleAiUltra: googleAiUltraStatus,
      }
    },
    getCatalogStatus(): CatalogCacheSnapshot {
      return cacheManager.getSnapshot(readVolatile(config.catalogRefresh, {}))
    },
    getGoogleAiUltraStatus(): GoogleAiUltraStatus {
      return googleAiUltraStatus
    },
    getGoogleAiUltraNotice(): GoogleAiUltraPrivacyNotice {
      return GOOGLE_AI_ULTRA_PRIVACY_NOTICE
    },
    async refreshCatalog(options?: RefreshCatalogOptions): Promise<CatalogRefreshOutcome> {
      const refreshCfg = readVolatile(config.catalogRefresh, {})
      const url = options?.url?.trim() || refreshCfg.url?.trim()
      const timeoutMs = typeof refreshCfg.timeoutMs === 'number' && Number.isFinite(refreshCfg.timeoutMs)
        ? refreshCfg.timeoutMs
        : DEFAULT_CATALOG_REFRESH_TIMEOUT_MS
      const signal = options?.signal === undefined
        ? lifecycleAbort.signal
        : AbortSignal.any([options.signal, lifecycleAbort.signal])
      return cacheManager.refresh({
        ...(url === undefined ? {} : { url }),
        ...(options?.force === undefined ? {} : { force: options.force }),
        timeoutMs,
        signal,
      })
    },
  }

  ctx.provide('apsisLlmPi', service)

  ctx.inject(['apsisCoreInfra' as never], child => {
    child.effect(() => {
      const coreInfra = (
        child as unknown as {
          get?(k: string):
            | { registerPricingResolver?(resolver: (provider: string, model: string) => unknown): () => void }
            | undefined
        }
      ).get?.('apsisCoreInfra')
      if (typeof coreInfra?.registerPricingResolver !== 'function') return () => {}
      return coreInfra.registerPricingResolver(createCatalogPricingResolver(catalogRegistry))
    })
  })

  ctx.inject(['webServer'], child => {
    child.effect(() => {
      const rejectUnauthorized = (req: IncomingMessage): number | undefined => {
        const conn = (ctx as unknown as { get?(k: 'connection'): HostConnectionGate | undefined }).get?.('connection')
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
      webBridge = mountLlmPiWebRoutes(child.webServer, service, rejectUnauthorized, (where, err) => {
        ctx.logger.warn('llm-pi-ai: HTTP route error (%s): %s', where, String(err))
      })
      return () => {
        webBridge?.dispose()
        webBridge = undefined
      }
    })
  })

  // Initial sync of optional extension seams (no-op unless explicitly opted in).
  void syncGoogleAiUltra().catch(err => {
    ctx.logger.warn('llm-pi-ai: failed to initialize google-ai-ultra seam: %s', String(err))
  })
  syncCatalogRefreshTimer()

  ctx.on('loader/volatile-update', () => {
    handleCatalogTopologyChange()
    syncCatalogRefreshTimer()
    void syncGoogleAiUltra().catch(err => {
      ctx.logger.warn('llm-pi-ai: failed to sync google-ai-ultra on volatile update: %s', String(err))
    })
  })

  ctx.on('credentials/reference-updated', ref => {
    const ultraCfg = readVolatile(config.googleAiUltra, {})
    const normalizedRef = typeof ref === 'string' ? ref.trim() : ''
    const clientIdEnv = typeof ultraCfg.clientIdEnv === 'string' ? ultraCfg.clientIdEnv.trim() : ''
    const clientSecretEnv = typeof ultraCfg.clientSecretEnv === 'string' ? ultraCfg.clientSecretEnv.trim() : ''
    if (
      ultraCfg.enabled === true
      && normalizedRef.length > 0
      && (normalizedRef === clientIdEnv || normalizedRef === clientSecretEnv)
    ) {
      void syncGoogleAiUltra().catch(err => {
        ctx.logger.warn('llm-pi-ai: failed to sync google-ai-ultra after credential update: %s', String(err))
      })
    }
  })

  ctx.effect(() => () => {
    disposed = true
    lifecycleAbort.abort('llm-pi-ai plugin disposed')
    googleAiUltraAbortController.abort('llm-pi-ai plugin disposed')
    if (refreshTimer !== undefined) {
      clearInterval(refreshTimer)
      refreshTimer = undefined
    }
    disposeGoogleAiUltraFlow?.()
    disposeGoogleAiUltraFlow = undefined
    webBridge?.dispose()
    webBridge = undefined
    return cacheManager.dispose()
  })
}

export function createCatalogPricingResolver(catalogRegistry: PiCatalogRegistry) {
  const preferredProviders = ['google', 'anthropic', 'openai', 'deepseek', 'xai', 'openrouter']
  const toPricingRate = (
    matchPrefix: string,
    cost:
      | {
          readonly input?: number
          readonly output?: number
          readonly cacheRead?: number
          readonly cacheWrite?: number
          readonly tiers?: readonly {
            readonly inputTokensAbove: number
            readonly input: number
            readonly cacheRead: number
            readonly cacheWrite: number
            readonly output: number
          }[]
        }
      | undefined,
  ) => {
    if (!cost) return null
    const inputUsd = Number.isFinite(cost.input) && (cost.input ?? 0) >= 0 ? (cost.input ?? 0) : 0
    const outputUsd = Number.isFinite(cost.output) && (cost.output ?? 0) >= 0 ? (cost.output ?? 0) : 0
    const cacheReadUsd = Number.isFinite(cost.cacheRead) && (cost.cacheRead ?? 0) >= 0 ? (cost.cacheRead ?? 0) : 0
    const cacheWriteUsd = Number.isFinite(cost.cacheWrite) && (cost.cacheWrite ?? 0) >= 0 ? (cost.cacheWrite ?? 0) : 0
    if (inputUsd <= 0 && outputUsd <= 0 && cacheReadUsd <= 0 && cacheWriteUsd <= 0) return null
    const tiers = Array.isArray(cost.tiers)
      ? cost.tiers.map(t => ({
          inputTokensAbove: t.inputTokensAbove,
          inputUsd: t.input,
          cacheReadUsd: t.cacheRead,
          cacheWriteUsd: t.cacheWrite,
          outputUsd: t.output,
        }))
      : undefined
    return {
      matchPrefix,
      inputUsd,
      cacheReadUsd,
      cacheWriteUsd,
      outputUsd,
      ...(tiers === undefined ? {} : { tiers }),
    }
  }

  const findInProvider = (providerId: string, modelLower: string, basename: string) => {
    const models = catalogRegistry.models(providerId)
    if (!models || models.size === 0) return null
    const directExact = models.get(modelLower) ?? models.get(basename)
    if (directExact) return directExact
    for (const m of models.values()) {
      const idLower = m.id.toLowerCase()
      if (idLower === modelLower || idLower === basename) return m
    }
    return null
  }

  return (provider: string, model: string) => {
    const provNorm = provider.trim().toLowerCase()
    if (provNorm === 'deepseek-account') return null
    const normalizedProvider = provNorm === 'deepseek-official' ? 'deepseek' : provNorm
    const modelLower = model.trim().toLowerCase().replace(/^models\//, '')
    if (!modelLower) return null
    const basename = modelLower.includes('/') ? modelLower.split('/').pop()! : modelLower

    if (normalizedProvider) {
      const direct = findInProvider(normalizedProvider, modelLower, basename)
      if (direct) {
        const directRate = toPricingRate(direct.id, direct.cost)
        if (directRate) return directRate
        if (direct.cost && !(OMITTED_COST_SYMBOL in direct.cost)) {
          return {
            matchPrefix: direct.id,
            inputUsd: 0,
            cacheReadUsd: 0,
            cacheWriteUsd: 0,
            outputUsd: 0,
            skipFallback: true as const,
          }
        }
        return null
      }
    }

    if (modelLower.includes('/')) {
      const openrouterHit = findInProvider('openrouter', modelLower, basename)
      const openrouterRate = openrouterHit ? toPricingRate(openrouterHit.id, openrouterHit.cost) : null
      if (openrouterRate) return openrouterRate
    }

    for (const p of preferredProviders) {
      if (p === normalizedProvider) continue
      const hit = findInProvider(p, modelLower, basename)
      const rate = hit ? toPricingRate(hit.id, hit.cost) : null
      if (rate) return rate
    }

    for (const p of catalogRegistry.providerIds()) {
      if (p === normalizedProvider || preferredProviders.includes(p)) continue
      const hit = findInProvider(p, modelLower, basename)
      const rate = hit ? toPricingRate(hit.id, hit.cost) : null
      if (rate) return rate
    }

    return null
  }
}

export default {
  name,
  inject,
  Config,
  apply,
}
