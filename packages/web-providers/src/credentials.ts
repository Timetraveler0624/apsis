import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import {
  credentialKey,
  credentialRef,
  isCredentialKeySegment,
  isCredentialRefName,
  type CredentialProvider,
  type CredentialRecord,
} from '@deepseek-ai/dsh-credentials'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { isRecord, isValidHttpUrl, nonEmptyString, normalizeBaseUrl } from './http.js'

const FIBER_STATE_ACTIVE = 2
const LLM_PI_AI_RECORD_SCOPE = 'llm-pi-ai'
const LLM_PI_AI_PACKAGE = '@deepseek-ai/dsh-llm-pi-ai'
const WEB_DEEPSEEK_API_PACKAGE = '@deepseek-ai/dsh-web-deepseek-api'
const LLM_DEEPSEEK_API_KEY_PACKAGE = '@deepseek-ai/dsh-llm-deepseek-api-key'

/** Strictly forbidden Anthropic OAuth / subscription token env names. */
export const ANTHROPIC_FORBIDDEN_OAUTH_REFS = new Set<string>([
  'ANTHROPIC_OAUTH_TOKEN',
  'ANTHROPIC_AUTH_TOKEN',
])

export interface PiAiRouteHints {
  readonly apiKeyEnv?: string
  readonly baseURL?: string
  readonly headers?: Readonly<Record<string, string>>
}

export interface ResolvedApiCredential {
  readonly value?: string
  readonly configured: boolean
  readonly sourceRef?: string
  readonly oauthRejected?: boolean
}

export interface DeepSeekSearchTarget {
  readonly baseURL: string
  readonly billing: 'auto' | 'account' | 'api-key'
  readonly apiKeyEnv: string
  readonly customEndpoint: boolean
}

interface OptionalDeepSeekAccountService {
  resolveToken?(endpoint: string): Promise<string | undefined>
}

function getOptionalService<T>(ctx: Context, name: string): T | undefined {
  return (ctx as unknown as { get(key: string): T | undefined }).get(name)
}

function unwrapVolatile(raw: unknown): unknown {
  if (raw !== null && typeof raw === 'object' && 'get' in raw && typeof (raw as { get?: unknown }).get === 'function') {
    return (raw as { get(): unknown }).get()
  }
  return raw
}

function readAmbientEnv(ctx: Context, name: string): string | undefined {
  try {
    const launchVal = launchEnvironmentOf(ctx).get(name)?.value
    if (launchVal !== undefined && launchVal.length > 0) return launchVal
  } catch {
    // Launch environment may not be mounted in minimal unit test contexts
  }
  const procVal = process.env[name]
  return procVal !== undefined && procVal.length > 0 ? procVal : undefined
}

export async function isCredentialRefConfigured(ctx: Context, refName: string | undefined): Promise<boolean> {
  const clean = nonEmptyString(refName)
  if (!clean) return false
  if (isCredentialRefName(clean)) {
    const credentials = getOptionalService<CredentialProvider>(ctx, 'credentials')
    if (credentials !== undefined) {
      try {
        const info = await credentials.describe(credentialRef(clean))
        if (info.configured) return true
      } catch {
        // Fall through to ambient environment check only if store read fails
      }
    }
  }
  return readAmbientEnv(ctx, clean) !== undefined
}

export async function resolveCredentialRefValue(ctx: Context, refName: string | undefined): Promise<string | undefined> {
  const clean = nonEmptyString(refName)
  if (!clean) return undefined
  if (isCredentialRefName(clean)) {
    const credentials = getOptionalService<CredentialProvider>(ctx, 'credentials')
    if (credentials !== undefined) {
      try {
        const resolved = await credentials.resolve(credentialRef(clean))
        if (resolved !== undefined && resolved.value.length > 0) return resolved.value
      } catch {
        // Ignore store error here and allow caller to handle missing credential cleanly
      }
    }
  }
  return readAmbientEnv(ctx, clean)
}

function findActiveLoaderConfig(ctx: Context, packageName: string): Record<string, unknown> | undefined {
  const loader = ctx.get('loader')
  if (!loader) return undefined
  try {
    for (const entry of loader.entries()) {
      if (entry.options.name === packageName && entry.fiber?.state === FIBER_STATE_ACTIVE) {
        const cfg = entry.fiber.effectiveConfig
        if (isRecord(cfg)) return cfg
      }
    }
  } catch {
    // Loader may be absent or disposed
  }
  return undefined
}

