export const LOCALE_NS = 'apsis.groupChat' as const

export type GroupChatLocaleKey =
  | 'title'
  | 'subtitle'
  | 'routingModeLabel'
  | 'routingMentionAndJudge'
  | 'routingMentionOnly'
  | 'routingRoundRobin'
  | 'maxRelayHopsLabel'
  | 'maxRelayHopsHint'
  | 'humanDisplayNameLabel'
  | 'interruptOnUserLabel'
  | 'interruptOnUserHint'
  | 'perTurnRecallLabel'
  | 'sharePublicFactsLabel'
  | 'activeGroupsTitle'
  | 'noGroupsNotice'
  | 'stopRelayButton'
  | 'compactGroupButton'
  | 'membersLabel'
  | 'relayIdle'
  | 'relayThinking'
  | 'relayQueued'
  | 'relayInterrupted'
  | 'memoryStatusConnected'
  | 'memoryStatusStandalone'
  | 'lastErrorPrefix'
  | 'fields.defaultRoutingMode'
  | 'fields.defaultRoutingMode.hint'
  | 'fields.defaultMaxRelayHops'
  | 'fields.defaultMaxRelayHops.hint'
  | 'fields.humanDisplayName'
  | 'fields.humanDisplayName.hint'
  | 'fields.interruptActiveStreamOnUserMessage'
  | 'fields.interruptActiveStreamOnUserMessage.hint'
  | 'fields.enablePerTurnMemoryRecall'
  | 'fields.enablePerTurnMemoryRecall.hint'
  | 'fields.sharePublicFactsInGroup'
  | 'fields.sharePublicFactsInGroup.hint'

export const zh: Record<GroupChatLocaleKey, string> = {
  title: '多角色客厅群聊',
  subtitle:
    '管理多角色同席群聊的接话路由、最大接力棒数、人类插话瞬时刹车以及纯函数视角投影与中立会议纪要压缩策略。',
  routingModeLabel: '默认群聊接话策略',
  routingMentionAndJudge: '显式 @点名 + 裁判小模型自然选路（推荐）',
  routingMentionOnly: '仅在被显式 @点名时回应',
  routingRoundRobin: '按成员席位顺序轮转接话',
  maxRelayHopsLabel: '单轮最大 AI 接力棒数（maxRelayHops）',
  maxRelayHopsHint: '限制每次人类发言后 AI 之间连续接话的最大次数（默认 3，范围 1–10），防止无限刷屏。',
  humanDisplayNameLabel: '群聊中人类发言人称呼前缀',
  interruptOnUserLabel: '人类插话时立即中止正在生成的当前 AI 发言',
  interruptOnUserHint:
    '无论开关与否，尚未开始的后续接力队列都会在毫秒级清空；关闭此项仅允许当前正在输出的那一棒自然收尾。',
  perTurnRecallLabel: '群聊按发言人独立执行私域记忆召回（零跨人泄露）',
  sharePublicFactsLabel: '群聊中向各发言人提供公共事实表（shared/facts.md）',
  activeGroupsTitle: '活跃群聊房间',
  noGroupsNotice: '当前暂无活跃群聊房间，可通过 `/group create <id1> <id2>` 或 Phase 4 群聊入口创建。',
  stopRelayButton: '立即刹停接力',
  compactGroupButton: '中立纪要压缩',
  membersLabel: '成员席位',
  relayIdle: '空闲',
  relayThinking: '正在发言',
  relayQueued: '排队接力',
  relayInterrupted: '已被人类插话打断',
  memoryStatusConnected: '长期记忆模块已连接（按发言人物理隔离）',
  memoryStatusStandalone: '独立无记忆模式运行（松耦合降级正常）',
  lastErrorPrefix: '最近群聊提示',
  'fields.defaultRoutingMode': '默认群聊接话策略',
  'fields.defaultRoutingMode.hint': '新建群聊时的默认发言选路模式：@点名+裁判路由、仅@点名或按席位轮转。',
  'fields.defaultMaxRelayHops': '默认单轮最大接力棒数',
  'fields.defaultMaxRelayHops.hint': '每次人类发言后 AI 之间连续接话的最大次数上限（1–10，默认 3），防止无限刷屏。',
  'fields.humanDisplayName': '人类发言人显示前缀',
  'fields.humanDisplayName.hint': '在群聊投影转录与会议纪要中用于标识人类消息的称呼（默认 User）。',
  'fields.interruptActiveStreamOnUserMessage': '人类插话时立即中止当前生成',
  'fields.interruptActiveStreamOnUserMessage.hint': '开启后新的人类插话会立刻中止正在输出的 AI 回复并清空队列；关闭则仅清空后续队列，让当前一棒自然收尾。',
  'fields.enablePerTurnMemoryRecall': '启用按发言人隔离的私域记忆召回',
  'fields.enablePerTurnMemoryRecall.hint': '每个群聊成员在轮到自己发言前独立召回自己的私域记忆，仅拼入当轮请求不落共享日志。',
  'fields.sharePublicFactsInGroup': '群聊共享公共客观事实',
  'fields.sharePublicFactsInGroup.hint': '在群聊按发言人装配记忆上下文时附带 shared/facts.md 中的公共客观事实。',
}

