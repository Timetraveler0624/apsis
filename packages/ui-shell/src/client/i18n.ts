export const APSIS_SHELL_LOCALE_NS = 'apsis.shell'

export const APSIS_SHELL_ZH = {
  'brand.title': 'Apsis · 星回',
  'slotError.title': '这里没加载出来',
  'slotError.plugin': '出错的插件：{id}',
  'slotError.reload': '重新加载',
  'slotError.unknownPlugin': '未知插件',
  'shellError.title': 'Apsis 界面出错了',
  'shellError.reload': '重新加载',
  'shellError.switchNative': '切换到原生界面',
  'shellError.switching': '正在切换到原生界面…',
  'shellError.switchFailed': '切换失败，请重试',
  'shortcut.toggleSidebar': '展开／收起左侧栏',
  'resize.rightbar': '调整右栏宽度',

  // Batch 1: Header memory mode
  'chat.memory.label': '记忆',
  'chat.memory.mode.write': '写入',
  'chat.memory.mode.readonly': '只读',
  'chat.memory.mode.incognito': '无痕',
  'chat.memory.badge.write': '记忆 · 写入',
  'chat.memory.badge.readonly': '记忆 · 只读',
  'chat.memory.badge.incognito': '无痕',
  'chat.memory.desc.write': '读取已有记忆并整理本轮要点',
  'chat.memory.desc.readonly': '仅读取已有记忆作为上下文',
  'chat.memory.desc.incognito': '此会话不读取也不写入长期记忆',
  'chat.memory.loading': '记忆状态加载中…',
  'chat.memory.lockedAfterFirstTurn': '首轮后已锁定',
  'chat.memory.lockedHint': '首轮发送后记忆模式已锁定，如需切换请新建会话',
  'chat.memory.reason.forkReadonly': '分支会话自动只读保护，不回写主线记忆',
  'chat.memory.reason.pendingDelete': '当前会话处于待删除状态，记忆状态已锁定',
  'chat.memory.reason.group': '多人协作会话使用群聊记忆规则',
  'chat.memory.menuLabel': '选择会话记忆模式',
  'chat.memory.switchError': '切换记忆模式失败，请稍后重试',
  'chat.memory.switchLockedError': '会话已开始，记忆模式已锁定',

  // Batch 1: Header agent, mode, handoff, web readiness & background activity
  'chat.agent.fallbackName': '默认助手',
  'chat.agent.lockedTooltip': '角色与模式已在首轮后锁定',
  'chat.mode.chat': '对话',
  'chat.mode.task': '任务',
  'chat.mode.creator': '创造',
  'chat.mode.custom': '自定义',
  'chat.mode.legacy': '兼容',
  'chat.handoff.fromSession': '承接自对话会话',
  'chat.handoff.action': '转为任务会话',
  'chat.web.status.ready': '联网就绪',
  'chat.web.status.degraded': '联网部分可用',
  'chat.web.status.unconfigured': '联网未配置',
  'chat.web.status.disabled': '联网已关闭',
  'chat.web.tooltip.route': '当前路由：{provider}',
  'chat.web.tooltip.readyCount': '{count} 个可用联网源',
  'chat.web.tooltip.fetchDegraded': '网页抓取通道异常',
  'chat.web.tooltip.openSettings': '前往设置配置联网源',
  'chat.background.organizing': '后台整理中',
  'chat.background.dreaming': '记忆整理中',
  'chat.background.yielding': '后台任务礼让中',
  'chat.background.idle': '空闲',
  'chat.background.runningCount': '运行中 {count}',
  'chat.background.queuedCount': '排队中 {count}',
  'chat.background.tooltip': '后台任务：运行 {running} · 排队 {queued}',

  // Batch 1: Two-stage process folding & step rows
  'chat.process.summary.stepsWithDuration': '已完成 {steps} 步 · 用时 {duration}',
  'chat.process.summary.singleStepWithDuration': '已完成 1 步 · 用时 {duration}',
  'chat.process.summary.stepsOnly': '已执行 {steps} 步',
  'chat.process.summary.singleStepOnly': '已执行 1 步',
  'chat.process.summary.thoughtWithDuration': '已思考 {duration}',
  'chat.process.summary.thoughtOnly': '已完成思考',
  'chat.process.summary.stopped': '已中止',
  'chat.process.summary.failed': '执行失败',
  'chat.process.step.thinkingRunning': '思考中…',
  'chat.process.step.thinkingDone': '思考',
  'chat.process.step.tool': '调用工具',
  'chat.process.step.search': '联网检索',
  'chat.process.step.fetch': '读取网页',
  'chat.process.step.readFile': '读取文件',
  'chat.process.step.runCommand': '运行命令',
  'chat.process.toggle.expand': '展开执行过程',
  'chat.process.toggle.collapse': '收起执行过程',
  'chat.process.stepToggle.expand': '展开步骤详情',
  'chat.process.stepToggle.collapse': '收起步骤详情',
  'chat.process.status.running': '进行中',
  'chat.process.status.done': '完成',
  'chat.process.status.error': '失败',
  'chat.process.duration': '用时 {duration}',

  // Batch 1: Memory recall provenance node (`apsis:memory-recall`)
  'chat.recall.header': '召回了 {count} 条记忆',
  'chat.recall.headerSingle': '召回了 1 条记忆',
  'chat.recall.timeout': '记忆检索超时',
  'chat.recall.source.session': '历史会话',
  'chat.recall.source.import': '导入记录',
  'chat.recall.source.manual': '手动记下',
  'chat.recall.source.solo': '独立整理',
  'chat.recall.category.shared_facts': '公共事实',
  'chat.recall.category.facts_and_prefs': '事实与偏好',
  'chat.recall.category.experiences': '经历',
  'chat.recall.category.observations': '观察',
  'chat.recall.category.passersby': '关联人',
  'chat.recall.sinceDate': '记录于 {date}',
  'chat.recall.retained': '保留 {count} 条',
  'chat.recall.omitted': '省略 {count} 条',
  'chat.recall.truncated': '已按上下文预算截断',
  'chat.recall.toggle.expand': '展开召回详情',
  'chat.recall.toggle.collapse': '收起召回详情',

  // Batch 1: Composer, attachments, reasoning, context meter, empty/loading/error states
  'chat.composer.placeholder': '输入消息…',
  'chat.composer.attach.trigger': '添加附件',
  'chat.composer.attach.uploadFile': '上传文件',
  'chat.composer.attach.uploadImage': '上传图片',
  'chat.composer.attach.insertCode': '插入代码片段',
  'chat.composer.attach.command': '斜杠命令',
  'chat.composer.send': '发送消息',
  'chat.composer.stop': '停止生成',
  'chat.composer.retryFailed': '重试失败轮次',
  'chat.composer.reasoningPrefix': '推理',
  'chat.composer.reasoningMenuLabel': '选择推理强度',
  'chat.composer.scrollToBottom': '回到最新消息',
  'chat.context.label': '上下文占用',
  'chat.context.percent': '上下文 {percent}%',
  'chat.context.system': '系统提示',
  'chat.context.tools': '工具定义',
  'chat.context.messages': '对话消息',
  'chat.context.window': '窗口上限',
  'chat.empty.title': '新对话',
  'chat.empty.hint': '输入内容开始一段新对话，或通过左下角添加文件与图片作为上下文',
  'chat.loading.session': '正在加载会话…',
  'chat.loading.older': '正在加载更早消息…',
  'chat.error.disconnected': '连接中断',
  'chat.error.sendFailed': '发送失败',
  'chat.error.retry': '重试',
  'chat.error.dismiss': '关闭',

  // Batch 1: Message actions
  'chat.message.copy': '复制',
  'chat.message.copied': '已复制',
  'chat.message.fork': '从此处分叉',
  'chat.message.forkShort': '分叉',
  'chat.message.retryFailed': '失败重试',
} as const

