export const LOCALE_NS = 'apsis.coreInfra' as const

export type CoreInfraLocaleKey =
  | 'title'
  | 'subtitle'
  | 'groupModels'
  | 'auxiliaryLabel'
  | 'auxiliaryHint'
  | 'organizerLabel'
  | 'organizerHint'
  | 'judgeLabel'
  | 'judgeHint'
  | 'followDefaultOption'
  | 'fallbackEffectiveNotice'
  | 'advancedGroup'
  | 'yieldCooldownLabel'
  | 'maxConcurrentLabel'
  | 'schedulerGroup'
  | 'statusIdle'
  | 'statusYielding'
  | 'statusCooldown'
  | 'runningTasks'
  | 'queuedTasks'
  | 'ledgerGroup'
  | 'totalCalls'
  | 'totalInputTokens'
  | 'cacheHitTokens'
  | 'totalOutputTokens'
  | 'estimatedCost'
  | 'estimatedCostNote'
  | 'lastErrorPrefix'
  | 'uiMode.switchToApsis'
  | 'uiMode.switchToNative'
  | 'uiMode.switchToApsisDesc'
  | 'uiMode.switchToNativeDesc'
  | 'uiMode.toggleShortcutLabel'
  | 'uiMode.sectionTitle'
  | 'uiMode.currentModeLabel'
  | 'uiMode.modeApsis'
  | 'uiMode.modeNative'
  | 'uiMode.returnToApsis'
  | 'uiMode.bannerSwitchToApsis'
  | 'uiMode.bannerSwitchToNative'
  | 'uiMode.switching'
  | 'uiMode.switchFailedPrefix'
  | 'fields.auxiliaryModel'
  | 'fields.auxiliaryModel.hint'
  | 'fields.organizerModel'
  | 'fields.organizerModel.hint'
  | 'fields.judgeModel'
  | 'fields.judgeModel.hint'
  | 'fields.yieldCooldownMs'
  | 'fields.yieldCooldownMs.hint'
  | 'fields.maxConcurrentTasks'
  | 'fields.maxConcurrentTasks.hint'
  | 'fields.dailyBackgroundTokenBudget'
  | 'fields.dailyBackgroundTokenBudget.hint'
  | 'fields.dailyForegroundTokenBudget'
  | 'fields.dailyForegroundTokenBudget.hint'
  | 'fields.autoCompactionThresholdRatio'
  | 'fields.autoCompactionThresholdRatio.hint'
  | 'compactionGroup'
  | 'compactionThresholdLabel'
  | 'compactionThresholdHint'
  | 'compactionResetDefault'

