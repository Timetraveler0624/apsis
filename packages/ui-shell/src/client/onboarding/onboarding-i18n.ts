export const ONBOARDING_ZH = {
  // Left-rail collapsed setup badge & model picker trigger
  'onboarding.rail.tooltip': '接入第一个模型',
  'onboarding.picker.setup': '配置模型',
  'onboarding.picker.setupTitle': '尚未配置可用模型，点击接入',

  // Card header & collapse
  'onboarding.title': '接入第一个模型',
  'onboarding.subtitle': '选一种方式，即可开始对话',
  'onboarding.collapseTitle': '收起至左侧栏',

  // DeepSeek official one-click sign-in row
  'onboarding.deepseek.title': 'DeepSeek 账号',
  'onboarding.deepseek.recommended': '新手推荐',
  'onboarding.deepseek.desc': '不懂 API Key？微信扫码或手机号登录就能直接聊',
  'onboarding.deepseek.harness': '跳转页显示 deepseek HARNESS 为正常现象',
  'onboarding.options.show': '已有 API Key 或本地模型？展开配置',
  'onboarding.options.hide': '收起其他接入方式',
  'onboarding.apiKey.learn': '什么是 API Key？↗',
  'onboarding.apiKey.docs': 'https://apsis.dangolab.com/docs/getting-started/first-model/',
  'onboarding.starters.intro': '我第一次用 Apsis，能介绍一下怎么玩，再带我试一件有意思的事吗？',
  'onboarding.starters.cook': '帮我想想今晚吃什么，先问问我冰箱里有什么',
  'onboarding.starters.chat': '我今天有点累，陪我随便聊聊吧',
  'onboarding.deepseek.signIn': '一键登录',
  'onboarding.deepseek.waiting': '等待浏览器授权…',
  'onboarding.deepseek.copyLink': '复制链接',
  'onboarding.deepseek.copied': '已复制',
  'onboarding.deepseek.cancel': '取消',
  'onboarding.deepseek.retry': '重试',
  'onboarding.deepseek.failed': '登录未完成，请重试或改用 API Key',
  'onboarding.deepseek.expired': '授权已超时，请重新发起',

  // Mode tabs (API Key / Local Ollama)
  'onboarding.tab.apiKey': 'API Key',
  'onboarding.tab.ollama': '本地 Ollama',

  // Quick 5 providers (DeepSeek / OpenAI / Anthropic / Gemini / OpenRouter)
  'onboarding.provider.deepseek': 'DeepSeek',
  'onboarding.provider.openai': 'OpenAI',
  'onboarding.provider.anthropic': 'Anthropic',
  'onboarding.provider.google': 'Gemini',
  'onboarding.provider.openrouter': 'OpenRouter',
  'onboarding.apiKey.placeholder': '粘贴 {provider} API Key',
  'onboarding.apiKey.show': '显示密钥',
  'onboarding.apiKey.hide': '隐藏密钥',
  'onboarding.apiKey.submit': '启用',
  'onboarding.apiKey.submitting': '接入中…',
  'onboarding.apiKey.empty': '请输入有效的 API Key',
  'onboarding.apiKey.noModels': '已保存密钥，但暂未获取到可用模型，请检查密钥或前往完整设置查看',
  'onboarding.apiKey.failed': '接入失败：{error}',

  // Local Ollama auto-detect
  'onboarding.ollama.desc': '自动发现本机运行中的 Ollama 模型，无需密钥',
  'onboarding.ollama.endpointLabel': '服务地址',
  'onboarding.ollama.editEndpoint': '修改地址',
  'onboarding.ollama.detect': '探测本地模型',
  'onboarding.ollama.detecting': '正在探测…',
  'onboarding.ollama.notFound': '未在 {url} 检测到可用模型，请确认 Ollama 已启动并已拉取模型',
  'onboarding.ollama.failed': '无法连接 {url}，请确认 Ollama 已启动后重试',

  // Footer full settings link
  'onboarding.footer.more': '需要中转站或更多服务商？',
  'onboarding.footer.openSettings': '完整模型设置',
} as const

export const ONBOARDING_EN: Record<keyof typeof ONBOARDING_ZH, string> = {
  'onboarding.rail.tooltip': 'Connect your first model',
  'onboarding.picker.setup': 'Set up model',
  'onboarding.picker.setupTitle': 'No usable model configured yet — click to set up',

  'onboarding.title': 'Connect your first model',
  'onboarding.subtitle': 'Choose a method to start chatting',
  'onboarding.collapseTitle': 'Minimize to left rail',

  'onboarding.deepseek.title': 'DeepSeek Account',
  'onboarding.deepseek.recommended': 'Recommended',
  'onboarding.deepseek.desc': 'New to API keys? Sign in via browser to start chatting',
  'onboarding.deepseek.harness': "The sign-in page shows deepseek HARNESS (Apsis's open-source base)",
  'onboarding.options.show': 'Have an API key or local model? Show options',
  'onboarding.options.hide': 'Hide other options',
  'onboarding.apiKey.learn': "What's an API key? ↗",
  'onboarding.apiKey.docs': 'https://apsis.dangolab.com/en/docs/getting-started/first-model/',
  'onboarding.starters.intro': "I'm new to Apsis—can you show me around and try something fun together?",
  'onboarding.starters.cook': "Help me decide what to cook tonight—ask what's in my fridge first.",
  'onboarding.starters.chat': "I'm a bit tired today, just chat with me for a while.",
  'onboarding.deepseek.signIn': 'Sign in',
  'onboarding.deepseek.waiting': 'Waiting for browser sign-in…',
  'onboarding.deepseek.copyLink': 'Copy link',
  'onboarding.deepseek.copied': 'Copied',
  'onboarding.deepseek.cancel': 'Cancel',
  'onboarding.deepseek.retry': 'Retry',
  'onboarding.deepseek.failed': 'Sign-in did not complete. Retry or use an API key.',
  'onboarding.deepseek.expired': 'Authorization timed out. Please try again.',

  'onboarding.tab.apiKey': 'API Key',
  'onboarding.tab.ollama': 'Local Ollama',

  'onboarding.provider.deepseek': 'DeepSeek',
  'onboarding.provider.openai': 'OpenAI',
  'onboarding.provider.anthropic': 'Anthropic',
  'onboarding.provider.google': 'Gemini',
  'onboarding.provider.openrouter': 'OpenRouter',
  'onboarding.apiKey.placeholder': 'Paste {provider} API Key',
  'onboarding.apiKey.show': 'Show key',
  'onboarding.apiKey.hide': 'Hide key',
  'onboarding.apiKey.submit': 'Enable',
  'onboarding.apiKey.submitting': 'Connecting…',
  'onboarding.apiKey.empty': 'Please enter a valid API key',
  'onboarding.apiKey.noModels': 'Key saved, but no models became available yet. Check the key or open full settings.',
  'onboarding.apiKey.failed': 'Setup failed: {error}',

  'onboarding.ollama.desc': 'Detect running local Ollama models automatically with no key required',
  'onboarding.ollama.endpointLabel': 'Endpoint',
  'onboarding.ollama.editEndpoint': 'Edit endpoint',
  'onboarding.ollama.detect': 'Detect local models',
  'onboarding.ollama.detecting': 'Detecting…',
  'onboarding.ollama.notFound': 'No models found at {url}. Make sure Ollama is running and has a pulled model.',
  'onboarding.ollama.failed': 'Could not reach {url}. Start Ollama and try again.',

  'onboarding.footer.more': 'Need a custom gateway or other providers?',
  'onboarding.footer.openSettings': 'Full model settings',
}
