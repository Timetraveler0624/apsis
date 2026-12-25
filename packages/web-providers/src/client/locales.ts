export const LOCALE_NS = 'apsis.webProviders' as const

export type WebProvidersLocaleKey =
  | 'title'
  | 'subtitle'
  | 'enableWebSearchLabel'
  | 'enableWebSearchHint'
  | 'preferNativeLabel'
  | 'fallbackLabel'
  | 'fallbackAuto'
  | 'routeCardTitle'
  | 'activeSearchProvider'
  | 'activeFetchProvider'
  | 'fetchHealthyTag'
  | 'resolvedBackend'
  | 'providersCardTitle'
  | 'statusReady'
  | 'statusUnconfigured'
  | 'statusDisabled'
  | 'thirdPartyCardTitle'
  | 'saveKeyButton'
  | 'clearKeyButton'
  | 'savedKeyFeedback'
  | 'clearedKeyFeedback'
  | 'testButton'
  | 'searxngUrlLabel'
  | 'searxngPlaceholder'
  | 'recentCardTitle'
  | 'noRecentSearches'
  | 'claudeOauthNotice'
  | 'lastErrorPrefix'
  | 'fields.enableWebSearch'
  | 'fields.enableWebSearch.hint'
  | 'fields.preferNativeModelSearch'
  | 'fields.preferNativeModelSearch.hint'
  | 'fields.allowDeepSeekCrossModelSearch'
  | 'fields.allowDeepSeekCrossModelSearch.hint'
  | 'fields.fallbackThirdPartyProvider'
  | 'fields.fallbackThirdPartyProvider.hint'
  | 'fields.requestTimeoutMs'
  | 'fields.requestTimeoutMs.hint'
  | 'fields.geminiGroundingEnabled'
  | 'fields.geminiGroundingEnabled.hint'
  | 'fields.geminiModel'
  | 'fields.geminiModel.hint'
  | 'fields.geminiBaseURL'
  | 'fields.geminiBaseURL.hint'
  | 'fields.geminiApiKeyEnv'
  | 'fields.geminiApiKeyEnv.hint'
  | 'fields.openaiWebSearchEnabled'
  | 'fields.openaiWebSearchEnabled.hint'
  | 'fields.openaiModel'
  | 'fields.openaiModel.hint'
  | 'fields.openaiBaseURL'
  | 'fields.openaiBaseURL.hint'
  | 'fields.openaiApiKeyEnv'
  | 'fields.openaiApiKeyEnv.hint'
  | 'fields.openaiSearchContextSize'
  | 'fields.openaiSearchContextSize.hint'
  | 'fields.claudeWebSearchEnabled'
  | 'fields.claudeWebSearchEnabled.hint'
  | 'fields.claudeModel'
  | 'fields.claudeModel.hint'
  | 'fields.claudeBaseURL'
  | 'fields.claudeBaseURL.hint'
  | 'fields.claudeApiKeyEnv'
  | 'fields.claudeApiKeyEnv.hint'
  | 'fields.claudeMaxUses'
  | 'fields.claudeMaxUses.hint'
  | 'fields.openrouterOnlineEnabled'
  | 'fields.openrouterOnlineEnabled.hint'
  | 'fields.openrouterModel'
  | 'fields.openrouterModel.hint'
  | 'fields.openrouterBaseURL'
  | 'fields.openrouterBaseURL.hint'
  | 'fields.openrouterApiKeyEnv'
  | 'fields.openrouterApiKeyEnv.hint'
  | 'fields.bochaApiKeyEnv'
  | 'fields.bochaApiKeyEnv.hint'
  | 'fields.bochaBaseURL'
  | 'fields.bochaBaseURL.hint'
  | 'fields.bochaFreshness'
  | 'fields.bochaFreshness.hint'
  | 'fields.tavilyApiKeyEnv'
  | 'fields.tavilyApiKeyEnv.hint'
  | 'fields.tavilyBaseURL'
  | 'fields.tavilyBaseURL.hint'
  | 'fields.tavilySearchDepth'
  | 'fields.tavilySearchDepth.hint'
  | 'fields.tavilyIncludeAnswer'
  | 'fields.tavilyIncludeAnswer.hint'
  | 'fields.braveApiKeyEnv'
  | 'fields.braveApiKeyEnv.hint'
  | 'fields.braveBaseURL'
  | 'fields.braveBaseURL.hint'
  | 'fields.searxngBaseURL'
  | 'fields.searxngBaseURL.hint'
  | 'fields.searxngLanguage'
  | 'fields.searxngLanguage.hint'
  | 'fields.searxngCategories'
  | 'fields.searxngCategories.hint'