export const zh: Record<CoreInfraLocaleKey, string> = {
  title: '后台任务与辅助模型',
  subtitle: '管理忙时让路后台调度、辅助小任务模型槽位与后台 Token 用量账本。',
  groupModels: '辅助模型槽位',
  auxiliaryLabel: '辅助模型（整理 / 裁决 / 自动起标题）',
  auxiliaryHint: '用于后台记忆整理、客厅路由裁决与会话自动起标题；留空则自动跟随默认模型。',
  organizerLabel: '后台整理模型（离线巩固 / 结构化提取）',
  organizerHint: '用于空闲期记忆沉淀与结构化整理，建议绑定高性价比模型；留空则自动跟随默认主模型。',
  judgeLabel: '轻量判断模型（快速路由 / 微摘要）',
  judgeHint: '用于极低延迟选路与交接微摘要；留空则自动跟随默认主模型。',
  followDefaultOption: '自动（跟随全局默认主模型）',
  fallbackEffectiveNotice: '当前跟随主模型运行：',
  advancedGroup: '调度器高级选项',
  yieldCooldownLabel: '前台空闲后恢复等待（毫秒）',
  maxConcurrentLabel: '空闲期最大并发后台任务数',
  schedulerGroup: '后台队列实时状态',
  statusIdle: '空闲待命（可运行后台任务）',
  statusYielding: '前台对话进行中（后台已自动让路）',
  statusCooldown: '前台刚结束（冷却缓冲中）',
  runningTasks: '运行中任务',
  queuedTasks: '排队等待任务',
  ledgerGroup: '后台任务累计用量账本',
  totalCalls: '累计调用次数',
  totalInputTokens: '总输入 Tokens（含缓存）',
  cacheHitTokens: '缓存读取命中 Tokens',
  totalOutputTokens: '总输出 Tokens',
  estimatedCost: '预估累计开销 (USD · 估算)',
  estimatedCostNote: '注：费用按内置参考单价估算，仅供参考。',
  lastErrorPrefix: '最近后台降级告警',
  'uiMode.switchToApsis': '切换到 Apsis 界面',
  'uiMode.switchToNative': '切换到原生界面',
  'uiMode.switchToApsisDesc': '热切换到 Apsis 界面布局，免重启并自动记住选择。',
  'uiMode.switchToNativeDesc': '热切换回原生界面布局，免重启并自动记住选择。',
  'uiMode.toggleShortcutLabel': '切换 Apsis / 原生界面',
  'uiMode.sectionTitle': '界面布局模式',
  'uiMode.currentModeLabel': '当前界面',
  'uiMode.modeApsis': 'Apsis 界面',
  'uiMode.modeNative': '原生 DSH 界面',
  'uiMode.returnToApsis': '返回 Apsis 界面',
  'uiMode.bannerSwitchToApsis': '切换到 Apsis 界面',
  'uiMode.bannerSwitchToNative': '切换到原生界面',
  'uiMode.switching': '正在切换…',
  'uiMode.switchFailedPrefix': '切换界面失败',
  'fields.auxiliaryModel': '辅助模型',
  'fields.auxiliaryModel.hint': '用于后台记忆整理、客厅路由裁决与会话自动起标题；留空则自动跟随默认模型。',
  'fields.organizerModel': '后台整理模型',
  'fields.organizerModel.hint': '用于空闲期记忆巩固与结构化提取；留空则自动跟随默认主模型。',
  'fields.judgeModel': '轻量判断模型',
  'fields.judgeModel.hint': '用于群聊低延迟接话选路与交接微摘要；留空则自动跟随默认主模型。',
  'fields.yieldCooldownMs': '前台空闲冷却时间（毫秒）',
  'fields.yieldCooldownMs.hint': '前台对话结束后等待多少毫秒再恢复后台任务（0–60000，默认 1500）。',
  'fields.maxConcurrentTasks': '最大后台并发任务数',
  'fields.maxConcurrentTasks.hint': '空闲期允许同时运行的后台任务上限（1–8，默认 1）。',
  'fields.dailyBackgroundTokenBudget': '每日后台 Token 预算上限',
  'fields.dailyBackgroundTokenBudget.hint': '限制离线记忆整理等后台任务的每日 Token 消耗（默认 500000；设为 0 表示不设限）。',
  'fields.dailyForegroundTokenBudget': '每日前台辅助 Token 预算上限',
  'fields.dailyForegroundTokenBudget.hint': '限制联网检索、群聊路由与交接摘要等前台辅助调用的每日消耗（默认 0 不设限），与后台预算彼此独立。',
  'fields.autoCompactionThresholdRatio': '自动压缩触发阈值',
  'fields.autoCompactionThresholdRatio.hint': '上下文占用达到窗口容量的该比例时触发自动压缩（15%–85%，默认 30%）；滑块实时生效并自动适配不同窗口大小的模型。',
  compactionGroup: '上下文自动压缩',
  compactionThresholdLabel: '自动压缩触发阈值',
  compactionThresholdHint: '当对话上下文达到当前模型窗口容量的该比例时自动触发压缩（15%–85%，默认 30%，修改后对活跃会话实时生效）。',
  compactionResetDefault: '恢复默认 (30%)',
}

