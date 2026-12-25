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
import { isRecord, isSameHttpOrigin, isValidHttpUrl, nonEmptyString, normalizeBaseUrl } from './http.js'

const FIBER_STATE_ACTIVE = 2
const LLM_PI_AI_RECORD_SCOPE = 'llm-pi-ai'
const LLM_PI_AI_PACKAGES = ['@apsis-ai/llm-pi', '@deepseek-ai/dsh-llm-pi-ai'] as const
const WEB_DEEPSEEK_API_PACKAGE = '@deepseek-ai/dsh-web-deepseek-api'
const LLM_DEEPSEEK_API_KEY_PACKAGE = '@deepseek-ai/dsh-llm-deepseek-api-key'

/** Strictly forbidden Anthropic OAuth / subscription token env names (P3-P0-02). */
export const ANTHROPIC_FORBIDDEN_OAUTH_REFS = new Set<string>([
  'ANTHROPIC_OAUTH_TOKEN',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
])

/**
 * Value-level Anthropic OAuth / personal subscription token detector (aligned with pi-ai's
 * `isOAuthToken`: any credential value containing `sk-ant-oat`, case-insensitive).
 */
export function isAnthropicOAuthTokenValue(value: string | undefined): boolean {
  if (typeof value !== 'string') return false
  return /sk-ant-oat/iu.test(value)
}

export interface PiAiRouteHints {
  readonly apiKeyEnv?: string
  readonly baseURL?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly configuredModels?: readonly string[]
  readonly modelSelectionMode?: 'catalog' | 'curated'
}

export interface ResolvedApiCredential {
  readonly value?: string
  readonly configured: boolean
  readonly sourceRef?: string
  readonly oauthRejected?: boolean
}

export interface ResolvedEndpointAndCredential extends ResolvedApiCredential {
  readonly baseURL: string
  readonly headers?: Readonly<Record<string, string>>
  readonly misconfiguredReason?: string
}

export interface DeepSeekSearchTarget {
  readonly baseURL: string
  readonly billing: 'auto' | 'account' | 'api-key'
  readonly apiKeyEnv: string
  readonly customEndpoint: boolean
  readonly count: number
  readonly requestsPerSecond: number
  readonly sendOriginalQuestion: boolean
}

interface AccountRequestCredentialLike {
  readonly headers: Readonly<Record<string, string>>
  readonly credentialHeaders?: Readonly<Record<string, string>>
  reject?(): Promise<void>
  readonly revoked?: AbortSignal
}

interface OptionalDeepSeekAccountService {
  resolveRequestCredential?(endpoint: string): Promise<AccountRequestCredentialLike | undefined>
  resolveToken?(endpoint: string): Promise<string | undefined>
  rejectToken?(token: string): Promise<void>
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
  const credentials = getOptionalService<CredentialProvider>(ctx, 'credentials')
  if (credentials !== undefined) {
    if (!isCredentialRefName(clean)) return false
    try {
      const info = await credentials.describe(credentialRef(clean))
      return info.configured
    } catch {
      return false
    }
  }
  // Only when the credentials seam is absent does the ambient environment serve as the credential plane
  return readAmbientEnv(ctx, clean) !== undefined
}

