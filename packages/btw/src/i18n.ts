export const LOCALE_NS = 'apsis.btw' as const

export type BtwLocaleKey =
  | 'title'
  | 'subtitle'
  | 'memoryReadonly'
  | 'memoryIncognito'
  | 'promoteButton'
  | 'deleteButton'
  | 'fields.maxBranchesPerParent'
  | 'fields.maxBranchesPerParent.hint'
  | 'fields.streamThrottleMs'
  | 'fields.streamThrottleMs.hint'

export const zh: Record<BtwLocaleKey, string> = {
  title: '旁路提问 (/btw)',
  subtitle: '基于主对话已完成轮次开启并发旁路分支，保持系统提示与工具链缓存前缀一致且不污染主线与长期记忆。',
  memoryReadonly: '只读记忆（不写入长期记忆）',
  memoryIncognito: '无痕模式（关闭记忆）',
  promoteButton: '转为正式会话',
  deleteButton: '删除旁路',
  'fields.maxBranchesPerParent': '单主会话最大旁路数',
  'fields.maxBranchesPerParent.hint': '限制每条主会话下同时保留的未转正旁路分支数量上限（1–50，默认 12）。',
  'fields.streamThrottleMs': '流式刷新节流间隔（毫秒）',
  'fields.streamThrottleMs.hint': '旁路助手实时流式输出时向前端广播 streamRevision 变更的最小节流间隔（30–1000 ms，默认 120 ms）。',
}

export const en: Record<BtwLocaleKey, string> = {
  title: 'Side Questions (/btw)',
  subtitle:
    'Launch concurrent side-question branches from completed turns with identical prompt/tool prefixes for KV-cache hits without mutating the main session or long-term memory.',
  memoryReadonly: 'Read-only memory (no long-term writes)',
  memoryIncognito: 'Incognito (memory disabled)',
  promoteButton: 'Promote to Formal Session',
  deleteButton: 'Delete Branch',
  'fields.maxBranchesPerParent': 'Max Branches per Parent Session',
  'fields.maxBranchesPerParent.hint':
    'Maximum number of unpromoted /btw side branches kept per parent session (1–50, default: 12).',
  'fields.streamThrottleMs': 'Stream Update Throttle (ms)',
  'fields.streamThrottleMs.hint':
    'Minimum throttle interval for broadcasting streamRevision bumps during live side-branch streaming (30–1000 ms, default: 120 ms).',
}

export const LOCALE_DICTS = { zh, en } as const
