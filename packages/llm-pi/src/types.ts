/** Request metadata, catalog refresh status, and service types for @apsis-ai/llm-pi. */

import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

/** Model-hidden routing metadata from the exact prepared adapter call. */
export interface PiAiRequestHeaderContext
  extends Readonly<Pick<GenerateOptions<string>, 'provider' | 'model' | 'sessionId' | 'purpose'>> {
  /** Resolved endpoint of the model selected for this call. */
  readonly baseURL: string
}

/** Disclosure metadata for the opt-in Google AI Ultra plan custom OAuth client seam. */
export interface GoogleAiUltraPrivacyNotice {
  readonly providerId: 'google-ai-ultra'
  readonly termsUrl: string
  readonly summaryEn: string
  readonly summaryZh: string
  readonly requiresUserClientCredentials: true
}

/** Public status snapshot of the Google AI Ultra seam (never exposes secret values). */
export interface GoogleAiUltraStatus {
  readonly enabled: boolean
  readonly termsAccepted: boolean
  readonly credentialsConfigured: boolean
  readonly active: boolean
  readonly clientIdEnv?: string
  readonly clientSecretEnv?: string
  readonly notice: GoogleAiUltraPrivacyNotice
}

/** Outcome of one remote catalog refresh attempt. */
export interface CatalogRefreshOutcome {
  readonly status: 'updated' | 'not-modified' | 'skipped' | 'error'
  readonly changedProviders: readonly string[]
  readonly acceptedModels: number
  readonly rejectedModels: number
  readonly fetchedAt?: string
  readonly error?: string
}

/** Public snapshot of the dual-layer catalog cache state. */
export interface CatalogCacheSnapshot {
  readonly cachePath: string
  readonly loadedFromDisk: boolean
  readonly generation: number
  readonly overlayProviderCount: number
  readonly overlayModelCount: number
  readonly rejectedCount: number
  readonly fetchedAt?: string
  readonly sourceUrl?: string
  readonly etag?: string
  readonly lastModified?: string
  readonly refreshEnabled: boolean
  readonly refreshUrlConfigured: boolean
  readonly lastRefreshError?: string
}

/** Read-only diagnostic snapshot exposed by `ctx.apsisLlmPi` and `/api/apsis/llm-pi/snapshot`. */
export interface ApsisLlmPiSnapshot {
  readonly settingsNs: string
  readonly piAiVersion: string
  readonly configuredProviders: readonly string[]
  readonly catalogProviderCount: number
  readonly catalog: CatalogCacheSnapshot
  readonly googleAiUltra: GoogleAiUltraStatus
}

/** Options accepted by `ApsisLlmPiService.refreshCatalog()`. */
export interface RefreshCatalogOptions {
  /** Override the configured catalog URL for this one-shot refresh. */
  readonly url?: string
  /** Bypass ETag / Last-Modified conditional headers. */
  readonly force?: boolean
  /** Cancellation signal for the HTTP fetch. */
  readonly signal?: AbortSignal
}

/** Host service provided on `ctx.apsisLlmPi` for diagnostics and on-demand catalog hot-refresh. */
export interface ApsisLlmPiService {
  mediaCapabilities(provider: string, model: string): import('@apsis-ai/core-infra/media').MediaCapabilities
  getSnapshot(): ApsisLlmPiSnapshot
  getCatalogStatus(): CatalogCacheSnapshot
  getGoogleAiUltraStatus(): GoogleAiUltraStatus
  getGoogleAiUltraNotice(): GoogleAiUltraPrivacyNotice
  refreshCatalog(options?: RefreshCatalogOptions): Promise<CatalogRefreshOutcome>
}

export const LLM_PI_SNAPSHOT_PATH = '/api/apsis/llm-pi/snapshot' as const
export const LLM_PI_CATALOG_REFRESH_PATH = '/api/apsis/llm-pi/catalog/refresh' as const
