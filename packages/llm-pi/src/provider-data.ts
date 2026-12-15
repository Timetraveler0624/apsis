/** Installed provider defaults for configuration surfaces. */

import type { Provider } from '@earendil-works/pi-ai'
import type { LlmConfigurableProvider } from '@deepseek-ai/dsh-llm'
import { PROVIDER_DATA } from './provider-data.generated.js'

/** Return generated display metadata without executing authentication. */
export function providerDefaultsOf(
  provider: Provider,
): Pick<LlmConfigurableProvider, 'nativeAuth' | 'defaultBaseURL' | 'baseURLEnv'> {
  const data = PROVIDER_DATA[provider.id]
  if (data === undefined) {
    return provider.baseUrl && !provider.baseUrl.includes('{')
      ? { defaultBaseURL: provider.baseUrl }
      : {}
  }
  const { env, ...endpoint } = data
  return { ...endpoint, nativeAuth: { env, oauth: provider.auth.oauth !== undefined } }
}