export async function resolveCredentialRefValue(ctx: Context, refName: string | undefined): Promise<string | undefined> {
  const clean = nonEmptyString(refName)
  if (!clean) return undefined
  const credentials = getOptionalService<CredentialProvider>(ctx, 'credentials')
  if (credentials !== undefined) {
    if (!isCredentialRefName(clean)) return undefined
    try {
      const resolved = await credentials.resolve(credentialRef(clean))
      return resolved !== undefined && resolved.value.length > 0 ? resolved.value : undefined
    } catch {
      return undefined
    }
  }
  // Only when the credentials seam is absent does the ambient environment serve as the credential plane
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

function findActivePiAiLoaderConfig(ctx: Context): Record<string, unknown> | undefined {
  for (const pkg of LLM_PI_AI_PACKAGES) {
    const cfg = findActiveLoaderConfig(ctx, pkg)
    if (cfg !== undefined) return cfg
  }
  return undefined
}

export function readPiAiRouteHints(ctx: Context, routeIds: readonly string[]): PiAiRouteHints {
  const effective = findActivePiAiLoaderConfig(ctx)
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
    let configuredModels: string[] | undefined
    if (Array.isArray(profile.models)) {
      const seen = new Set<string>()
      const picked: string[] = []
      for (const entry of profile.models) {
        const rawId = typeof entry === 'string' ? entry : isRecord(entry) ? entry.id : undefined
        const cleanId = nonEmptyString(rawId)
        if (cleanId && !seen.has(cleanId)) {
          seen.add(cleanId)
          picked.push(cleanId)
        }
      }
      if (picked.length > 0) configuredModels = picked
    }
    const modelSelectionMode =
      profile.modelSelectionMode === 'curated' || profile.modelSelectionMode === 'catalog'
        ? profile.modelSelectionMode
        : undefined
    return {
      ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
      ...(baseURL !== undefined ? { baseURL } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(configuredModels !== undefined ? { configuredModels } : {}),
      ...(modelSelectionMode !== undefined ? { modelSelectionMode } : {}),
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

/**
 * Resolve a model-native grounding endpoint AND its bound credential strictly as a same-origin pair (W-P1-01).
 *
 * Security invariants:
 * 1. Once a custom `baseURL` (non-official origin) or explicit `apiKeyEnv` (via Apsis override or `llm-pi-ai` route)
 *    is declared, missing that named credential NEVER falls back to an official vendor default key or stored login
 *    record — preventing official API keys from ever being shipped to a third-party relay host.
 * 2. When `strictAnthropicApiKeyOnly` is true (P3-P0-02), EVERY candidate credential is inspected by BOTH ref name
 *    (`ANTHROPIC_FORBIDDEN_OAUTH_REFS`) AND actual value (`/sk-ant-oat/i`), even during `ready()` (`readValue: false`).
 *    Any OAuth token hit marks `oauthRejected = true` and is skipped without ever being returned.
 */
export async function resolveModelGroundingEndpointAndCredential(
  ctx: Context,
  options: {
    readonly piProviderIds: readonly string[]
    readonly defaultBaseURL: string
    readonly overrideBaseURL?: string
    readonly overrideApiKeyEnv?: string
    readonly defaultEnvRefs: readonly string[]
    readonly readValue: boolean
    readonly strictAnthropicApiKeyOnly?: boolean
  },
): Promise<ResolvedEndpointAndCredential> {
  const strictAnthropic = options.strictAnthropicApiKeyOnly === true
  let oauthRejected = false

  const checkSingleRef = async (
    rawRef: string | undefined,
  ): Promise<{ readonly value?: string; readonly configured: boolean; readonly sourceRef?: string } | null> => {
    const clean = nonEmptyString(rawRef)
    if (!clean) return null
    if (strictAnthropic && ANTHROPIC_FORBIDDEN_OAUTH_REFS.has(clean.toUpperCase())) {
      oauthRejected = true
      return null
    }
    if (strictAnthropic || options.readValue) {
      const val = await resolveCredentialRefValue(ctx, clean)
      if (!val) return null
      if (strictAnthropic && isAnthropicOAuthTokenValue(val)) {
        oauthRejected = true
        return null
      }
      return {
        ...(options.readValue ? { value: val } : {}),
        configured: true,
        sourceRef: clean,
      }
    }
    if (await isCredentialRefConfigured(ctx, clean)) {
      return { configured: true, sourceRef: clean }
    }
    return null
  }

  const detectAnthropicForbiddenEnvFallback = async (): Promise<void> => {
    if (!strictAnthropic || oauthRejected) return
    for (const forbiddenRef of ANTHROPIC_FORBIDDEN_OAUTH_REFS) {
      if (await isCredentialRefConfigured(ctx, forbiddenRef)) {
        oauthRejected = true
        break
      }
    }
  }

  const tryOfficialDiscovery = async (
    baseURL: string,
    headers?: Readonly<Record<string, string>>,
  ): Promise<ResolvedEndpointAndCredential> => {
    // 1. Check stored llm-pi-ai api-key record (never touching OAuth grant payloads)
    for (const piId of options.piProviderIds) {
      const record = await readPiAiStoredRecord(ctx, piId)
      if (!record) continue
      if (strictAnthropic && record.kind === 'grant') {
        oauthRejected = true
        continue
      }
      if (record.kind === 'api-key') {
        const storedKey = nonEmptyString(record.key)
        if (storedKey) {
          if (strictAnthropic && isAnthropicOAuthTokenValue(storedKey)) {
            oauthRejected = true
          } else {
            return {
              baseURL,
              ...(headers ? { headers } : {}),
              ...(options.readValue ? { value: storedKey } : {}),
              configured: true,
              sourceRef: `${LLM_PI_AI_RECORD_SCOPE}/${piId}`,
            }
          }
        }
        if (record.env) {
          for (const envName of options.defaultEnvRefs) {
            const val = nonEmptyString(record.env[envName])
            if (!val) continue
            if (strictAnthropic && isAnthropicOAuthTokenValue(val)) {
              oauthRejected = true
              continue
            }
            return {
              baseURL,
              ...(headers ? { headers } : {}),
              ...(options.readValue ? { value: val } : {}),
              configured: true,
              sourceRef: `${LLM_PI_AI_RECORD_SCOPE}/${piId}:${envName}`,
            }
          }
        }
      }
    }

    // 2. Check standard vendor environment / credential refs
    for (const ref of options.defaultEnvRefs) {
      const hit = await checkSingleRef(ref)
      if (hit) {
        return {
          baseURL,
          ...(headers ? { headers } : {}),
          ...hit,
        }
      }
    }

    await detectAnthropicForbiddenEnvFallback()
    return {
      baseURL,
      ...(headers ? { headers } : {}),
      configured: false,
      sourceRef: options.defaultEnvRefs[0],
      ...(oauthRejected ? { oauthRejected: true } : {}),
    }
  }

  const cleanOverrideBase = nonEmptyString(options.overrideBaseURL)
  const cleanOverrideRef = nonEmptyString(options.overrideApiKeyEnv)
  const hints = readPiAiRouteHints(ctx, options.piProviderIds)

  // Case 1: Explicit Apsis overrideBaseURL set
  if (cleanOverrideBase !== undefined) {
    const baseURL = normalizeBaseUrl(cleanOverrideBase)
    if (cleanOverrideRef !== undefined) {
      const hit = await checkSingleRef(cleanOverrideRef)
      if (hit) return { baseURL, ...hit }
      return {
        baseURL,
        configured: false,
        sourceRef: cleanOverrideRef,
        ...(oauthRejected ? { oauthRejected: true } : {}),
      }
    }
    if (isSameHttpOrigin(baseURL, options.defaultBaseURL)) {
      return tryOfficialDiscovery(baseURL)
    }
    return {
      baseURL,
      configured: false,
      misconfiguredReason:
        'Custom baseURL uses a non-official origin without an explicit apiKeyEnv; refusing to send official vendor API key.',
    }
  }

  // Case 2: Explicit Apsis overrideApiKeyEnv set (no overrideBaseURL)
  if (cleanOverrideRef !== undefined) {
    // Only reuse pi-ai's baseURL if the route names the exact same apiKeyEnv (or shares official origin)
    const canPairWithRouteBase =
      hints.baseURL !== undefined &&
      (hints.apiKeyEnv === cleanOverrideRef || isSameHttpOrigin(hints.baseURL, options.defaultBaseURL))
    const baseURL = normalizeBaseUrl(canPairWithRouteBase ? hints.baseURL! : options.defaultBaseURL)
    const hit = await checkSingleRef(cleanOverrideRef)
    if (hit) {
      return {
        baseURL,
        ...(canPairWithRouteBase && hints.headers ? { headers: hints.headers } : {}),
        ...hit,
      }
    }
    return {
      baseURL,
      ...(canPairWithRouteBase && hints.headers ? { headers: hints.headers } : {}),
      configured: false,
      sourceRef: cleanOverrideRef,
      ...(oauthRejected ? { oauthRejected: true } : {}),
    }
  }

  // Case 3: Inherit from mounted llm-pi-ai route (strictly paired)
  const routeHasCustomOrigin =
    hints.baseURL !== undefined && !isSameHttpOrigin(hints.baseURL, options.defaultBaseURL)

  if (hints.apiKeyEnv !== undefined) {
    // Upstream llm-pi-ai contract: once apiKeyEnv is named on a route, a miss MUST NOT fall back to ambient vendor keys
    const baseURL = normalizeBaseUrl(hints.baseURL ?? options.defaultBaseURL)
    const hit = await checkSingleRef(hints.apiKeyEnv)
    if (hit) {
      return {
        baseURL,
        ...(hints.headers ? { headers: hints.headers } : {}),
        ...hit,
      }
    }
    return {
      baseURL,
      ...(hints.headers ? { headers: hints.headers } : {}),
      configured: false,
      sourceRef: hints.apiKeyEnv,
      ...(oauthRejected ? { oauthRejected: true } : {}),
    }
  }

  if (routeHasCustomOrigin) {
    // Custom relay baseURL without any named apiKeyEnv: NEVER send official vendor key to the relay
    return {
      baseURL: normalizeBaseUrl(hints.baseURL!),
      ...(hints.headers ? { headers: hints.headers } : {}),
      configured: false,
      misconfiguredReason:
        'Inherited pi-ai route uses a custom relay baseURL without apiKeyEnv; refusing to send official vendor API key.',
    }
  }

  // Case 4: Standard official vendor endpoint + discovery
  const officialBase = normalizeBaseUrl(hints.baseURL ?? options.defaultBaseURL)
  return tryOfficialDiscovery(officialBase, hints.headers)
}

export async function resolvePiAiApiKey(
  ctx: Context,
  options: {
    readonly piProviderIds: readonly string[]
    readonly overrideRef?: string
    readonly defaultEnvRefs: readonly string[]
    readonly readValue: boolean
    readonly defaultBaseURL?: string
    readonly overrideBaseURL?: string
  },
): Promise<ResolvedApiCredential> {
  const res = await resolveModelGroundingEndpointAndCredential(ctx, {
    piProviderIds: options.piProviderIds,
    defaultBaseURL: options.defaultBaseURL ?? 'https://api.openai.com/v1',
    overrideBaseURL: options.overrideBaseURL,
    overrideApiKeyEnv: options.overrideRef,
    defaultEnvRefs: options.defaultEnvRefs,
    readValue: options.readValue,
    strictAnthropicApiKeyOnly: false,
  })
  return {
    ...(res.value !== undefined ? { value: res.value } : {}),
    configured: res.configured,
    ...(res.sourceRef !== undefined ? { sourceRef: res.sourceRef } : {}),
  }
}

/**
 * Strictly resolve a standard Anthropic API key ONLY (P3-P0-02).
 * Rejects OAuth / personal subscription `grant` records, forbidden env names
 * (`ANTHROPIC_OAUTH_TOKEN`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`),
 * and any credential VALUE matching `/sk-ant-oat/i` across all resolution paths.
 */
export async function resolveAnthropicApiKeyOnly(
  ctx: Context,
  options: {
    readonly overrideRef?: string
    readonly overrideBaseURL?: string
    readonly readValue: boolean
  },
): Promise<ResolvedApiCredential> {
  const res = await resolveModelGroundingEndpointAndCredential(ctx, {
    piProviderIds: ['anthropic'],
    defaultBaseURL: 'https://api.anthropic.com',
    overrideBaseURL: options.overrideBaseURL,
    overrideApiKeyEnv: options.overrideRef,
    defaultEnvRefs: ['ANTHROPIC_API_KEY'],
    readValue: options.readValue,
    strictAnthropicApiKeyOnly: true,
  })
  return {
    ...(res.value !== undefined ? { value: res.value } : {}),
    configured: res.configured,
    ...(res.sourceRef !== undefined ? { sourceRef: res.sourceRef } : {}),
    ...(res.oauthRejected ? { oauthRejected: true } : {}),
  }
}

export function resolveDeepSeekSearchTarget(ctx: Context): DeepSeekSearchTarget {
  const webCfg = findActiveLoaderConfig(ctx, WEB_DEEPSEEK_API_PACKAGE)
  const ownBase = nonEmptyString(unwrapVolatile(webCfg?.searchBaseURL))
  const ownRef = nonEmptyString(unwrapVolatile(webCfg?.searchApiKeyEnv))
  const billingRaw = nonEmptyString(unwrapVolatile(webCfg?.searchBilling))
  const billing: 'auto' | 'account' | 'api-key' =
    billingRaw === 'account' || billingRaw === 'api-key' ? billingRaw : 'auto'

  const rawCount = unwrapVolatile(webCfg?.count)
  const count =
    typeof rawCount === 'number' && Number.isInteger(rawCount) && rawCount >= 1 && rawCount <= 50 ? rawCount : 10
  const rawRps = unwrapVolatile(webCfg?.searchRequestsPerSecond)
  const requestsPerSecond =
    typeof rawRps === 'number' && Number.isInteger(rawRps) && rawRps >= 1 ? rawRps : 5
  const rawSendOri = unwrapVolatile(webCfg?.sendOriginalQuestion)
  const sendOriginalQuestion = typeof rawSendOri === 'boolean' ? rawSendOri : true

  if (ownBase !== undefined || ownRef !== undefined) {
    return {
      baseURL: normalizeBaseUrl(ownBase ?? 'https://api.deepseek.com/v1/tools'),
      billing: 'api-key',
      apiKeyEnv: ownRef ?? 'DEEPSEEK_API_KEY',
      customEndpoint: true,
      count,
      requestsPerSecond,
      sendOriginalQuestion,
    }
  }

  // Respect official DeepSeek API-key route origin (config baseURL or DEEPSEEK_BASE_URL env) if mounted
  const officialCfg = findActiveLoaderConfig(ctx, LLM_DEEPSEEK_API_KEY_PACKAGE)
  const officialBase =
    nonEmptyString(unwrapVolatile(officialCfg?.baseURL)) ?? readAmbientEnv(ctx, 'DEEPSEEK_BASE_URL')
  const officialKeyEnv = nonEmptyString(unwrapVolatile(officialCfg?.apiKeyEnv)) ?? 'DEEPSEEK_API_KEY'

  let baseURL = 'https://api.deepseek.com/v1/tools'
  let customEndpoint = false
  if (officialBase && isValidHttpUrl(officialBase)) {
    try {
      const origin = new URL(officialBase).origin
      baseURL = `${origin}/v1/tools`
      customEndpoint = !isSameHttpOrigin(origin, 'https://api.deepseek.com')
    } catch {
      baseURL = 'https://api.deepseek.com/v1/tools'
    }
  }

  return {
    baseURL,
    billing,
    apiKeyEnv: officialKeyEnv,
    customEndpoint,
    count,
    requestsPerSecond,
    sendOriginalQuestion,
  }
}

export async function isDeepSeekApiKeyReady(ctx: Context): Promise<boolean> {
  const target = resolveDeepSeekSearchTarget(ctx)
  if (target.billing === 'account') return false
  return isCredentialRefConfigured(ctx, target.apiKeyEnv)
}

export async function resolveDeepSeekApiKeyAuth(ctx: Context): Promise<{
  readonly kind: 'api-key'
  readonly endpoint: string
  readonly headers: Readonly<Record<string, string>>
  readonly secret: string
} | null> {
  const target = resolveDeepSeekSearchTarget(ctx)
  if (target.billing === 'account') return null
  const key = await resolveCredentialRefValue(ctx, target.apiKeyEnv)
  if (!key) return null
  return {
    kind: 'api-key',
    endpoint: `${target.baseURL}/search`,
    headers: { authorization: `Bearer ${key}` },
    secret: key,
  }
}

export async function isDeepSeekSearchReady(ctx: Context, llmProvider: string | undefined): Promise<boolean> {
  const target = resolveDeepSeekSearchTarget(ctx)
  const account = getOptionalService<OptionalDeepSeekAccountService>(ctx, 'deepseekAccount')
  const endpoint = `${target.baseURL}/search`

  const checkAccount = async (): Promise<boolean> => {
    if (!account) return false
    if (typeof account.resolveRequestCredential === 'function') {
      try {
        const cred = await account.resolveRequestCredential(endpoint)
        return Boolean(
          cred &&
            !cred.revoked?.aborted &&
            cred.headers &&
            Object.keys(cred.headers).length > 0,
        )
      } catch {
        return false
      }
    }
    if (typeof account.resolveToken !== 'function') return false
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
  readonly secrets?: readonly string[]
  readonly rejectToken?: () => Promise<void>
  readonly revoked?: AbortSignal
} | null> {
  const target = resolveDeepSeekSearchTarget(ctx)
  const endpoint = `${target.baseURL}/search`
  const account = getOptionalService<OptionalDeepSeekAccountService>(ctx, 'deepseekAccount')

  const tryAccount = async (): Promise<{
    readonly kind: 'account'
    readonly endpoint: string
    readonly headers: Readonly<Record<string, string>>
    readonly secret: string
    readonly secrets?: readonly string[]
    readonly rejectToken?: () => Promise<void>
    readonly revoked?: AbortSignal
  } | null> => {
    if (!account) return null
    if (typeof account.resolveRequestCredential === 'function') {
      try {
        const cred = await account.resolveRequestCredential(endpoint)
        if (!cred || cred.revoked?.aborted || !cred.headers || Object.keys(cred.headers).length === 0) {
          return null
        }
        const secretSource = cred.credentialHeaders ?? cred.headers
        const secrets = Object.values(secretSource)
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        return {
          kind: 'account',
          endpoint,
          headers: { ...cred.headers },
          secret: secrets[0] ?? '',
          secrets,
          ...(typeof cred.reject === 'function' ? { rejectToken: () => cred.reject!() } : {}),
          ...(cred.revoked ? { revoked: cred.revoked } : {}),
        }
      } catch {
        return null
      }
    }
    if (typeof account.resolveToken !== 'function') return null
    try {
      const token = await account.resolveToken(endpoint)
      if (token && token.length > 0) {
        return {
          kind: 'account',
          endpoint,
          headers: { 'x-dsh-auth-token': token },
          secret: token,
          secrets: [token],
          ...(typeof account.rejectToken === 'function'
            ? { rejectToken: async () => { await account.rejectToken!(token) } }
            : {}),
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
  // Any explicit non-DeepSeek conversation route MUST NOT reuse DeepSeek account sign-in tokens (P1-01)
  if (llmProvider !== undefined && llmProvider !== 'deepseek') {
    return tryApiKey()
  }
  return (await tryApiKey()) ?? (await tryAccount())
}