export const zh: Record<WebProvidersLocaleKey, string> = {
  title: '联网检索',
  subtitle: '统一管理 apsis-auto 防歧义智能路由、御三家与 OpenRouter 幕后原生联网（路线 A）以及博查 / Tavily / Brave / SearXNG 第三方引擎。',
  enableWebSearchLabel: '启用联网搜索能力（web_search）',
  enableWebSearchHint: '关闭此项仅隐藏搜索工具并保持 ctx.web 总线活跃，本地免费网页抓取（web_fetch）始终不受影响。',
  preferNativeLabel: '优先复用当前对话模型的原生联网能力（DeepSeek / Gemini / OpenAI / Claude 标准 API Key / OpenRouter）',
  fallbackLabel: '其他 42+ 模型与自定义中转的默认第三方回退源',
  fallbackAuto: '自动挑选首个已配置的通用引擎（DeepSeek → Bocha → Tavily → Brave → SearXNG）',
  routeCardTitle: '当前生效联网路由',
  activeSearchProvider: '搜索总线配置',
  activeFetchProvider: '网页抓取后端',
  fetchHealthyTag: '本地免费抓取正常',
  resolvedBackend: '实际解析后端',
  providersCardTitle: '全部已注册搜索源状态',
  statusReady: '已就绪',
  statusUnconfigured: '未配置密钥/地址',
  statusDisabled: '已关闭',
  thirdPartyCardTitle: '第三方搜索引擎',
  saveKeyButton: '安全保存密钥',
  clearKeyButton: '清除',
  savedKeyFeedback: '已保存密钥：',
  clearedKeyFeedback: '已清除密钥：',
  testButton: '连通性测试',
  searxngUrlLabel: '自建 SearXNG 实例地址',
  searxngPlaceholder: '例如 http://127.0.0.1:8080',
  recentCardTitle: '最近联网记录',
  noRecentSearches: '本次启动尚未发起联网搜索。',
  claudeOauthNotice: '安全守则：claude-web-search 仅接受标准 ANTHROPIC_API_KEY，严禁读取个人订阅 OAuth 令牌。',
  lastErrorPrefix: '最近联网告警',
  'fields.enableWebSearch': '启用联网搜索',
  'fields.enableWebSearch.hint': '控制是否向模型暴露 web_search 工具；关闭后不影响本地免费网页抓取（web_fetch）。',
  'fields.preferNativeModelSearch': '优先使用当前模型原生联网',
  'fields.preferNativeModelSearch.hint': '开启后 apsis-auto 优先路由到当前对话模型的原生搜索能力（DeepSeek / Gemini / OpenAI / Claude / OpenRouter）。',
  'fields.allowDeepSeekCrossModelSearch': '允许其他模型复用 DeepSeek 搜索 API',
  'fields.allowDeepSeekCrossModelSearch.hint': '开启且已配置 DEEPSEEK_API_KEY 时，非 DeepSeek 模型或关闭原生优先时可直接复用 DeepSeek 官方搜索 API（仅账号登录不可跨模型复用）。',
  'fields.fallbackThirdPartyProvider': '通用首选搜索引擎',
  'fields.fallbackThirdPartyProvider.hint': '当前模型无原生联网、关闭原生优先或回退触发时选用的通用引擎（auto 按 DeepSeek → Bocha → Tavily → Brave → SearXNG 自动挑选）。',
  'fields.requestTimeoutMs': '联网请求超时（毫秒）',
  'fields.requestTimeoutMs.hint': '单次搜索请求（含响应体读取）的超时上限（3000–180000，默认 55000）。',
  'fields.geminiGroundingEnabled': '启用 Gemini 原生搜索',
  'fields.geminiGroundingEnabled.hint': '允许 apsis-auto 为 Gemini 路线调用 Google Search Grounding。',
  'fields.geminiModel': 'Gemini 检索模型',
  'fields.geminiModel.hint': '用于幕后 Google Search Grounding 检索调用的 Gemini 模型 ID。',
  'fields.geminiBaseURL': 'Gemini 自定义接口地址',
  'fields.geminiBaseURL.hint': '可选：覆盖 Gemini Grounding 请求地址；若填非官方中转站，须同步指定对应密钥引用。',
  'fields.geminiApiKeyEnv': 'Gemini 密钥引用名',
  'fields.geminiApiKeyEnv.hint': '可选：自定义 Gemini API Key 凭证引用名（留空则同源继承或使用 GEMINI_API_KEY）。',
  'fields.openaiWebSearchEnabled': '启用 OpenAI 原生搜索',
  'fields.openaiWebSearchEnabled.hint': '允许 apsis-auto 为 OpenAI 路线调用 Responses API web_search_preview。',
  'fields.openaiModel': 'OpenAI 检索模型',
  'fields.openaiModel.hint': '用于幕后执行 OpenAI 原生联网检索的模型 ID。',
  'fields.openaiBaseURL': 'OpenAI 自定义接口地址',
  'fields.openaiBaseURL.hint': '可选：覆盖 OpenAI 联网接口地址；非官方地址须同步配置对应密钥引用。',
  'fields.openaiApiKeyEnv': 'OpenAI 密钥引用名',
  'fields.openaiApiKeyEnv.hint': '可选：自定义 OpenAI API Key 凭证引用名（留空则同源继承或使用 OPENAI_API_KEY）。',
  'fields.openaiSearchContextSize': 'OpenAI 检索上下文体量',
  'fields.openaiSearchContextSize.hint': '控制 OpenAI web_search_preview 拉取的网页片段规模（low / medium / high，默认 medium）。',
  'fields.claudeWebSearchEnabled': '启用 Claude 原生搜索',
  'fields.claudeWebSearchEnabled.hint': '允许使用标准 ANTHROPIC_API_KEY 调用 Claude 服务端 web_search（严禁个人订阅 OAuth 令牌）。',
  'fields.claudeModel': 'Claude 检索模型',
  'fields.claudeModel.hint': '用于幕后执行 Claude web_search 的模型 ID。',
  'fields.claudeBaseURL': 'Claude 自定义接口地址',
  'fields.claudeBaseURL.hint': '可选：覆盖 Anthropic 联网接口地址；非官方地址须同步配置对应密钥引用。',
  'fields.claudeApiKeyEnv': 'Claude 密钥引用名',
  'fields.claudeApiKeyEnv.hint': '可选：标准 Anthropic API Key 的凭证引用名（自动拦截 OAuth 引用名与 OAuth 令牌值）。',
  'fields.claudeMaxUses': 'Claude 单次最多检索步数',
  'fields.claudeMaxUses.hint': '限制单次 Claude 联网调用内允许触发的搜索次数上限（0 表示不设上限，默认 0）。',
  'fields.openrouterOnlineEnabled': '启用 OpenRouter :online 联网',
  'fields.openrouterOnlineEnabled.hint': '允许 apsis-auto 为 OpenRouter 路线调用带 web 插件的在线检索。',
  'fields.openrouterModel': 'OpenRouter 检索模型',
  'fields.openrouterModel.hint': '用于 OpenRouter 在线检索的底层模型 ID。',
  'fields.openrouterBaseURL': 'OpenRouter 自定义接口地址',
  'fields.openrouterBaseURL.hint': '可选：覆盖 OpenRouter 接口地址；非官方地址须同步配置对应密钥引用。',
  'fields.openrouterApiKeyEnv': 'OpenRouter 密钥引用名',
  'fields.openrouterApiKeyEnv.hint': '可选：自定义 OpenRouter API Key 凭证引用名（留空则同源继承或使用 OPENROUTER_API_KEY）。',
  'fields.bochaApiKeyEnv': '博查搜索密钥引用名',
  'fields.bochaApiKeyEnv.hint': '存放博查（Bocha）API Key 的凭证引用名（默认 BOCHA_API_KEY）。',
  'fields.bochaBaseURL': '博查搜索接口地址',
  'fields.bochaBaseURL.hint': '博查 Web Search API 地址（默认 https://api.bochaai.com/v1/web-search）。',
  'fields.bochaFreshness': '博查结果时效范围',
  'fields.bochaFreshness.hint': '限定博查搜索结果的时间窗口（noLimit / oneDay / oneWeek / oneMonth / oneYear）。',
  'fields.tavilyApiKeyEnv': 'Tavily 密钥引用名',
  'fields.tavilyApiKeyEnv.hint': '存放 Tavily API Key 的凭证引用名（默认 TAVILY_API_KEY）。',
  'fields.tavilyBaseURL': 'Tavily 接口地址',
  'fields.tavilyBaseURL.hint': 'Tavily Search API 地址（默认 https://api.tavily.com/search）。',
  'fields.tavilySearchDepth': 'Tavily 检索深度',
  'fields.tavilySearchDepth.hint': '选择基础快速检索（basic）或高召回深度检索（advanced，默认 basic）。',
  'fields.tavilyIncludeAnswer': 'Tavily 返回综合摘要',
  'fields.tavilyIncludeAnswer.hint': '开启后请求 Tavily 在结果中附带精炼摘要回答。',
  'fields.braveApiKeyEnv': 'Brave 密钥引用名',
  'fields.braveApiKeyEnv.hint': '存放 Brave Search Subscription Token 的凭证引用名（默认 BRAVE_API_KEY）。',
  'fields.braveBaseURL': 'Brave 接口地址',
  'fields.braveBaseURL.hint': 'Brave Web Search API 请求地址。',
  'fields.searxngBaseURL': 'SearXNG 实例地址',
  'fields.searxngBaseURL.hint': '自建 SearXNG 根地址（如 http://127.0.0.1:8080）；若含账号密码会自动转为 Basic Auth 请求头且不在快照中回显。',
  'fields.searxngLanguage': 'SearXNG 默认语言',
  'fields.searxngLanguage.hint': '可选：向 SearXNG 传递的语言过滤参数（如 zh-CN、en、all）。',
  'fields.searxngCategories': 'SearXNG 默认分类',
  'fields.searxngCategories.hint': '可选：逗号分隔的 SearXNG 搜索分类（如 general,it,news）。',
}

