export const LOCALE_NS = 'apsis.memory' as const

export type MemoryLocaleKey =
  | 'title'
  | 'subtitle'
  | 'enableLabel'
  | 'shareFactsLabel'
  | 'awaySummaryLabel'
  | 'storageGroup'
  | 'memoryDirLabel'
  | 'indexDirLabel'
  | 'statsGroup'
  | 'activeItems'
  | 'sharedFacts'
  | 'invalidatedItems'
  | 'handoffSessions'
  | 'conflictsWarning'
  | 'watcherInactiveWarning'
  | 'lastErrorPrefix'
  | 'advancedToggle'
  | 'rolloverHourLabel'
  | 'recallTimeoutLabel'
  | 'slashHint'
  | 'fields.enabled'
  | 'fields.enabled.hint'
  | 'fields.memoryRootDir'
  | 'fields.memoryRootDir.hint'
  | 'fields.defaultAgentId'
  | 'fields.defaultAgentId.hint'
  | 'fields.defaultSessionMemoryMode'
  | 'fields.defaultSessionMemoryMode.hint'
  | 'fields.sharePublicFacts'
  | 'fields.sharePublicFacts.hint'
  | 'fields.journalRolloverHour'
  | 'fields.journalRolloverHour.hint'
  | 'fields.recallTimeoutMs'
  | 'fields.recallTimeoutMs.hint'
  | 'fields.maxRecalledItems'
  | 'fields.maxRecalledItems.hint'
  | 'fields.enableAwaySoloSummary'
  | 'fields.enableAwaySoloSummary.hint'
  | 'fields.selfCognitionModel'
  | 'fields.selfCognitionModel.hint'
  | 'fields.embedding'
  | 'fields.embedding.hint'

export const zh: Record<MemoryLocaleKey, string> = {
  title: '长期记忆系统',
  subtitle: '100% 纯明文 Markdown 事实源与独立线程外置 SQLite 检索索引。',
  enableLabel: '启用跨会话长期记忆召回与交接',
  shareFactsLabel: '共享公共客观环境事实（shared/facts.md）',
  awaySummaryLabel: '展示空闲期独处微摘要',
  storageGroup: '存储与索引路径（物理分离防网盘锁坏）',
  memoryDirLabel: '明文记忆目录',
  indexDirLabel: '外置影子索引目录',
  statsGroup: '索引与交接实时状态（按角色分桶）',
  activeItems: '生效原子条目',
  sharedFacts: '公共客观事实',
  invalidatedItems: '已失效历史条目',
  handoffSessions: '活跃交接会话',
  conflictsWarning: '检测到同步盘冲突副本（已安全隔离）：',
  watcherInactiveWarning: '当前文件系统不支持递归实时监听，外部手改可通过 /memory rebuild 手动同步。',
  lastErrorPrefix: '最近记忆降级告警',
  advancedToggle: '高级检索与日切设置',
  rolloverHourLabel: '手记每日切分时刻（凌晨 0~12 点）',
  recallTimeoutLabel: '单轮召回硬超时熔断（毫秒）',
  slashHint: '提示：可在开聊前用 /memory mode <write|readonly|incognito> 选定本窗模式（发首句后自动锁定），或使用 /memory status、/memory search <关键词>、/memory note <内容>。',
  'fields.enabled': '启用长期记忆',
  'fields.enabled.hint': '总开关：控制跨会话记忆召回、交接摘要与离线整理；关闭期间产生的新对话不会被事后追补。',
  'fields.memoryRootDir': '明文记忆根目录',
  'fields.memoryRootDir.hint': '存放纯 Markdown 记忆文件的根目录（留空使用默认 $DSH_HOME/memory）；修改后需重启生效。',
  'fields.defaultAgentId': '默认记忆角色 ID',
  'fields.defaultAgentId.hint': '未显式绑定角色的单聊会话所使用的默认记忆分桶 ID（默认 default）。',
  'fields.defaultSessionMemoryMode': '新建单聊默认记忆模式',
  'fields.defaultSessionMemoryMode.hint': '全新非群聊会话的默认记忆模式（读写 / 只读 / 无痕），群聊仍默认保持只读。',
  'fields.sharePublicFacts': '共享公共客观事实',
  'fields.sharePublicFacts.hint': '允许各角色共同读取 shared/facts.md 中的公共客观环境与设备事实。',
  'fields.journalRolloverHour': '手记日切时刻（小时）',
  'fields.journalRolloverHour.hint': '凌晨几点之前仍归入前一天手记，适配晚睡作息（0–12，默认 4）。',
  'fields.recallTimeoutMs': '单轮召回超时熔断（毫秒）',
  'fields.recallTimeoutMs.hint': '每轮发信前记忆检索的硬超时上限（100–5000，默认 800），超时自动平滑降级不阻塞对话。',
  'fields.maxRecalledItems': '单轮最多召回条目数',
  'fields.maxRecalledItems.hint': '每轮动态拼入上下文的高相关记忆条目上限（1–8，默认 3）。',
  'fields.enableAwaySoloSummary': '启用空闲独处微摘要',
  'fields.enableAwaySoloSummary.hint': '久别重逢开启新窗时，在开场背景里附带一句离线整理期间沉淀的近况摘要。',
  'fields.selfCognitionModel': '自我认知提炼模型',
  'fields.selfCognitionModel.hint': '用于整理伙伴自我认知摘要的模型配置；默认跟随伙伴自身主模型，也可自定义指定。',
  'fields.embedding': '语义向量检索配置',
  'fields.embedding.hint': '配置本地 ONNX 向量模型或外部 Embedding API，与 FTS5 关键词检索组合提升召回精度。',
}

