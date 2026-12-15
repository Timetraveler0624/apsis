import { describe, expect, it, vi } from 'vitest'
import type { Provider } from '@earendil-works/pi-ai'
import {
  GOOGLE_AI_ULTRA_PRIVACY_NOTICE,
  GOOGLE_AI_ULTRA_PROVIDER_ID,
  GOOGLE_AI_ULTRA_TERMS_URL,
  assertValidGoogleAiUltraConfig,
  resolveGoogleAiUltra,
} from '../src/google-ai-ultra.js'

function fakeUltraProvider(): Provider {
  return {
    id: GOOGLE_AI_ULTRA_PROVIDER_ID,
    name: 'Google AI Ultra (Test)',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    auth: {},
    getModels: () => [],
    stream: () => {
      throw new Error('not called')
    },
    streamSimple: () => {
      throw new Error('not called')
    },
  }
}

describe('googleAiUltra opt-in custom OAuth credential seam', () => {
  it('exposes bilingual privacy/terms notice and requires user-supplied credentials', () => {
    expect(GOOGLE_AI_ULTRA_PRIVACY_NOTICE.providerId).toBe('google-ai-ultra')
    expect(GOOGLE_AI_ULTRA_PRIVACY_NOTICE.termsUrl).toBe(GOOGLE_AI_ULTRA_TERMS_URL)
    expect(GOOGLE_AI_ULTRA_PRIVACY_NOTICE.requiresUserClientCredentials).toBe(true)
    expect(GOOGLE_AI_ULTRA_PRIVACY_NOTICE.summaryEn).toContain('Unpaid Services')
    expect(GOOGLE_AI_ULTRA_PRIVACY_NOTICE.summaryZh).toContain('未付费服务条款')
  })

  it('validates credential-ref names strictly before settings persistence', () => {
    expect(() =>
      assertValidGoogleAiUltraConfig({
        enabled: true,
        clientIdEnv: 'MY_GOOGLE_ULTRA_CLIENT_ID',
        clientSecretEnv: 'MY_GOOGLE_ULTRA_CLIENT_SECRET',
        unpaidServicesTermsAccepted: true,
      }),
    ).not.toThrow()

    expect(() =>
      assertValidGoogleAiUltraConfig({
        enabled: true,
        clientIdEnv: 'not-a-valid-ref',
      }),
    ).toThrow(/clientIdEnv/)

    expect(() =>
      assertValidGoogleAiUltraConfig({
        enabled: true,
        clientSecretEnv: '123_INVALID',
      }),
    ).toThrow(/clientSecretEnv/)
  })

  it('enforces the triple gate (enabled + termsAccepted + non-empty user credentials)', async () => {
    const secrets: Record<string, string | undefined> = {
      ULTRA_CLIENT_ID: 'user-client-id.apps.googleusercontent.com',
      ULTRA_CLIENT_SECRET: 'GOCSPX-user-secret',
    }
    const resolver = vi.fn(async (ref: string) => secrets[ref])
    const factory = vi.fn(() => fakeUltraProvider())

    // 1. Default / undefined config: inactive, factory never called
    const off = await resolveGoogleAiUltra(undefined, resolver, factory)
    expect(off.status.active).toBe(false)
    expect(off.provider).toBeUndefined()
    expect(factory).not.toHaveBeenCalled()

    // 2. Enabled + credentials configured, but terms NOT accepted: short-circuits BEFORE reading credentials
    const noTerms = await resolveGoogleAiUltra(
      {
        enabled: true,
        clientIdEnv: 'ULTRA_CLIENT_ID',
        clientSecretEnv: 'ULTRA_CLIENT_SECRET',
        unpaidServicesTermsAccepted: false,
      },
      resolver,
      factory,
    )
    expect(noTerms.status.active).toBe(false)
    expect(noTerms.status.credentialsConfigured).toBe(false)
    expect(noTerms.status.termsAccepted).toBe(false)
    expect(resolver).not.toHaveBeenCalled()
    expect(factory).not.toHaveBeenCalled()

    // 2b. Codex #9/#16: Revocation succeeds even when credential resolver throws!
    const throwingResolver = vi.fn(async () => {
      throw new Error('credential store locked')
    })
    const revokedWithBrokenStore = await resolveGoogleAiUltra(
      {
        enabled: true,
        clientIdEnv: 'ULTRA_CLIENT_ID',
        clientSecretEnv: 'ULTRA_CLIENT_SECRET',
        unpaidServicesTermsAccepted: false,
      },
      throwingResolver,
      factory,
    )
    expect(revokedWithBrokenStore.status.active).toBe(false)
    expect(throwingResolver).not.toHaveBeenCalled()

    // Enabled + terms accepted with throwing credential store degrades cleanly to inactive
    const activeWithBrokenStore = await resolveGoogleAiUltra(
      {
        enabled: true,
        clientIdEnv: 'ULTRA_CLIENT_ID',
        clientSecretEnv: 'ULTRA_CLIENT_SECRET',
        unpaidServicesTermsAccepted: true,
      },
      throwingResolver,
      factory,
    )
    expect(activeWithBrokenStore.status.active).toBe(false)
    expect(activeWithBrokenStore.status.credentialsConfigured).toBe(false)
    expect(factory).not.toHaveBeenCalled()

    // 3. Enabled + terms accepted, but missing secret value: inactive
    const missingSecret = await resolveGoogleAiUltra(
      {
        enabled: true,
        clientIdEnv: 'ULTRA_CLIENT_ID',
        clientSecretEnv: 'MISSING_SECRET_REF',
        unpaidServicesTermsAccepted: true,
      },
      resolver,
      factory,
    )
    expect(missingSecret.status.active).toBe(false)
    expect(missingSecret.status.credentialsConfigured).toBe(false)
    expect(factory).not.toHaveBeenCalled()

    // 4. All three gates satisfied: active, factory receives user credentials, status leaks zero secret values
    const active = await resolveGoogleAiUltra(
      {
        enabled: true,
        clientIdEnv: 'ULTRA_CLIENT_ID',
        clientSecretEnv: 'ULTRA_CLIENT_SECRET',
        unpaidServicesTermsAccepted: true,
      },
      resolver,
      factory,
    )
    expect(active.status.active).toBe(true)
    expect(active.status.credentialsConfigured).toBe(true)
    expect(active.provider?.id).toBe('google-ai-ultra')
    expect(active.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(factory).toHaveBeenCalledTimes(1)
    expect(factory).toHaveBeenCalledWith({
      clientId: 'user-client-id.apps.googleusercontent.com',
      clientSecret: 'GOCSPX-user-secret',
    })
    const serializedStatus = JSON.stringify(active.status)
    expect(serializedStatus).not.toContain('GOCSPX-user-secret')
    expect(serializedStatus).not.toContain('user-client-id.apps.googleusercontent.com')

    // 5. Secret rotation changes fingerprint
    secrets['ULTRA_CLIENT_SECRET'] = 'GOCSPX-rotated-secret'
    const rotated = await resolveGoogleAiUltra(
      {
        enabled: true,
        clientIdEnv: 'ULTRA_CLIENT_ID',
        clientSecretEnv: 'ULTRA_CLIENT_SECRET',
        unpaidServicesTermsAccepted: true,
      },
      resolver,
      factory,
    )
    expect(rotated.fingerprint).not.toBe(active.fingerprint)
  })
})