export const en: Record<CoreInfraLocaleKey, string> = {
  title: 'Background Tasks & Auxiliary Models',
  subtitle: 'Configure foreground-yielding scheduler, auxiliary model slots, and background token usage ledger.',
  groupModels: 'Auxiliary Model Slots',
  auxiliaryLabel: 'Auxiliary Model (Consolidation, Routing & Auto-Title)',
  auxiliaryHint: 'Used for background memory consolidation, Lounge routing, and automatic session titles. Leave auto to follow the default model.',
  organizerLabel: 'Background Organizer Model (Consolidation & Extraction)',
  organizerHint: 'Used for offline memory consolidation and structured extraction. Leave auto to follow default model.',
  judgeLabel: 'Lightweight Judge Model (Fast Routing & Micro-Summary)',
  judgeHint: 'Used for low-latency routing and handoff micro-summaries. Leave auto to follow default model.',
  followDefaultOption: 'Auto (Follow Default Agent Model)',
  fallbackEffectiveNotice: 'Currently following primary model: ',
  advancedGroup: 'Advanced Scheduler Options',
  yieldCooldownLabel: 'Foreground Idle Cooldown (ms)',
  maxConcurrentLabel: 'Max Concurrent Background Tasks',
  schedulerGroup: 'Live Background Queue Status',
  statusIdle: 'Idle (Ready for background work)',
  statusYielding: 'Foreground Busy (Yielding)',
  statusCooldown: 'Foreground Cooldown Active',
  runningTasks: 'Running Tasks',
  queuedTasks: 'Queued Tasks',
  ledgerGroup: 'Cumulative Background Usage Ledger',
  totalCalls: 'Total Calls',
  totalInputTokens: 'Total Input Tokens (incl. cache)',
  cacheHitTokens: 'Cache Read Tokens',
  totalOutputTokens: 'Total Output Tokens',
  estimatedCost: 'Estimated Cost (USD · Approx.)',
  estimatedCostNote: 'Note: Cost is estimated from reference pricing tables and is indicative only.',
  lastErrorPrefix: 'Recent background warning',
  'uiMode.switchToApsis': 'Switch to Apsis UI',
  'uiMode.switchToNative': 'Switch to native UI',
  'uiMode.switchToApsisDesc': 'Hot-switch to the Apsis UI shell without restarting and persist across launches.',
  'uiMode.switchToNativeDesc': 'Hot-switch back to the native UI layout without restarting and persist across launches.',
  'uiMode.toggleShortcutLabel': 'Toggle Apsis / Native UI',
  'uiMode.sectionTitle': 'Interface Mode',
  'uiMode.currentModeLabel': 'Current interface',
  'uiMode.modeApsis': 'Apsis UI',
  'uiMode.modeNative': 'Native DSH UI',
  'uiMode.returnToApsis': 'Return to Apsis UI',
  'uiMode.bannerSwitchToApsis': 'Switch to Apsis UI',
  'uiMode.bannerSwitchToNative': 'Switch to Native UI',
  'uiMode.switching': 'Switching…',
  'uiMode.switchFailedPrefix': 'Failed to switch UI mode',
  'fields.auxiliaryModel': 'Auxiliary Model',
  'fields.auxiliaryModel.hint': 'Used for background memory consolidation, Lounge routing, and automatic session titles. Leave empty to follow the default model.',
  'fields.organizerModel': 'Background Organizer Model',
  'fields.organizerModel.hint': 'Used for idle-time memory consolidation and structured extraction. Leave empty to follow the default primary model.',
  'fields.judgeModel': 'Lightweight Judge Model',
  'fields.judgeModel.hint': 'Used for low-latency group routing and handoff micro-summaries. Leave empty to follow the default primary model.',
  'fields.yieldCooldownMs': 'Foreground Idle Cooldown (ms)',
  'fields.yieldCooldownMs.hint': 'Delay in milliseconds after foreground activity ends before resuming background tasks (0–60000, default 1500).',
  'fields.maxConcurrentTasks': 'Max Concurrent Background Tasks',
  'fields.maxConcurrentTasks.hint': 'Maximum number of background tasks allowed to run concurrently while idle (1–8, default 1).',
  'fields.dailyBackgroundTokenBudget': 'Daily Background Token Budget',
  'fields.dailyBackgroundTokenBudget.hint': 'Daily token cap for offline background tasks such as Dreaming (default 500000; set 0 for unlimited).',
  'fields.dailyForegroundTokenBudget': 'Daily Foreground Auxiliary Token Budget',
  'fields.dailyForegroundTokenBudget.hint': 'Optional daily token cap for foreground auxiliary calls (web grounding, group routing/compaction, handoff; default 0 for unlimited), isolated from background budget.',
  'fields.autoCompactionThresholdRatio': 'Auto-Compaction Threshold',
  'fields.autoCompactionThresholdRatio.hint': 'Trigger automatic context compaction when prompt usage reaches this share of the context window (15%–85%, default 30%); applies live and adapts safely to smaller windows.',
  compactionGroup: 'Automatic Context Compaction',
  compactionThresholdLabel: 'Auto-Compaction Trigger Threshold',
  compactionThresholdHint: 'Automatically compacts earlier turns once context usage reaches this fraction of the active model window (15%–85%, default 30%; applies immediately to active sessions).',
  compactionResetDefault: 'Reset Default (30%)',
}

export const LOCALE_DICTS = { zh, en } as const