export function readPiAiRouteHints(ctx: Context, routeIds: readonly string[]): PiAiRouteHints {
  const effective = findActiveLoaderConfig(ctx, LLM_PI_AI_PACKAGE)
  if (!effective) return {}
  const providersRaw = unwrapVolatile(effective.providers)
  if (!isRecord(providersRaw)) return {}

  for (const routeId of routeIds) {
    const profile = providersRaw[routeId]
    if (!isRecord(profile)) continue
    const apiKeyEnv = nonEmptyString(profile.apiKeyEnv)
    const baseURL = nonEmptyString(profile.baseURL)
    let headers: Record<string, string> | undefined
    if (isRecord(profile.headers)) {
      const cleanHeaders: Record<string, string> = {}
      for (const [k, v] of Object.entries(profile.headers)) {
        if (typeof v === 'string' && k.trim().length > 0) {
          cleanHeaders[k] = v
        }
      }
      if (Object.keys(cleanHeaders).length > 0) headers = cleanHeaders
    }
    return {
      ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
      ...(baseURL !== undefined ? { baseURL } : {}),
      ...(headers !== undefined ? { headers } : {}),
    }
  }
  return {}
}

async function readPiAiStoredRecord(ctx: Context, providerId: string): Promise<CredentialRecord | undefined> {
  const credentials = getOptionalService<CredentialProvider>(ctx, 'credentials')
  if (!credentials || !isCredentialKeySegment(providerId)) return undefined
  try {
    return await credentials.readRecord(credentialKey(LLM_PI_AI_RECORD_SCOPE, providerId))
  } catch {
    return undefined
  }
}

export async function resolvePiAiApiKey(
  ctx: Context,
  options: {
    readonly piProviderIds: readonly string[]
    readonly overrideRef?: string
    readonly defaultEnvRefs: readonly string[]
    readonly readValue: boolean
  },
): Promise<ResolvedApiCredential> {
  const hints = readPiAiRouteHints(ctx, options.piProviderIds)
  const candidateRefs: string[] = []
  const pushRef = (ref: string | undefined): void => {
    const clean = nonEmptyString(ref)
    if (clean && !candidateRefs.includes(clean)) candidateRefs.push(clean)
  }

  pushRef(options.overrideRef)
  pushRef(hints.apiKeyEnv)

  // First check explicit override & route-level apiKeyEnv
  for (const ref of candidateRefs) {
    if (options.readValue) {
      const val = await resolveCredentialRefValue(ctx, ref)
      if (val) return { value: val, configured: true, sourceRef: ref }
    } else if (await isCredentialRefConfigured(ctx, ref)) {
      return { configured: true, sourceRef: ref }
    }
  }

  // Next check stored llm-pi-ai api-key record (never touching OAuth grant payloads)
  for (const piId of options.piProviderIds) {
    const record = await readPiAiStoredRecord(ctx, piId)
    if (record?.kind === 'api-key') {
      const storedKey = nonEmptyString(record.key)
      if (storedKey) {
        return {
          ...(options.readValue ? { value: storedKey } : {}),
          configured: true,
          sourceRef: `${LLM_PI_AI_RECORD_SCOPE}/${piId}`,
        }
      }
      if (record.env) {
        for (const envName of options.defaultEnvRefs) {
          const val = nonEmptyString(record.env[envName])
          if (val) {
            return {
              ...(options.readValue ? { value: val } : {}),
              configured: true,
              sourceRef: `${LLM_PI_AI_RECORD_SCOPE}/${piId}:${envName}`,
            }
          }
        }
      }
    }
  }

  // Finally check standard provider environment / credential refs
  for (const ref of options.defaultEnvRefs) {
    if (candidateRefs.includes(ref)) continue
    if (options.readValue) {
      const val = await resolveCredentialRefValue(ctx, ref)
      if (val) return { value: val, configured: true, sourceRef: ref }
    } else if (await isCredentialRefConfigured(ctx, ref)) {
      return { configured: true, sourceRef: ref }
    }
  }

  return {
    configured: false,
    ...(options.overrideRef ? { sourceRef: options.overrideRef } : { sourceRef: options.defaultEnvRefs[0] }),
  }
}

