/**
 * Authorization flows for the pi-ai providers that ship a login, plus dynamic
 * flow registration/disposal for opt-in providers such as `google-ai-ultra`.
 */

import type { AuthEvent, AuthPrompt, AuthType, Provider } from '@earendil-works/pi-ai'
import type { Context } from '@deepseek-ai/cordis'
import type {
  AuthorizationMethod,
  AuthorizationPrompt,
  AuthorizationSession,
} from '@deepseek-ai/dsh-authorization'
import { isCredentialKeySegment } from '@deepseek-ai/dsh-credentials'
import type { PiAiAuthInjection } from './adapter.js'
import { recordKeyFor } from './auth.js'
import { catalogProvider, catalogProviderIds, defaultCatalogRegistry, type PiCatalogRegistry } from './catalog.js'
import { createModels } from './models.js'

/**
 * Catalog providers whose OAuth login requires an app-scoped device UUID (`LoginOptions.getDeviceId`),
 * which this harness deliberately does not generate for third-party accounts.
 */
const UNSERVED_OAUTH: ReadonlySet<string> = new Set(['openai'])

function loginMethods(provider: Provider | undefined): AuthorizationMethod[] {
  const methods: AuthorizationMethod[] = []
  const oauth = provider === undefined || UNSERVED_OAUTH.has(provider.id) ? undefined : provider.auth.oauth
  if (oauth !== undefined) methods.push({ id: 'oauth', label: oauth.loginLabel ?? oauth.name })
  const apiKey = provider?.auth.apiKey
  if (apiKey?.login !== undefined) methods.push({ id: 'api-key', label: apiKey.name })
  return methods
}

function relay(event: AuthEvent, session: AuthorizationSession): void {
  switch (event.type) {
    case 'info': {
      const link = event.links?.[0]
      session.notify({ message: event.message, ...(link === undefined ? {} : { url: link.url }) })
      return
    }
    case 'auth_url':
      session.notify({
        message: event.instructions ?? 'Open this page to continue signing in.',
        url: event.url,
      })
      return
    case 'device_code':
      session.notify({
        message: 'Enter this code on the verification page to finish signing in.',
        url: event.verificationUri,
        code: event.userCode,
      })
      return
    case 'progress':
      session.notify({ message: event.message })
      return
    default:
      session.notify({ message: 'Signing in…' })
  }
}

function restate(prompt: AuthPrompt): AuthorizationPrompt {
  const signal = prompt.signal === undefined ? {} : { signal: prompt.signal }
  switch (prompt.type) {
    case 'select':
      return { ...signal, kind: 'select', message: prompt.message, options: prompt.options }
    case 'secret':
      return {
        ...signal,
        kind: 'secret',
        message: prompt.message,
        ...(prompt.placeholder === undefined ? {} : { placeholder: prompt.placeholder }),
      }
    default:
      return {
        ...signal,
        kind: 'text',
        message: prompt.message,
        ...(prompt.placeholder === undefined ? {} : { placeholder: prompt.placeholder }),
      }
  }
}

/**
 * Register a single provider's authorization flow and return a disposer to withdraw it.
 */
export function registerProviderFlow(
  ctx: Context,
  auth: PiAiAuthInjection,
  provider: Provider,
): (() => void) | undefined {
  const [first, ...rest] = loginMethods(provider)
  if (first === undefined) return undefined
  if (!isCredentialKeySegment(provider.id)) {
    ctx.logger.warn(
      'llm-pi-ai: catalog provider "%s" cannot address a credential record; its sign-in is not offered',
      provider.id,
    )
    return undefined
  }
  const dispose = ctx.authorization.registerFlow({
    key: recordKeyFor(provider.id),
    label: provider.name,
    methods: [first, ...rest],
    async run(session) {
      const models = createModels(auth)
      models.setProvider(provider)
      const type: AuthType = session.method === 'oauth' ? 'oauth' : 'api_key'
      await models.login(provider.id, type, {
        signal: session.signal,
        notify: event => {
          relay(event, session)
        },
        prompt: prompt => session.prompt(restate(prompt)),
      })
    },
  })
  return typeof dispose === 'function' ? dispose : undefined
}

/** Register authorization flows for all catalog providers currently in `registry`. */
export function registerPiAiFlows(
  ctx: Context,
  auth: PiAiAuthInjection,
  registry: PiCatalogRegistry = defaultCatalogRegistry(),
): void {
  for (const providerId of catalogProviderIds(registry)) {
    const provider = catalogProvider(providerId, registry)
    if (provider === undefined) continue
    registerProviderFlow(ctx, auth, provider)
  }
}