export const en: Record<GroupChatLocaleKey, string> = {
  title: 'Multi-Agent Group Chat',
  subtitle:
    'Configure default group turn routing, max AI relay hops, instant human-interruption braking, and per-speaker isolated memory recall.',
  routingModeLabel: 'Default Group Routing Mode',
  routingMentionAndJudge: 'Explicit @mention + Judge Model Routing (Recommended)',
  routingMentionOnly: 'Explicit @mention Only',
  routingRoundRobin: 'Round-Robin Roster Rotation',
  maxRelayHopsLabel: 'Max AI Relay Hops per Human Turn (maxRelayHops)',
  maxRelayHopsHint: 'Hard cap on consecutive AI replies triggered by one human message (default 3, range 1–10).',
  humanDisplayNameLabel: 'Human Display Prefix in Group Transcripts',
  interruptOnUserLabel: 'Abort in-flight AI stream immediately on human interruption',
  interruptOnUserHint:
    'Queued unstarted relay hops are always cleared immediately; disabling this only lets the current streaming hop finish before stopping.',
  perTurnRecallLabel: 'Enable isolated per-speaker private memory recall (zero cross-agent leak)',
  sharePublicFactsLabel: 'Include shared public facts (shared/facts.md) in group rooms',
  activeGroupsTitle: 'Active Group Rooms',
  noGroupsNotice: 'No active group rooms yet. Create one via `/group create <id1> <id2>` or the group chat UI.',
  stopRelayButton: 'Stop Relay',
  compactGroupButton: 'Neutral Compact',
  membersLabel: 'Members',
  relayIdle: 'Idle',
  relayThinking: 'Speaking',
  relayQueued: 'Queued',
  relayInterrupted: 'Interrupted by user',
  memoryStatusConnected: 'Long-Term Memory connected (per-speaker physically isolated)',
  memoryStatusStandalone: 'Standalone mode without memory plugin (loose coupling active)',
  lastErrorPrefix: 'Last Group Chat Notice',
  'fields.defaultRoutingMode': 'Default Group Routing Mode',
  'fields.defaultRoutingMode.hint': 'Default speaker routing policy for new group rooms: @mention + judge routing, @mention only, or round-robin.',
  'fields.defaultMaxRelayHops': 'Default Max AI Relay Hops',
  'fields.defaultMaxRelayHops.hint': 'Hard cap on consecutive AI replies after one human message (1–10, default 3) to prevent runaway loops.',
  'fields.humanDisplayName': 'Human Speaker Display Name',
  'fields.humanDisplayName.hint': 'Display name prefix used for human messages in group projections and neutral summaries (default: User).',
  'fields.interruptActiveStreamOnUserMessage': 'Abort Active Stream on Human Interruption',
  'fields.interruptActiveStreamOnUserMessage.hint': 'When enabled, a new human message aborts the in-flight AI reply immediately; when disabled, queued hops are cleared while the active reply finishes.',
  'fields.enablePerTurnMemoryRecall': 'Enable Per-Speaker Isolated Memory Recall',
  'fields.enablePerTurnMemoryRecall.hint': 'Each speaker recalls only their own private memory before replying; injected ephemerally per request with zero cross-agent leakage.',
  'fields.sharePublicFactsInGroup': 'Include Shared Public Facts in Group Rooms',
  'fields.sharePublicFactsInGroup.hint': 'Include objective shared facts from shared/facts.md when assembling per-speaker group context.',
}

export const LOCALE_DICTS = { zh, en } as const