/**
 * Strictly resolve a standard Anthropic API key ONLY.
 * Explicitly rejects OAuth / personal subscription `grant` records and `ANTHROPIC_OAUTH_TOKEN` / `ANTHROPIC_AUTH_TOKEN`.
 */
export async function resolveAnthropicApiKeyOnly(
  ctx: Context,
  options: {
    readonly overrideRef?: string
    readonly readValue: boolean
  },
): Promise<ResolvedApiCredential> {
  let oauthRejected = false
  const hints = readPiAiRouteHints(ctx, ['anthropic'])

  const checkAllowedRef = (ref: string | undefined): string | undefined => {
    const clean = nonEmptyString(ref)
    if (!clean) return undefined
    if (ANTHROPIC_FORBIDDEN_OAUTH_REFS.has(clean.toUpperCase())) {
      oauthRejected = true
      return undefined
    }
    return clean
  }

  const candidateRefs: string[] = []
  const addRef = (ref: string | undefined): void => {
    const allowed = checkAllowedRef(ref)
    if (allowed && !candidateRefs.includes(allowed)) candidateRefs.push(allowed)
  }

  addRef(options.overrideRef)
  addRef(hints.apiKeyEnv)

  for (const ref of candidateRefs) {
    if (options.readValue) {
      const val = await resolveCredentialRefValue(ctx, ref)
      if (val) return { value: val, configured: true, sourceRef: ref }
    } else if (await isCredentialRefConfigured(ctx, ref)) {
      return { configured: true, sourceRef: ref }
    }
  }

  // Inspect stored llm-pi-ai/anthropic record: accept ONLY `kind === 'api-key'`, strictly reject `kind === 'grant'`
  const record = await readPiAiStoredRecord(ctx, 'anthropic')
  if (record?.kind === 'grant') {
    oauthRejected = true
  } else if (record?.kind === 'api-key') {
    const storedKey = nonEmptyString(record.key) ?? nonEmptyString(record.env?.ANTHROPIC_API_KEY)
    if (storedKey) {
      return {
        ...(options.readValue ? { value: storedKey } : {}),
        configured: true,
        sourceRef: `${LLM_PI_AI_RECORD_SCOPE}/anthropic`,
      }
    }
  }

  // Standard Anthropic API key env ref only
  if (!candidateRefs.includes('ANTHROPIC_API_KEY')) {
    if (options.readValue) {
      const val = await resolveCredentialRefValue(ctx, 'ANTHROPIC_API_KEY')
      if (val) return { value: val, configured: true, sourceRef: 'ANTHROPIC_API_KEY' }
    } else if (await isCredentialRefConfigured(ctx, 'ANTHROPIC_API_KEY')) {
      return { configured: true, sourceRef: 'ANTHROPIC_API_KEY' }
    }
  }

  // Detect if only forbidden OAuth env tokens exist so diagnostics can explain why Claude search was skipped
  if (!oauthRejected) {
    for (const forbiddenRef of ANTHROPIC_FORBIDDEN_OAUTH_REFS) {
      if (await isCredentialRefConfigured(ctx, forbiddenRef)) {
        oauthRejected = true
        break
      }
    }
  }

  return {
    configured: false,
    sourceRef: checkAllowedRef(options.overrideRef) ?? 'ANTHROPIC_API_KEY',
    ...(oauthRejected ? { oauthRejected: true } : {}),
  }
}

