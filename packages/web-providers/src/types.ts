/**
 * Shared neutral contracts for `@apsis-ai/web-providers` (safe for both Node Host and Browser Client).
 */

export const APSIS_AUTO_PROVIDER_ID = 'apsis-auto' as const
export const DEEPSEEK_SEARCH_API_PROVIDER_ID = 'deepseek-search-api' as const

export const MODEL_GROUNDING_PROVIDER_IDS = [
  'gemini-grounding',
  'openai-web-search',
  'claude-web-search',
  'openrouter-online',
] as const

export type ModelGroundingProviderId = (typeof MODEL_GROUNDING_PROVIDER_IDS)[number]

export const THIRD_PARTY_PROVIDER_IDS = ['bocha', 'tavily', 'brave', 'searxng'] as const

export type ThirdPartyProviderId = (typeof THIRD_PARTY_PROVIDER_IDS)[number]

export const GENERAL_SEARCH_PROVIDER_IDS = [
  DEEPSEEK_SEARCH_API_PROVIDER_ID,
  ...THIRD_PARTY_PROVIDER_IDS,
] as const

export type GeneralSearchProviderId = (typeof GENERAL_SEARCH_PROVIDER_IDS)[number]

export type ApsisRegisteredSearchProviderId =
  | typeof APSIS_AUTO_PROVIDER_ID
  | ModelGroundingProviderId
  | ThirdPartyProviderId

export type FallbackThirdPartyChoice = 'auto' | GeneralSearchProviderId

export type WebProviderKind = 'router' | 'deepseek-native' | 'model-grounding' | 'third-party'

export type WebRouteResolutionKind =
  | 'deepseek-native'
  | 'model-grounding'
  | 'third-party'
  | 'explicit-provider'
  | 'disabled'
  | 'unconfigured'

export interface WebRouteResolution {
  readonly requestedProvider: string
  readonly llmProvider?: string
  readonly resolvedProviderId: string | null
  readonly kind: WebRouteResolutionKind
  readonly reason: string
}

export interface WebProviderStatusView {
  readonly id: string
  readonly kind: WebProviderKind
  readonly title: string
  readonly enabled: boolean
  readonly configured: boolean
  readonly ready: boolean
  readonly credentialRef?: string
  readonly endpoint?: string
  readonly model?: string
  readonly note?: string
}

export interface RecentWebSearchEvent {
  readonly timestamp: number
  readonly queryPreview: string
  readonly llmProvider?: string
  readonly resolvedProviderId: string
  readonly kind: WebRouteResolutionKind
  readonly sourceCount: number
  readonly hasSynthesizedContent: boolean
  readonly durationMs: number
  readonly status: 'ok' | 'aborted' | 'error'
  readonly errorMessage?: string
}

export interface WebProvidersLastError {
  readonly at: number
  readonly where: string
  readonly message: string
}

export interface ApsisWebProvidersSnapshot {
  readonly revision: number
  readonly enableWebSearch: boolean
  readonly preferNativeModelSearch: boolean
  readonly allowDeepSeekCrossModelSearch: boolean
  readonly deepseekApiKeyConfigured: boolean
  readonly deepseekCrossModelEligible?: boolean
  readonly fallbackThirdPartyProvider: FallbackThirdPartyChoice
  readonly activeWebSearchProvider: string
  readonly activeWebFetchProvider: string
  readonly fetchHealthy: boolean
  readonly providers: readonly WebProviderStatusView[]
  readonly currentRoute: WebRouteResolution
  readonly lastSearch: RecentWebSearchEvent | null
  readonly recentSearches: readonly RecentWebSearchEvent[]
  readonly lastError: WebProvidersLastError | null
}

export interface WebProvidersEditableSettings {
  enableWebSearch?: boolean
  preferNativeModelSearch?: boolean
  allowDeepSeekCrossModelSearch?: boolean
  fallbackThirdPartyProvider?: FallbackThirdPartyChoice
  requestTimeoutMs?: number
  // Model-native Route A grounding settings
  geminiGroundingEnabled?: boolean
  geminiModel?: string
  geminiBaseURL?: string
  geminiApiKeyEnv?: string
  openaiWebSearchEnabled?: boolean
  openaiModel?: string
  openaiBaseURL?: string
  openaiApiKeyEnv?: string
  openaiSearchContextSize?: 'low' | 'medium' | 'high'
  claudeWebSearchEnabled?: boolean
  claudeModel?: string
  claudeBaseURL?: string
  claudeApiKeyEnv?: string
  /** Maximum web_search steps per Claude call; 0 means unlimited (omits max_uses). */
  claudeMaxUses?: number
  openrouterOnlineEnabled?: boolean
  openrouterModel?: string
  openrouterBaseURL?: string
  openrouterApiKeyEnv?: string
  // Third-party search engines
  bochaApiKeyEnv?: string
  bochaBaseURL?: string
  bochaFreshness?: 'noLimit' | 'oneDay' | 'oneWeek' | 'oneMonth' | 'oneYear'
  tavilyApiKeyEnv?: string
  tavilyBaseURL?: string
  tavilySearchDepth?: 'basic' | 'advanced'
  tavilyIncludeAnswer?: boolean
  braveApiKeyEnv?: string
  braveBaseURL?: string
  searxngBaseURL?: string
  searxngLanguage?: string
  searxngCategories?: string
}

export type WebProvidersClientActionRequest =
  | {
      readonly action: 'set_credential'
      readonly ref: string
      readonly value: string
    }
  | {
      readonly action: 'unset_credential'
      readonly ref: string
    }
  | {
      readonly action: 'probe_route'
      readonly llmProvider?: string
    }
  | {
      readonly action: 'test_search'
      readonly providerId?: string
      readonly query?: string
      readonly llmProvider?: string
    }

export interface WebSearchTestResult {
  readonly providerId: string
  readonly resolvedProviderId: string | null
  readonly sourceCount: number
  readonly hasContent: boolean
  readonly durationMs: number
  readonly sampleUrls: readonly string[]
}