export type ApsisShellLocaleKey = keyof typeof APSIS_SHELL_ZH

export const APSIS_SHELL_EN: Readonly<Record<ApsisShellLocaleKey, string>> = {
  'brand.title': 'Apsis',
  'slotError.title': 'This area failed to load',
  'slotError.plugin': 'Plugin: {id}',
  'slotError.reload': 'Reload',
  'slotError.unknownPlugin': 'unknown',
  'shellError.title': 'Apsis UI ran into an error',
  'shellError.reload': 'Reload',
  'shellError.switchNative': 'Switch to native UI',
  'shellError.switching': 'Switching to native UI…',
  'shellError.switchFailed': 'Failed to switch, please retry',
  'shortcut.toggleSidebar': 'Toggle left sidebar',
  'resize.rightbar': 'Resize right panel',

  // Batch 1: Header memory mode
  'chat.memory.label': 'Memory',
  'chat.memory.mode.write': 'Write',
  'chat.memory.mode.readonly': 'Read-only',
  'chat.memory.mode.incognito': 'Incognito',
  'chat.memory.badge.write': 'Memory · Write',
  'chat.memory.badge.readonly': 'Memory · Read-only',
  'chat.memory.badge.incognito': 'Incognito',
  'chat.memory.desc.write': 'Read memory and extract key points from this session',
  'chat.memory.desc.readonly': 'Read existing memory as context only',
  'chat.memory.desc.incognito': 'Does not read or write long-term memory',
  'chat.memory.loading': 'Loading memory mode…',
  'chat.memory.lockedAfterFirstTurn': 'Locked after first turn',
  'chat.memory.lockedHint': 'Memory mode is locked after the first turn; start a new session to change it',
  'chat.memory.reason.forkReadonly': 'Forked session is read-only to protect main-line memory',
  'chat.memory.reason.pendingDelete': 'Session is pending deletion; memory mode is locked',
  'chat.memory.reason.group': 'Group session uses shared-room memory rules',
  'chat.memory.menuLabel': 'Select session memory mode',
  'chat.memory.switchError': 'Failed to switch memory mode, please retry',
  'chat.memory.switchLockedError': 'Session has already started; memory mode is locked',

  // Batch 1: Header agent, mode, handoff, web readiness & background activity
  'chat.agent.fallbackName': 'Default Assistant',
  'chat.agent.lockedTooltip': 'Agent and mode are locked after the first turn',
  'chat.mode.chat': 'Chat',
  'chat.mode.task': 'Task',
  'chat.mode.creator': 'Creator',
  'chat.mode.custom': 'Custom',
  'chat.mode.legacy': 'Legacy',
  'chat.handoff.fromSession': 'Handed off from chat session',
  'chat.handoff.action': 'Hand off to task',
  'chat.web.status.ready': 'Web ready',
  'chat.web.status.degraded': 'Web degraded',
  'chat.web.status.unconfigured': 'Web unconfigured',
  'chat.web.status.disabled': 'Web disabled',
  'chat.web.tooltip.route': 'Active route: {provider}',
  'chat.web.tooltip.readyCount': '{count} web provider(s) ready',
  'chat.web.tooltip.fetchDegraded': 'Web fetch channel degraded',
  'chat.web.tooltip.openSettings': 'Configure web providers in Settings',
  'chat.background.organizing': 'Organizing in background',
  'chat.background.dreaming': 'Consolidating memory',
  'chat.background.yielding': 'Background tasks yielding',
  'chat.background.idle': 'Idle',
  'chat.background.runningCount': '{count} running',
  'chat.background.queuedCount': '{count} queued',
  'chat.background.tooltip': 'Background tasks: {running} running · {queued} queued',

  // Batch 1: Two-stage process folding & step rows
  'chat.process.summary.stepsWithDuration': 'Completed {steps} steps · {duration}',
  'chat.process.summary.singleStepWithDuration': 'Completed 1 step · {duration}',
  'chat.process.summary.stepsOnly': 'Executed {steps} steps',
  'chat.process.summary.singleStepOnly': 'Executed 1 step',
  'chat.process.summary.thoughtWithDuration': 'Thought for {duration}',
  'chat.process.summary.thoughtOnly': 'Finished thinking',
  'chat.process.summary.stopped': 'Stopped',
  'chat.process.summary.failed': 'Execution failed',
  'chat.process.step.thinkingRunning': 'Thinking…',
  'chat.process.step.thinkingDone': 'Thinking',
  'chat.process.step.tool': 'Tool call',
  'chat.process.step.search': 'Web search',
  'chat.process.step.fetch': 'Web fetch',
  'chat.process.step.readFile': 'Read file',
  'chat.process.step.runCommand': 'Run command',
  'chat.process.toggle.expand': 'Expand process steps',
  'chat.process.toggle.collapse': 'Collapse process steps',
  'chat.process.stepToggle.expand': 'Expand step details',
  'chat.process.stepToggle.collapse': 'Collapse step details',
  'chat.process.status.running': 'Running',
  'chat.process.status.done': 'Done',
  'chat.process.status.error': 'Failed',
  'chat.process.duration': '{duration}',

  // Batch 1: Memory recall provenance node (`apsis:memory-recall`)
  'chat.recall.header': 'Recalled {count} memories',
  'chat.recall.headerSingle': 'Recalled 1 memory',
  'chat.recall.timeout': 'Memory recall timed out',
  'chat.recall.source.session': 'Session',
  'chat.recall.source.import': 'Imported',
  'chat.recall.source.manual': 'Manual',
  'chat.recall.source.solo': 'Solo',
  'chat.recall.category.shared_facts': 'Shared facts',
  'chat.recall.category.facts_and_prefs': 'Facts & prefs',
  'chat.recall.category.experiences': 'Experiences',
  'chat.recall.category.observations': 'Observations',
  'chat.recall.category.passersby': 'Contacts',
  'chat.recall.sinceDate': 'Recorded {date}',
  'chat.recall.retained': '{count} retained',
  'chat.recall.omitted': '{count} omitted',
  'chat.recall.truncated': 'Truncated to fit context budget',
  'chat.recall.toggle.expand': 'Expand recall details',
  'chat.recall.toggle.collapse': 'Collapse recall details',

  // Batch 1: Composer, attachments, reasoning, context meter, empty/loading/error states
  'chat.composer.placeholder': 'Type a message…',
  'chat.composer.attach.trigger': 'Attach',
  'chat.composer.attach.uploadFile': 'Upload file',
  'chat.composer.attach.uploadImage': 'Upload image',
  'chat.composer.attach.insertCode': 'Insert code snippet',
  'chat.composer.attach.command': 'Slash command',
  'chat.composer.send': 'Send message',
  'chat.composer.stop': 'Stop generating',
  'chat.composer.retryFailed': 'Retry failed turn',
  'chat.composer.reasoningPrefix': 'Reasoning',
  'chat.composer.reasoningMenuLabel': 'Select reasoning effort',
  'chat.composer.scrollToBottom': 'Scroll to latest',
  'chat.context.label': 'Context usage',
  'chat.context.percent': 'Context {percent}%',
  'chat.context.system': 'System prompt',
  'chat.context.tools': 'Tool definitions',
  'chat.context.messages': 'Conversation messages',
  'chat.context.window': 'Context window',
  'chat.empty.title': 'New conversation',
  'chat.empty.hint': 'Enter a message to start a new conversation, or attach files and images below',
  'chat.loading.session': 'Loading session…',
  'chat.loading.older': 'Loading earlier messages…',
  'chat.error.disconnected': 'Connection interrupted',
  'chat.error.sendFailed': 'Failed to send',
  'chat.error.retry': 'Retry',
  'chat.error.dismiss': 'Dismiss',

  // Batch 1: Message actions
  'chat.message.copy': 'Copy',
  'chat.message.copied': 'Copied',
  'chat.message.fork': 'Fork from here',
  'chat.message.forkShort': 'Fork',
  'chat.message.retryFailed': 'Retry failed turn',
}

export const APSIS_SHELL_LOCALES = {
  zh: APSIS_SHELL_ZH,
  en: APSIS_SHELL_EN,
} as const

export type ShellTranslate = (
  key: ApsisShellLocaleKey,
  params?: Readonly<Record<string, unknown>>,
) => string

export function interpolateTemplate(
  template: string,
  params?: Readonly<Record<string, unknown>>,
): string {
  if (!params) return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(params, name)) return match
    const value = params[name]
    return value === undefined || value === null ? '' : String(value)
  })
}

export function detectDocumentLocale(doc?: Document): 'zh' | 'en' {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined)
  const docLang = targetDoc?.documentElement?.lang?.trim().toLowerCase()
  if (docLang) {
    return docLang.startsWith('zh') ? 'zh' : 'en'
  }
  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  }
  return 'zh'
}

export function createShellTranslator(lang: 'zh' | 'en' = detectDocumentLocale()): ShellTranslate {
  const dict = lang === 'en' ? APSIS_SHELL_EN : APSIS_SHELL_ZH
  return (key, params) => interpolateTemplate(dict[key], params)
}