export function resolveDeepSeekSearchTarget(ctx: Context): DeepSeekSearchTarget {
  const webCfg = findActiveLoaderConfig(ctx, WEB_DEEPSEEK_API_PACKAGE)
  const ownBase = nonEmptyString(unwrapVolatile(webCfg?.searchBaseURL))
  const ownRef = nonEmptyString(unwrapVolatile(webCfg?.searchApiKeyEnv))
  const billingRaw = nonEmptyString(unwrapVolatile(webCfg?.searchBilling))
  const billing: 'auto' | 'account' | 'api-key' =
    billingRaw === 'account' || billingRaw === 'api-key' ? billingRaw : 'auto'

  if (ownBase !== undefined || ownRef !== undefined) {
    return {
      baseURL: normalizeBaseUrl(ownBase ?? 'https://api.deepseek.com/v1/tools'),
      billing: 'api-key',
      apiKeyEnv: ownRef ?? 'DEEPSEEK_API_KEY',
      customEndpoint: true,
    }
  }

  // Respect official DeepSeek API-key route origin if mounted
  const officialCfg = findActiveLoaderConfig(ctx, LLM_DEEPSEEK_API_KEY_PACKAGE)
  const officialBase = nonEmptyString(unwrapVolatile(officialCfg?.baseURL))
  const officialKeyEnv = nonEmptyString(unwrapVolatile(officialCfg?.apiKeyEnv)) ?? 'DEEPSEEK_API_KEY'

  let baseURL = 'https://api.deepseek.com/v1/tools'
  if (officialBase && isValidHttpUrl(officialBase)) {
    try {
      baseURL = `${new URL(officialBase).origin}/v1/tools`
    } catch {
      baseURL = 'https://api.deepseek.com/v1/tools'
    }
  }

  return {
    baseURL,
    billing,
    apiKeyEnv: officialKeyEnv,
    customEndpoint: false,
  }
}

export async function isDeepSeekSearchReady(ctx: Context, llmProvider: string | undefined): Promise<boolean> {
  const target = resolveDeepSeekSearchTarget(ctx)
  const account = getOptionalService<OptionalDeepSeekAccountService>(ctx, 'deepseekAccount')
  const endpoint = `${target.baseURL}/search`

  const checkAccount = async (): Promise<boolean> => {
    if (!account || typeof account.resolveToken !== 'function') return false
    try {
      const token = await account.resolveToken(endpoint)
      return typeof token === 'string' && token.length > 0
    } catch {
      return false
    }
  }

  const checkApiKey = async (): Promise<boolean> => isCredentialRefConfigured(ctx, target.apiKeyEnv)

  if (target.customEndpoint || target.billing === 'api-key') {
    return checkApiKey()
  }
  if (target.billing === 'account') {
    return checkAccount()
  }
  if (llmProvider === 'deepseek-account') {
    return (await checkAccount()) || (await checkApiKey())
  }
  if (llmProvider === 'deepseek-official') {
    return checkApiKey()
  }
  return (await checkApiKey()) || (await checkAccount())
}

export async function resolveDeepSeekSearchAuth(
  ctx: Context,
  llmProvider: string | undefined,
): Promise<{
  readonly kind: 'account' | 'api-key'
  readonly endpoint: string
  readonly headers: Readonly<Record<string, string>>
  readonly secret: string
} | null> {
  const target = resolveDeepSeekSearchTarget(ctx)
  const endpoint = `${target.baseURL}/search`
  const account = getOptionalService<OptionalDeepSeekAccountService>(ctx, 'deepseekAccount')

  const tryAccount = async (): Promise<{
    readonly kind: 'account'
    readonly endpoint: string
    readonly headers: Readonly<Record<string, string>>
    readonly secret: string
  } | null> => {
    if (!account || typeof account.resolveToken !== 'function') return null
    try {
      const token = await account.resolveToken(endpoint)
      if (token && token.length > 0) {
        return {
          kind: 'account',
          endpoint,
          headers: { 'x-dsh-auth-token': token },
          secret: token,
        }
      }
    } catch {
      return null
    }
    return null
  }

  const tryApiKey = async (): Promise<{
    readonly kind: 'api-key'
    readonly endpoint: string
    readonly headers: Readonly<Record<string, string>>
    readonly secret: string
  } | null> => {
    const key = await resolveCredentialRefValue(ctx, target.apiKeyEnv)
    if (!key) return null
    return {
      kind: 'api-key',
      endpoint,
      headers: { authorization: `Bearer ${key}` },
      secret: key,
    }
  }

  if (target.customEndpoint || target.billing === 'api-key') {
    return tryApiKey()
  }
  if (target.billing === 'account') {
    return tryAccount()
  }
  if (llmProvider === 'deepseek-account') {
    return (await tryAccount()) ?? (await tryApiKey())
  }
  if (llmProvider === 'deepseek-official') {
    return tryApiKey()
  }
  return (await tryApiKey()) ?? (await tryAccount())
}
