/**
 * Opt-in Google AI Ultra plan custom OAuth client seam.
 *
 * Security & compliance boundary:
 * - Disabled by default (`enabled: false`).
 * - ZERO third-party OAuth Client ID or Client Secret is bundled anywhere in Apsis.
 * - Credentials must be supplied indirectly via `credential-ref` env/store references
 *   (`clientIdEnv`, `clientSecretEnv`) so secrets never enter `cordis.patch.yml`.
 * - Requires explicit `unpaidServicesTermsAccepted: true` acknowledgment before
 *   registering the provider or its OAuth login flow.
 */

import { createHash } from 'node:crypto'
import type { Provider } from '@earendil-works/pi-ai'
import { googleAiUltraProvider } from '@earendil-works/pi-ai/providers/all'
import { isCredentialRefName } from '@deepseek-ai/dsh-credentials'
import type { GoogleAiUltraPrivacyNotice, GoogleAiUltraStatus } from './types.js'

export const GOOGLE_AI_ULTRA_PROVIDER_ID = 'google-ai-ultra' as const
export const GOOGLE_AI_ULTRA_TERMS_URL = 'https://ai.google.dev/gemini-api/terms#unpaid-services' as const

export const GOOGLE_AI_ULTRA_PRIVACY_NOTICE: GoogleAiUltraPrivacyNotice = Object.freeze({
  providerId: GOOGLE_AI_ULTRA_PROVIDER_ID,
  termsUrl: GOOGLE_AI_ULTRA_TERMS_URL,
  summaryEn:
    'Google AI Ultra requires your own Google-approved Desktop OAuth client credentials (none are bundled in Apsis). '
    + 'Requests on the Google AI Ultra plan follow Google\'s Unpaid Services terms: Google may log and review prompts and responses.',
  summaryZh:
    'Google AI Ultra 需要您自行提供经 Google 批准的桌面端 OAuth 客户端凭证（Apsis 不内置任何第三方 OAuth Client ID / Secret）。'
    + '使用 Google AI Ultra 计划的请求遵循 Google 未付费服务条款（Unpaid Services Terms），Google 可能会记录并审查提示词与回复内容。',
  requiresUserClientCredentials: true,
})

export interface GoogleAiUltraConfig {
  /** Master opt-in switch; defaults to false. */
  enabled?: boolean
  /** Credential reference name resolving the user's Google Desktop OAuth Client ID. */
  clientIdEnv?: string
  /** Credential reference name resolving the user's Google Desktop OAuth Client Secret. */
  clientSecretEnv?: string
  /** Explicit user acknowledgment of Google's Unpaid Services privacy/terms notice; defaults to false. */
  unpaidServicesTermsAccepted?: boolean
}

export interface ResolvedGoogleAiUltra {
  readonly provider?: Provider
  readonly status: GoogleAiUltraStatus
  /** Non-secret fingerprint of active credentials for change detection. */
  readonly fingerprint?: string
}

function nonEmptyTrimmed(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Validate `googleAiUltra` configuration references before settings persistence.
 */
export function assertValidGoogleAiUltraConfig(config: GoogleAiUltraConfig | undefined): void {
  if (config === undefined) return
  if (config.clientIdEnv !== undefined && config.clientIdEnv.length > 0 && !isCredentialRefName(config.clientIdEnv)) {
    throw new Error(
      `llm-pi-ai: googleAiUltra.clientIdEnv "${config.clientIdEnv}" is not a valid credential reference name`,
    )
  }
  if (
    config.clientSecretEnv !== undefined
    && config.clientSecretEnv.length > 0
    && !isCredentialRefName(config.clientSecretEnv)
  ) {
    throw new Error(
      `llm-pi-ai: googleAiUltra.clientSecretEnv "${config.clientSecretEnv}" is not a valid credential reference name`,
    )
  }
}

/**
 * Resolve the optional `googleAiUltraProvider` under the strict triple gate:
 * 1. `enabled === true`
 * 2. `unpaidServicesTermsAccepted === true`
 * 3. Both `clientIdEnv` and `clientSecretEnv` resolve to non-empty strings.
 */
export async function resolveGoogleAiUltra(
  config: GoogleAiUltraConfig | undefined,
  resolveCredentialRef: (refName: string) => Promise<string | undefined>,
  factory: typeof googleAiUltraProvider = googleAiUltraProvider,
): Promise<ResolvedGoogleAiUltra> {
  const enabled = config?.enabled === true
  const termsAccepted = config?.unpaidServicesTermsAccepted === true
  const clientIdEnv = nonEmptyTrimmed(config?.clientIdEnv)
  const clientSecretEnv = nonEmptyTrimmed(config?.clientSecretEnv)

  const baseStatus = {
    enabled,
    termsAccepted,
    ...(clientIdEnv === undefined ? {} : { clientIdEnv }),
    ...(clientSecretEnv === undefined ? {} : { clientSecretEnv }),
    notice: GOOGLE_AI_ULTRA_PRIVACY_NOTICE,
  }

  // Compliance / revocation gate: short-circuit BEFORE any credential lookup so
  // disabling Ultra or revoking Unpaid Services consent can NEVER be blocked by a
  // failing credential store.
  if (!enabled || !termsAccepted) {
    return {
      status: {
        ...baseStatus,
        credentialsConfigured: false,
        active: false,
      },
    }
  }

  let clientId: string | undefined
  let clientSecret: string | undefined
  try {
    if (clientIdEnv !== undefined && isCredentialRefName(clientIdEnv)) {
      clientId = nonEmptyTrimmed(await resolveCredentialRef(clientIdEnv))
    }
    if (clientSecretEnv !== undefined && isCredentialRefName(clientSecretEnv)) {
      clientSecret = nonEmptyTrimmed(await resolveCredentialRef(clientSecretEnv))
    }
  } catch {
    return {
      status: {
        ...baseStatus,
        credentialsConfigured: false,
        active: false,
      },
    }
  }

  const credentialsConfigured = clientId !== undefined && clientSecret !== undefined
  if (clientId === undefined || clientSecret === undefined) {
    return {
      status: {
        ...baseStatus,
        credentialsConfigured,
        active: false,
      },
    }
  }

  const fingerprint = createHash('sha256')
    .update(clientId)
    .update('\0')
    .update(clientSecret)
    .digest('hex')

  return {
    provider: factory({ clientId, clientSecret }),
    fingerprint,
    status: {
      ...baseStatus,
      credentialsConfigured: true,
      active: true,
    },
  }
}