export const en: Record<MemoryLocaleKey, string> = {
  title: 'Long-Term Memory',
  subtitle: '100% plain Markdown source of truth paired with externalized worker SQLite FTS5 index.',
  enableLabel: 'Enable cross-session memory recall & handoff',
  shareFactsLabel: 'Share public objective facts (shared/facts.md)',
  awaySummaryLabel: 'Include while-away solo micro-summary',
  storageGroup: 'Storage & External Index Paths',
  memoryDirLabel: 'Plaintext Memory Root',
  indexDirLabel: 'External SQLite Cache Root',
  statsGroup: 'Live Index & Handoff Status (Per-Agent)',
  activeItems: 'Active Atomic Items',
  sharedFacts: 'Shared Facts',
  invalidatedItems: 'Invalidated Items',
  handoffSessions: 'Handoff Sessions',
  conflictsWarning: 'Isolated sync-conflict files detected:',
  watcherInactiveWarning: 'Recursive file watching is inactive on this filesystem; use /memory rebuild after manual edits.',
  lastErrorPrefix: 'Recent memory warning',
  advancedToggle: 'Advanced Retrieval & Rollover Settings',
  rolloverHourLabel: 'Journal Daily Rollover Hour (0-12)',
  recallTimeoutLabel: 'Recall Circuit-Breaker Timeout (ms)',
  slashHint: 'Tip: Select session mode before sending the first message via /memory mode <write|readonly|incognito> (locks once started), or use /memory status, /memory search <q>, /memory note <text>.',
  'fields.enabled': 'Enable Long-Term Memory',
  'fields.enabled.hint': 'Master switch for cross-session recall, handoff summaries, and offline consolidation; conversations created while disabled are excluded from later dreaming.',
  'fields.memoryRootDir': 'Plaintext Memory Root Directory',
  'fields.memoryRootDir.hint': 'Root directory storing plain Markdown memory files (leave empty for $DSH_HOME/memory); requires restart to take effect.',
  'fields.defaultAgentId': 'Default Memory Agent ID',
  'fields.defaultAgentId.hint': 'Default memory bucket ID for sessions without an explicit agent binding (default: default).',
  'fields.defaultSessionMemoryMode': 'Default Session Memory Mode',
  'fields.defaultSessionMemoryMode.hint': 'Default memory mode for new non-group sessions (write, readonly, or incognito); group sessions remain readonly by default.',
  'fields.sharePublicFacts': 'Share Public Objective Facts',
  'fields.sharePublicFacts.hint': 'Allow all agents to read objective shared environment facts from shared/facts.md.',
  'fields.journalRolloverHour': 'Journal Daily Rollover Hour',
  'fields.journalRolloverHour.hint': "Hour of morning (0–12, default 4) before which late-night entries still belong to the previous day's journal.",
  'fields.recallTimeoutMs': 'Recall Timeout Circuit Breaker (ms)',
  'fields.recallTimeoutMs.hint': 'Hard timeout in milliseconds for per-turn memory retrieval (100–5000, default 800); degrades gracefully without blocking replies.',
  'fields.maxRecalledItems': 'Max Recalled Items per Turn',
  'fields.maxRecalledItems.hint': 'Maximum number of relevant memory items injected per turn (1–8, default 3).',
  'fields.enableAwaySoloSummary': 'Enable While-Away Solo Summary',
  'fields.enableAwaySoloSummary.hint': 'Include a brief summary of offline consolidated reflections when starting a new session after time away.',
  'fields.selfCognitionModel': 'Self-Cognition Model',
  'fields.selfCognitionModel.hint': "Model used when refreshing the partner's self-cognition summary; follows the partner's primary model by default or can be customized.",
  'fields.embedding': 'Semantic Embedding Configuration',
  'fields.embedding.hint': 'Configure local ONNX embeddings or an external Embedding API to pair with FTS5 keyword search.',
}

export const LOCALE_DICTS = { zh, en } as const
