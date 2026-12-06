export const LOCALE_NS = 'apsis.triggers' as const

export type TriggersLocaleKey =
  | 'title'
  | 'subtitle'
  | 'globalPausedLabel'
  | 'maxConcurrencyLabel'
  | 'activeRulesTitle'
  | 'noRulesNotice'
  | 'fields.globalPaused'
  | 'fields.globalPaused.hint'
  | 'fields.maxConcurrency'
  | 'fields.maxConcurrency.hint'
  | 'fields.defaultProbeTimeoutMs'
  | 'fields.defaultProbeTimeoutMs.hint'
  | 'fields.defaultFileDebounceMs'
  | 'fields.defaultFileDebounceMs.hint'

export const zh: Record<TriggersLocaleKey, string> = {
  title: '定时与触发引擎',
  subtitle:
    '管理跨伙伴定时任务、自然浮动心跳、0 Token 脚本探针、本地文件监听、本机 Webhook 与可插拔多端触达策略。',
  globalPausedLabel: '全局暂停后台触发',
  maxConcurrencyLabel: '全局最大并发任务数',
  activeRulesTitle: '已配置触发规则',
  noRulesNotice: '当前暂无触发规则，可在设置页「定时与触发」中从模板创建，或在对话中直接让助手帮你配置。',
  'fields.globalPaused': '全局暂停后台触发',
  'fields.globalPaused.hint': '一键暂停所有定时、心跳、探针、文件监听与 Webhook 触发规则（保留现有规则配置）。',
  'fields.maxConcurrency': '全局并发上限',
  'fields.maxConcurrency.hint': '同时执行的后台触发任务最大数量（默认 3，范围 1–16，防止并发过载）。',
  'fields.defaultProbeTimeoutMs': '脚本探针默认超时（毫秒）',
  'fields.defaultProbeTimeoutMs.hint': '自定义 Node / Python 探针脚本未显式指定超时时的最大运行时长（默认 15000 ms）。',
  'fields.defaultFileDebounceMs': '文件监听默认防抖间隔（毫秒）',
  'fields.defaultFileDebounceMs.hint': '本地目录文件变更合并防抖窗口（默认 1500 ms），避免高频写入反复唤醒。',
}

export const en: Record<TriggersLocaleKey, string> = {
  title: 'Schedules & Triggers Engine',
  subtitle:
    'Manage multi-partner schedules, natural jitter heartbeats, 0-token script probes, local file watchers, loopback webhooks, and pluggable delivery channels.',
  globalPausedLabel: 'Pause All Background Triggers',
  maxConcurrencyLabel: 'Global Concurrency Cap',
  activeRulesTitle: 'Configured Trigger Rules',
  noRulesNotice:
    'No trigger rules configured yet. Create one from templates in Settings -> Schedules & Triggers, or ask your assistant in chat.',
  'fields.globalPaused': 'Pause All Background Triggers',
  'fields.globalPaused.hint':
    'Master switch to pause all schedule, heartbeat, probe, file-watch, and webhook rules without deleting them.',
  'fields.maxConcurrency': 'Global Concurrency Cap',
  'fields.maxConcurrency.hint':
    'Maximum number of background trigger runs executing simultaneously (default 3, range 1–16).',
  'fields.defaultProbeTimeoutMs': 'Default Script Probe Timeout (ms)',
  'fields.defaultProbeTimeoutMs.hint':
    'Maximum runtime for Node/Python probe scripts when a rule does not specify its own timeout (default 15000 ms).',
  'fields.defaultFileDebounceMs': 'Default File-Watch Debounce (ms)',
  'fields.defaultFileDebounceMs.hint':
    'Debounce window for coalescing local directory file events before waking a trigger rule (default 1500 ms).',
}

export const LOCALE_DICTS = { zh, en } as const
