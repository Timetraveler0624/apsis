export const LOCALE_NS = 'apsis.agentProfile' as const

export type AgentProfileLocaleKey =
  | 'title'
  | 'subtitle'
  | 'autoApplyLabel'
  | 'rosterTitle'
  | 'activeTag'
  | 'setActiveButton'
  | 'modeChat'
  | 'modeTask'
  | 'sourceManaged'
  | 'sourceExternal'
  | 'createSectionTitle'
  | 'slugPlaceholder'
  | 'displayNamePlaceholder'
  | 'externalPathPlaceholder'
  | 'createButton'
  | 'modesSectionTitle'
  | 'slashHint'
  | 'lastErrorPrefix'
  | 'fields.defaultAgentId'
  | 'fields.defaultAgentId.hint'
  | 'fields.autoApplyActiveAgentOnNewSession'
  | 'fields.autoApplyActiveAgentOnNewSession.hint'
  | 'fields.allowUncExternalPersona'
  | 'fields.allowUncExternalPersona.hint'

export const zh: Record<AgentProfileLocaleKey, string> = {
  title: '多角色档案与会话模式',
  subtitle: '管理不可变身份角色档案、外部 Markdown 人设关联、对话/任务/创造开窗预设与自定义快照备份。',
  autoApplyLabel: '新开空白对话自动绑定当前活跃角色与专属主模型',
  rosterTitle: '已登记角色档案',
  activeTag: '当前默认',
  setActiveButton: '设为新窗默认',
  modeChat: '默认：对话模式',
  modeTask: '默认：任务模式',
  sourceManaged: '内部托管 (SOUL.md)',
  sourceExternal: '外部关联 (.md)',
  createSectionTitle: '快速新建角色档案',
  slugPlaceholder: '角色 ID（如 researcher / writer）',
  displayNamePlaceholder: '显示名称（如 研究助手）',
  externalPathPlaceholder: '可选：关联外部现成绝对路径 .md（留空则使用内部 SOUL.md）',
  createButton: '创建角色',
  modesSectionTitle: '可用开窗模式预设',
  slashHint:
    '提示：开聊前可用 /agent use <id> 绑定角色、用 /mode <chat|task|creator> 切换预设；纯对话窗聊出任务时输入 /mode task 即可带着摘要一键新开关联任务窗。',
  lastErrorPrefix: '最近角色服务告警',
  'fields.defaultAgentId': '默认角色 ID',
  'fields.defaultAgentId.hint': '首次启动或未指定活跃角色时的默认回退角色 ID（默认 default）。',
  'fields.autoApplyActiveAgentOnNewSession': '新对话自动应用活跃角色',
  'fields.autoApplyActiveAgentOnNewSession.hint': '新建空白对话时自动绑定当前活跃角色、专属主模型与默认会话模式。',
  'fields.allowUncExternalPersona': '允许外部人设使用 UNC 网络路径',
  'fields.allowUncExternalPersona.hint': '默认关闭以防 SMB/UNC 路径风险与阻塞；仅在信任内网共享时开启（Windows 设备路径始终禁止）。',
}

export const en: Record<AgentProfileLocaleKey, string> = {
  title: 'Agent Profiles & Session Modes',
  subtitle:
    'Manage immutable agent identities, linked external Markdown personas, Chat/Task/Creator session presets, and custom bundle backups.',
  autoApplyLabel: 'Auto-bind newly opened blank sessions to active agent & primary model',
  rosterTitle: 'Registered Agent Profiles',
  activeTag: 'Active Default',
  setActiveButton: 'Set Default',
  modeChat: 'Default: Chat Mode',
  modeTask: 'Default: Task Mode',
  sourceManaged: 'Managed (SOUL.md)',
  sourceExternal: 'External (.md)',
  createSectionTitle: 'Quick Create Agent Profile',
  slugPlaceholder: 'Agent ID slug (e.g. researcher)',
  displayNamePlaceholder: 'Display Name',
  externalPathPlaceholder: 'Optional: absolute path to external .md file (leave empty for SOUL.md)',
  createButton: 'Create Profile',
  modesSectionTitle: 'Available Session Mode Presets',
  slashHint:
    'Tip: Before sending the first message, run /agent use <id> or /mode <chat|task|creator>. Inside an active Chat Mode session, run /mode task to spawn a linked Task Mode session pre-seeded with a summary.',
  lastErrorPrefix: 'Last Agent Profile Notice',
  'fields.defaultAgentId': 'Default Agent ID',
  'fields.defaultAgentId.hint': 'Fallback agent profile ID used on first launch or when no active agent is chosen (default: default).',
  'fields.autoApplyActiveAgentOnNewSession': 'Auto-Apply Active Agent on New Session',
  'fields.autoApplyActiveAgentOnNewSession.hint': 'Automatically bind newly created blank sessions to the active agent, its primary model, and default session mode.',
  'fields.allowUncExternalPersona': 'Allow UNC Network Paths for External Personas',
  'fields.allowUncExternalPersona.hint': 'Disabled by default to prevent SMB/UNC leakage and stalls; enable only for trusted LAN shares (Windows device paths remain permanently blocked).',
}

export const LOCALE_DICTS = { zh, en } as const
