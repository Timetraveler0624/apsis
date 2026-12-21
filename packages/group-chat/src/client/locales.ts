export const LOCALE_NS = 'apsis.groupChat' as const

export type GroupChatLocaleKey =
  | 'title'
  | 'subtitle'
  | 'routingModeLabel'
  | 'routingMentionAndJudge'
  | 'routingMentionOnly'
  | 'routingRoundRobin'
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
  | 'fields.humanDisplayName'
  | 'fields.humanDisplayName.hint'
  | 'fields.interruptActiveStreamOnUserMessage'
  | 'fields.interruptActiveStreamOnUserMessage.hint'
  | 'fields.enablePerTurnMemoryRecall'
  | 'fields.enablePerTurnMemoryRecall.hint'
  | 'fields.sharePublicFactsInGroup'
  | 'fields.sharePublicFactsInGroup.hint'

export const zh: Record<GroupChatLocaleKey, string> = {
  title: '客厅群聊',
  subtitle: '设置群聊默认的发言方式、插话中断行为与记忆使用方式。',
  routingModeLabel: '默认发言方式',
  routingMentionAndJudge: '情境发言',
  routingMentionOnly: '指定发言',
  routingRoundRobin: '全员回复',
  humanDisplayNameLabel: '默认称呼',
  interruptOnUserLabel: '发新消息时立即中止当前正在生成的回复',
  interruptOnUserHint: '未开始的排队回复都会立即清空；关闭后仅让当前正在输出的一条自然说完。',
  perTurnRecallLabel: '发言前各自检索自己的记忆',
  sharePublicFactsLabel: '群聊中允许使用共享公共事实',
  activeGroupsTitle: '群聊房间',
  noGroupsNotice: '还没有群聊房间，可以在客厅页面新建，或输入 `/group create <id1> <id2>` 创建。',
  stopRelayButton: '停止接力',
  compactGroupButton: '压缩历史',
  membersLabel: '成员',
  relayIdle: '空闲',
  relayThinking: '正在发言',
  relayQueued: '排队中',
  relayInterrupted: '已中止',
  memoryStatusConnected: '长期记忆已连接，各成员仅访问自己的记忆',
  memoryStatusStandalone: '当前未启用长期记忆，仅使用本房间对话历史',
  lastErrorPrefix: '最近提示',
  'fields.defaultRoutingMode': '默认发言方式',
  'fields.defaultRoutingMode.hint': '新建房间时的默认发言方式：情境发言、全员回复或指定发言。',
  'fields.humanDisplayName': '默认称呼',
  'fields.humanDisplayName.hint': '未选择身份卡时，群聊记录与摘要中显示的名称（默认 User）。',
  'fields.interruptActiveStreamOnUserMessage': '发新消息时立即中止当前回复',
  'fields.interruptActiveStreamOnUserMessage.hint':
    '开启后，发送新消息会立即中止当前正在生成的回复并清空后续排队；关闭则让当前一条说完后再继续。',
  'fields.enablePerTurnMemoryRecall': '发言前各自检索记忆',
  'fields.enablePerTurnMemoryRecall.hint': '轮到某位成员发言前，仅检索其个人记忆供当轮参考，不会写入公共记录。',
  'fields.sharePublicFactsInGroup': '群聊共享公共事实',
  'fields.sharePublicFactsInGroup.hint': '为群聊成员准备上下文时附带已保存的公共事实。',
}

export const en: Record<GroupChatLocaleKey, string> = {
  title: 'Lounge Group Chat',
  subtitle:
    'Configure default reply mode, interruption behavior, and per-member memory access.',
  routingModeLabel: 'Default Reply Mode',
  routingMentionAndJudge: 'Contextual Reply',
  routingMentionOnly: 'Mention Only',
  routingRoundRobin: 'All Members Reply',
  humanDisplayNameLabel: 'Default Display Name',
  interruptOnUserLabel: 'Stop the current reply immediately when you send a new message',
  interruptOnUserHint:
    'Queued replies are always cleared right away; turning this off only lets the current reply finish.',
  perTurnRecallLabel: 'Let each member search their own memory before replying',
  sharePublicFactsLabel: 'Include shared public facts in group rooms',
  activeGroupsTitle: 'Group Rooms',
  noGroupsNotice: 'No group rooms yet. Create one from the Lounge or via `/group create <id1> <id2>`.',
  stopRelayButton: 'Stop Relay',
  compactGroupButton: 'Compact History',
  membersLabel: 'Members',
  relayIdle: 'Idle',
  relayThinking: 'Speaking',
  relayQueued: 'Queued',
  relayInterrupted: 'Stopped',
  memoryStatusConnected: 'Long-term memory connected; each member accesses only their own memory',
  memoryStatusStandalone: 'Memory is unavailable; rooms will use only the current conversation history',
  lastErrorPrefix: 'Latest Notice',
  'fields.defaultRoutingMode': 'Default Reply Mode',
  'fields.defaultRoutingMode.hint':
    'Default reply mode for new rooms: contextual reply, all members reply, or mention only.',
  'fields.humanDisplayName': 'Default Display Name',
  'fields.humanDisplayName.hint':
    'Fallback name shown in group transcripts and summaries when no persona is selected (default: User).',
  'fields.interruptActiveStreamOnUserMessage': 'Stop Active Reply on New Message',
  'fields.interruptActiveStreamOnUserMessage.hint':
    'When enabled, sending a new message immediately stops the active reply and clears queued turns; when disabled, the current reply finishes first.',
  'fields.enablePerTurnMemoryRecall': 'Per-Member Memory Lookup',
  'fields.enablePerTurnMemoryRecall.hint':
    'Before a member replies, look up only their own memory for that turn without saving it to the shared log.',
  'fields.sharePublicFactsInGroup': 'Include Shared Public Facts',
  'fields.sharePublicFactsInGroup.hint':
    'Include saved shared public facts when preparing context for group members.',
}

export const LOCALE_DICTS = { zh, en } as const
