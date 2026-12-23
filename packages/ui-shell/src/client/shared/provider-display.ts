import type { ShellTranslate } from '../i18n.js'

export const DEEPSEEK_OFFICIAL_DEFAULT_ORIGIN = 'https://api.deepseek.com'

export const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = Object.freeze({
  'amazon-bedrock': 'Amazon Bedrock',
  'ant-ling': 'Ant Ling',
  anthropic: 'Anthropic',
  azure: 'Azure OpenAI',
  baseten: 'Baseten',
  cerebras: 'Cerebras',
  'cloudflare-ai-gateway': 'Cloudflare AI Gateway',
  'cloudflare-workers-ai': 'Cloudflare Workers AI',
  cohere: 'Cohere',
  deepseek: 'DeepSeek',
  'deepseek-account': 'DeepSeek',
  'deepseek-official': 'DeepSeek',
  fireworks: 'Fireworks AI',
  'github-copilot': 'GitHub Copilot',
  google: 'Google Gemini',
  'google-ai-ultra': 'Google AI Ultra',
  'google-vertex': 'Google Vertex AI',
  groq: 'Groq',
  huggingface: 'Hugging Face',
  'kimi-coding': 'Kimi Coding',
  meta: 'Meta Llama',
  'meta-llama': 'Meta Llama',
  microsoft: 'Microsoft',
  minimax: 'MiniMax',
  'minimax-cn': 'MiniMax (CN)',
  mistral: 'Mistral',
  mistralai: 'Mistral AI',
  moonshotai: 'Moonshot AI',
  'moonshotai-cn': 'Moonshot AI (CN)',
  nousresearch: 'Nous Research',
  nvidia: 'NVIDIA NIM',
  openai: 'OpenAI',
  'openai-codex': 'OpenAI Codex',
  opencode: 'OpenCode',
  'opencode-go': 'OpenCode Go',
  openrouter: 'OpenRouter',
  perplexity: 'Perplexity',
  qwen: 'Qwen',
  'qwen-token-plan': 'Qwen Token Plan',
  'qwen-token-plan-cn': 'Qwen Token Plan (CN)',
  'qwen-token-plan-individual': 'Qwen Token Plan Individual',
  'qwen-token-plan-individual-cn': 'Qwen Token Plan Individual (CN)',
  radius: 'Radius',
  siliconflow: 'SiliconFlow',
  together: 'Together AI',
  typesafe: 'TypeSafe',
  'vercel-ai-gateway': 'Vercel AI Gateway',
  xai: 'xAI',
  'x-ai': 'xAI',
  xiaomi: 'Xiaomi MiMo',
  'xiaomi-token-plan-ams': 'Xiaomi Token Plan (AMS)',
  'xiaomi-token-plan-cn': 'Xiaomi Token Plan (CN)',
  'xiaomi-token-plan-sgp': 'Xiaomi Token Plan (SGP)',
  zai: 'Z.ai',
  'z-ai': 'Z.ai',
  'zai-coding-cn': 'Z.ai Coding (CN)',
})

const ACRONYM_TOKENS: Readonly<Record<string, string>> = Object.freeze({
  ai: 'AI',
  ams: 'AMS',
  api: 'API',
  cn: 'CN',
  llm: 'LLM',
  nim: 'NIM',
  sgp: 'SGP',
  us: 'US',
})

export interface CatalogGroupLike {
  readonly id: string
  readonly name: string
}

export interface ProviderDisplayHintLike {
  readonly provider: string
  readonly displayName?: string
  readonly declared?: boolean
  readonly active?: boolean
  readonly configured?: boolean
  readonly baseURL?: string
  readonly defaultBaseURL?: string
  readonly apiKeyEnv?: string
}

function titleCaseProviderSlug(slug: string): string {
  const parts = slug
    .trim()
    .split(/[-_\s]+/u)
    .filter(Boolean)
  if (parts.length === 0) return slug
  return parts
    .map(part => {
      const lower = part.toLowerCase()
      if (ACRONYM_TOKENS[lower]) return ACRONYM_TOKENS[lower]!
      return part.charAt(0).toUpperCase() + part.slice(1)
    })
    .join(' ')
}

export function normalizeUrlOrigin(rawUrl: string | undefined): string | null {
  const trimmed = rawUrl?.trim()
  if (!trimmed) return null
  try {
    return new URL(trimmed).origin.toLowerCase()
  } catch {
    return trimmed.replace(/\/+$/u, '').toLowerCase()
  }
}