export const en: Record<WebProvidersLocaleKey, string> = {
  title: 'Web Search',
  subtitle:
    'Manage apsis-auto routing, Route-A model-native grounding (Gemini, OpenAI, Claude API-key-only, OpenRouter :online), and third-party search engines (Bocha, Tavily, Brave, SearXNG).',
  enableWebSearchLabel: 'Enable web search tool (web_search)',
  enableWebSearchHint:
    'Disabling hides web_search cleanly without unloading ctx.web; free local web_fetch remains unaffected.',
  preferNativeLabel:
    'Prefer native search of the active conversation model (DeepSeek / Gemini / OpenAI / Claude API key / OpenRouter)',
  fallbackLabel: 'Fallback third-party engine for all other 42+ providers & custom gateways',
  fallbackAuto: 'Auto-pick first configured general engine (DeepSeek → Bocha → Tavily → Brave → SearXNG)',
  routeCardTitle: 'Effective Search Routing',
  activeSearchProvider: 'Configured Search Provider',
  activeFetchProvider: 'Configured Fetch Provider',
  fetchHealthyTag: 'Local HTTP Fetch Ready',
  resolvedBackend: 'Resolved Backend',
  providersCardTitle: 'Registered Search Providers',
  statusReady: 'Ready',
  statusUnconfigured: 'Not Configured',
  statusDisabled: 'Disabled',
  thirdPartyCardTitle: 'Third-Party Search Engines',
  saveKeyButton: 'Save Key',
  clearKeyButton: 'Clear',
  savedKeyFeedback: 'Saved key: ',
  clearedKeyFeedback: 'Cleared key: ',
  testButton: 'Test',
  searxngUrlLabel: 'Self-hosted SearXNG Base URL',
  searxngPlaceholder: 'e.g. http://127.0.0.1:8080',
  recentCardTitle: 'Recent Web Searches',
  noRecentSearches: 'No web searches recorded since startup.',
  claudeOauthNotice:
    'Security guard: claude-web-search accepts standard ANTHROPIC_API_KEY only and strictly refuses personal OAuth grants.',
  lastErrorPrefix: 'Last Web Search Notice',
  'fields.enableWebSearch': 'Enable Web Search',
  'fields.enableWebSearch.hint': 'Controls whether the web_search tool is exposed to models; disabling it keeps free local web_fetch active.',
  'fields.preferNativeModelSearch': 'Prefer Active Model Native Search',
  'fields.preferNativeModelSearch.hint': 'When enabled, apsis-auto prefers native search grounding from the active conversation model (DeepSeek, Gemini, OpenAI, Claude, or OpenRouter).',
  'fields.allowDeepSeekCrossModelSearch': 'Allow Other Models to Reuse DeepSeek Search API',
  'fields.allowDeepSeekCrossModelSearch.hint': 'When enabled with DEEPSEEK_API_KEY configured, non-DeepSeek models or fallback routing can reuse DeepSeek Search API (DeepSeek account sign-in alone cannot be reused across models).',
  'fields.fallbackThirdPartyProvider': 'Preferred General Search Engine',
  'fields.fallbackThirdPartyProvider.hint': 'General search engine used when native grounding is unavailable, disabled, or fails (auto checks DeepSeek → Bocha → Tavily → Brave → SearXNG).',
  'fields.requestTimeoutMs': 'Web Request Timeout (ms)',
  'fields.requestTimeoutMs.hint': 'Timeout in milliseconds covering both headers and response body reads (3000–180000, default 55000).',
  'fields.geminiGroundingEnabled': 'Enable Gemini Native Grounding',
  'fields.geminiGroundingEnabled.hint': 'Allow apsis-auto to use Google Search Grounding for Gemini routes.',
  'fields.geminiModel': 'Gemini Grounding Model',
  'fields.geminiModel.hint': 'Gemini model ID used for background Google Search Grounding requests.',
  'fields.geminiBaseURL': 'Gemini Custom Base URL',
  'fields.geminiBaseURL.hint': 'Optional override for the Gemini Grounding endpoint; custom relay URLs require a matching credential override.',
  'fields.geminiApiKeyEnv': 'Gemini Credential Reference',
  'fields.geminiApiKeyEnv.hint': 'Optional credential reference name for Gemini API Key (leave empty to inherit from the active route or GEMINI_API_KEY).',
  'fields.openaiWebSearchEnabled': 'Enable OpenAI Native Web Search',
  'fields.openaiWebSearchEnabled.hint': 'Allow apsis-auto to use the OpenAI Responses API web_search_preview tool.',
  'fields.openaiModel': 'OpenAI Search Model',
  'fields.openaiModel.hint': 'OpenAI model ID used for native web search requests.',
  'fields.openaiBaseURL': 'OpenAI Custom Base URL',
  'fields.openaiBaseURL.hint': 'Optional override for the OpenAI endpoint; non-official hosts require a matching credential reference.',
  'fields.openaiApiKeyEnv': 'OpenAI Credential Reference',
  'fields.openaiApiKeyEnv.hint': 'Optional credential reference name for OpenAI API Key (leave empty to inherit from the active route or OPENAI_API_KEY).',
  'fields.openaiSearchContextSize': 'OpenAI Search Context Size',
  'fields.openaiSearchContextSize.hint': 'Controls how much web context OpenAI web_search_preview fetches (low, medium, or high; default medium).',
  'fields.claudeWebSearchEnabled': 'Enable Claude Native Web Search',
  'fields.claudeWebSearchEnabled.hint': 'Allow Anthropic server-side web_search using a standard ANTHROPIC_API_KEY (personal OAuth tokens are strictly rejected).',
  'fields.claudeModel': 'Claude Search Model',
  'fields.claudeModel.hint': 'Anthropic model ID used for server-side web_search calls.',
  'fields.claudeBaseURL': 'Claude Custom Base URL',
  'fields.claudeBaseURL.hint': 'Optional override for the Anthropic endpoint; non-official hosts require a matching credential reference.',
  'fields.claudeApiKeyEnv': 'Claude Credential Reference',
  'fields.claudeApiKeyEnv.hint': 'Optional credential reference for a standard Anthropic API key (OAuth refs and sk-ant-oat tokens are blocked).',
  'fields.claudeMaxUses': 'Claude Max Search Uses',
  'fields.claudeMaxUses.hint': 'Maximum number of web_search steps allowed per Claude search request (0 for unlimited, default 0).',
  'fields.openrouterOnlineEnabled': 'Enable OpenRouter :online Search',
  'fields.openrouterOnlineEnabled.hint': 'Allow apsis-auto to run OpenRouter web-plugin online search for OpenRouter routes.',
  'fields.openrouterModel': 'OpenRouter Search Model',
  'fields.openrouterModel.hint': 'Underlying OpenRouter model ID used for :online web search requests.',
  'fields.openrouterBaseURL': 'OpenRouter Custom Base URL',
  'fields.openrouterBaseURL.hint': 'Optional override for the OpenRouter endpoint; non-official hosts require a matching credential reference.',
  'fields.openrouterApiKeyEnv': 'OpenRouter Credential Reference',
  'fields.openrouterApiKeyEnv.hint': 'Optional credential reference name for OpenRouter API Key (leave empty to inherit from the active route or OPENROUTER_API_KEY).',
  'fields.bochaApiKeyEnv': 'Bocha Credential Reference',
  'fields.bochaApiKeyEnv.hint': 'Credential reference name storing the Bocha search API key (default: BOCHA_API_KEY).',
  'fields.bochaBaseURL': 'Bocha API Base URL',
  'fields.bochaBaseURL.hint': 'Endpoint URL for the Bocha Web Search API.',
  'fields.bochaFreshness': 'Bocha Result Freshness',
  'fields.bochaFreshness.hint': 'Time filter for Bocha search results (noLimit, oneDay, oneWeek, oneMonth, or oneYear).',
  'fields.tavilyApiKeyEnv': 'Tavily Credential Reference',
  'fields.tavilyApiKeyEnv.hint': 'Credential reference name storing the Tavily API key (default: TAVILY_API_KEY).',
  'fields.tavilyBaseURL': 'Tavily API Base URL',
  'fields.tavilyBaseURL.hint': 'Endpoint URL for the Tavily Search API.',
  'fields.tavilySearchDepth': 'Tavily Search Depth',
  'fields.tavilySearchDepth.hint': 'Choose between fast basic search and deeper advanced extraction (default: basic).',
  'fields.tavilyIncludeAnswer': 'Include Tavily Summary Answer',
  'fields.tavilyIncludeAnswer.hint': 'Request Tavily to include a synthesized summary answer alongside search snippets.',
  'fields.braveApiKeyEnv': 'Brave Credential Reference',
  'fields.braveApiKeyEnv.hint': 'Credential reference name storing the Brave Search subscription token (default: BRAVE_API_KEY).',
  'fields.braveBaseURL': 'Brave API Base URL',
  'fields.braveBaseURL.hint': 'Endpoint URL for the Brave Web Search API.',
  'fields.searxngBaseURL': 'SearXNG Instance Base URL',
  'fields.searxngBaseURL.hint': 'Base URL of a self-hosted SearXNG instance (e.g. http://127.0.0.1:8080); embedded credentials are moved to Basic Auth headers and stripped from snapshots.',
  'fields.searxngLanguage': 'SearXNG Language Filter',
  'fields.searxngLanguage.hint': 'Optional language filter sent to SearXNG (for example zh-CN, en, or all).',
  'fields.searxngCategories': 'SearXNG Categories',
  'fields.searxngCategories.hint': 'Optional comma-separated SearXNG search categories (for example general,it,news).',
}

export const LOCALE_DICTS = { zh, en } as const
