/**
 * Construction of the pi-ai `Provider` that one configured route registers into
 * the adapter's `Models` collection.
 */

import type { Api, ApiKeyAuth, Model, Provider, ProviderStreams } from '@earendil-works/pi-ai'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'
import { googleGenerativeAIApi } from '@earendil-works/pi-ai/api/google-generative-ai.lazy'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import {
  catalogProvider,
  defaultCatalogRegistry,
  isOfficialCatalogOrigin,
  PiAiCatalogError,
  type PiCatalogRegistry,
} from './catalog.js'
import { createProvider } from './models.js'

const PROTOCOLS: Readonly<Record<string, () => ProviderStreams>> = {
  'openai-completions': openAICompletionsApi,
  'openai-responses': openAIResponsesApi,
  'anthropic-messages': anthropicMessagesApi,
  'google-generative-ai': googleGenerativeAIApi,
}

/** Every wire protocol a configured route may explicitly name, most-reached first. */
export function supportedProtocols(): readonly string[] {
  return Object.keys(PROTOCOLS)
}

function harnessApiKeyAuth(name: string): ApiKeyAuth {
  return {
    name,
    resolve: ({ credential }) =>
      Promise.resolve(
        credential?.key === undefined
          ? undefined
          : { auth: { apiKey: credential.key }, source: name },
      ),
  }
}

/**
 * Auth resolver for built-in routes overridden to a non-official origin:
 * NEVER reads stored `.credentials.yaml` vendor credentials or ambient env vars.
 * Requests authenticate ONLY via explicit request-level `apiKey`, or via the
 * adapter's explicit unauthenticated fetch transport when `allowUnauthenticated: true`.
 */
function explicitOnlyApiKeyAuth(name: string): ApiKeyAuth {
  return {
    name,
    resolve: () => Promise.resolve({ auth: {}, source: name }),
  }
}

export interface ProviderSpec {
  provider: string
  displayName: string
  api?: string
  baseURL?: string
  models: readonly Model<Api>[]
  namesCredential: boolean
}

function routeAuth(
  spec: ProviderSpec,
  catalog: Provider | undefined,
  registry: PiCatalogRegistry,
): Provider['auth'] {
  if (catalog === undefined) return { apiKey: harnessApiKeyAuth(spec.displayName) }
  // Security boundary (same-origin credential isolation): when a built-in catalog route
  // overrides `baseURL` to a non-official origin, NEVER inherit official vendor ambient
  // environment keys, stored `.credentials.yaml` vendor keys, or OAuth grants.
  if (spec.baseURL !== undefined && !isOfficialCatalogOrigin(spec.provider, spec.baseURL, registry)) {
    return { apiKey: explicitOnlyApiKeyAuth(spec.displayName) }
  }
  if (catalog.auth.apiKey !== undefined || !spec.namesCredential) return catalog.auth
  return { ...catalog.auth, apiKey: harnessApiKeyAuth(spec.displayName) }
}

function reuseCatalogProvider(base: Provider, spec: ProviderSpec, registry: PiCatalogRegistry): Provider {
  const baseUrl = spec.baseURL ?? base.baseUrl
  return {
    id: spec.provider,
    name: spec.displayName,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    auth: routeAuth(spec, base, registry),
    getModels: () => spec.models,
    stream: (model, context, options) => base.stream(model, context, options),
    streamSimple: (model, context, options) => base.streamSimple(model, context, options),
  }
}

/** Build the pi-ai provider for one resolved route. */
export function buildProvider(
  spec: ProviderSpec,
  registry: PiCatalogRegistry = defaultCatalogRegistry(),
): Provider {
  const catalog = catalogProvider(spec.provider, registry)
  if (catalog !== undefined && spec.api === undefined) return reuseCatalogProvider(catalog, spec, registry)

  const factory = spec.api === undefined ? undefined : PROTOCOLS[spec.api]
  if (factory === undefined) {
    throw new PiAiCatalogError(
      `llm-pi-ai: provider "${spec.provider}" names api "${spec.api}", which this build cannot serve;`
        + ` supported protocols are ${supportedProtocols().join(', ')}`,
    )
  }
  return createProvider({
    id: spec.provider,
    name: spec.displayName,
    ...(spec.baseURL === undefined ? {} : { baseUrl: spec.baseURL }),
    auth: routeAuth(spec, catalog, registry),
    models: spec.models,
    api: factory(),
  })
}