/**
 * Returns true only when `row.baseURL` explicitly points to a different origin than the
 * provider's official default endpoint (e.g. a genuine third-party relay / proxy URL).
 */
export function hasCustomRelayOrigin(
  row: Pick<ProviderDisplayHintLike, 'provider' | 'baseURL' | 'defaultBaseURL'>,
): boolean {
  const configuredOrigin = normalizeUrlOrigin(row.baseURL)
  if (!configuredOrigin) return false
  const officialDefault =
    row.defaultBaseURL ||
    (row.provider === 'deepseek' || row.provider === 'deepseek-official'
      ? DEEPSEEK_OFFICIAL_DEFAULT_ORIGIN
      : undefined)
  const officialOrigin = normalizeUrlOrigin(officialDefault)
  if (!officialOrigin) return true
  return configuredOrigin !== officialOrigin
}

/**
 * Maps built-in provider slugs (including OpenRouter `~`-prefixed vendor prefixes) to clean
 * human-friendly display names while preserving custom provider names and title-casing unknowns.
 */
export function formatProviderDisplayName(
  providerId: string,
  rawDisplayName?: string,
  declared?: boolean,
): string {
  const cleaned = providerId.trim().replace(/^~+/u, '')
  const key = cleaned.toLowerCase()
  const trimmedRaw = rawDisplayName?.trim()
  if (declared === true && trimmedRaw && trimmedRaw.toLowerCase() !== key) {
    return trimmedRaw
  }
  const mapped = PROVIDER_DISPLAY_NAMES[key]
  if (mapped) return mapped
  if (declared === true && trimmedRaw) return trimmedRaw
  if (trimmedRaw && trimmedRaw.toLowerCase() !== key) return trimmedRaw
  return titleCaseProviderSlug(trimmedRaw || cleaned || providerId)
}

function formatBaseCatalogGroupLabel(
  group: CatalogGroupLike,
  providers: readonly ProviderDisplayHintLike[],
  t: ShellTranslate,
  catalogGroups?: readonly CatalogGroupLike[],
): string {
  if (group.id === 'deepseek-account') {
    return t('settings.models.route.deepseekAccount')
  }
  if (group.id === 'deepseek-official') {
    const hasOtherDeepSeek =
      providers.some(
        row =>
          row.provider === 'deepseek-account' ||
          (row.provider === 'deepseek' && (row.active || row.configured)),
      ) ||
      Boolean(catalogGroups?.some(g => g.id === 'deepseek-account' || g.id === 'deepseek'))
    return hasOtherDeepSeek ? t('settings.models.route.deepseekApiKey') : 'DeepSeek'
  }
  if (group.id === 'deepseek') {
    const row = providers.find(p => p.provider === 'deepseek')
    if (row && hasCustomRelayOrigin(row)) {
      return t('settings.models.route.deepseekRelay')
    }
    return t('settings.models.route.deepseekApiKey')
  }
  const row = providers.find(p => p.provider === group.id)
  return formatProviderDisplayName(group.id, row?.displayName ?? group.name, row?.declared)
}

/**
 * Formats clear, distinguishable provider group labels across settings dropdowns and the chat
 * composer model selector so users with multiple DeepSeek routes (Account vs Official API Key
 * vs independent API Key vs third-party relay) and built-in providers always see unified names.
 */
export function formatCatalogGroupLabel(
  group: CatalogGroupLike,
  providers: readonly ProviderDisplayHintLike[],
  t: ShellTranslate,
  catalogGroups?: readonly CatalogGroupLike[],
): string {
  const baseLabel = formatBaseCatalogGroupLabel(group, providers, t, catalogGroups)
  if (!catalogGroups || catalogGroups.length < 2) return baseLabel

  let collisionCount = 0
  for (const candidate of catalogGroups) {
    if (formatBaseCatalogGroupLabel(candidate, providers, t, catalogGroups) === baseLabel) {
      collisionCount += 1
      if (collisionCount > 1) break
    }
  }
  if (collisionCount <= 1) return baseLabel

  if (group.id === 'deepseek-official') {
    return `${baseLabel} · ${t('settings.models.route.officialSuffix')}`
  }
  const row = providers.find(p => p.provider === group.id)
  if (row?.apiKeyEnv) {
    return `${baseLabel} · ${row.apiKeyEnv}`
  }
  return `${baseLabel} (${group.id})`
}
