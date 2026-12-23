import type { ApsisShellLocaleKey, ShellTranslate } from '../i18n.js'

export const MCP_SETTINGS_ZH = {
  'settings.nav.mcp': 'MCP',

  'settings.mcp.title': 'MCP 服务器',
  'settings.mcp.subtitle': '接入本地命令或远程 HTTP 工具服务，连接后即可在对话中调用',
  'settings.mcp.addServer': '添加服务器',
  'settings.mcp.addMethodAria': '选择添加方式',
  'settings.mcp.addInSession': '在会话中创建',
  'settings.mcp.addManual': '手动创建',
  'settings.mcp.createInSessionPrompt': '请根据需求配置一个 MCP 服务器。',
  'settings.mcp.searchPlaceholder': '搜索服务器名称、命令或主机…',
  'settings.mcp.searchEmpty': '没有匹配的 MCP 服务器',
  'settings.mcp.emptyTitle': '还没有配置 MCP 服务器',
  'settings.mcp.emptyAddInSession': '在会话中创建',
  'settings.mcp.emptyAddStdio': '添加本地命令 (stdio)',
  'settings.mcp.emptyAddHttp': '添加远程服务 (HTTP)',
  'settings.mcp.unavailable': 'MCP 管理服务未启用或当前不可用',
  'settings.mcp.streamDisconnected': '实时状态流已断开，正在尝试重连…',
  'settings.mcp.streamEnded': '实时状态流已结束，点击重连以恢复状态同步。',
  'settings.mcp.streamReconnect': '重新连接',

  'settings.mcp.transport.stdio': 'stdio',
  'settings.mcp.transport.http': 'HTTP',

  'settings.mcp.source.plugin': '插件托管',
  'settings.mcp.source.base': '默认配置',
  'settings.mcp.source.override': '已覆盖默认',
  'settings.mcp.source.orphaned': '待清理',

  'settings.mcp.status.connected': '已连接 · {count} 个工具',
  'settings.mcp.status.connectedOne': '已连接 · 1 个工具',
  'settings.mcp.status.connectedNoTools': '已连接',
  'settings.mcp.status.connecting': '连接中…',
  'settings.mcp.status.connectingRetry': '连接中（第 {attempt} 次）',
  'settings.mcp.status.reconnecting': '重连中（{attempt}/{max}）',
  'settings.mcp.status.waitingCredentials': '等待凭据',
  'settings.mcp.status.disabled': '已停用',
  'settings.mcp.status.closed': '已关闭',
  'settings.mcp.status.failed': '连接失败',
  'settings.mcp.status.failedGaveUp': '重试已耗尽',
  'settings.mcp.status.failedReconnectDisabled': '连接已断开',
  'settings.mcp.status.failedLoad': '加载失败',
  'settings.mcp.status.failedCleanup': '清理未完成',
  'settings.mcp.cleanupRestartHint': '旧连接清理未完成，请重启应用后再试',

  'settings.mcp.action.test': '测试',
  'settings.mcp.action.testing': '测试中…',
  'settings.mcp.action.restart': '重启',
  'settings.mcp.action.restarting': '重启中…',
  'settings.mcp.action.edit': '编辑',
  'settings.mcp.action.details': '详情',
  'settings.mcp.action.collapse': '收起',
  'settings.mcp.action.remove': '删除',
  'settings.mcp.action.reset': '恢复默认',
  'settings.mcp.confirmRemove': '确认删除？',
  'settings.mcp.confirmReset': '确认恢复默认？',
  'settings.mcp.confirmYes': '确认',
  'settings.mcp.toggleAria': '启停服务器 {name}',
  'settings.mcp.restartedNotice': '已重启 {name}',
  'settings.mcp.removedNotice': '已删除 {name}',
  'settings.mcp.resetNotice': '已恢复 {name} 的默认配置',

  'settings.mcp.probe.okTitle': '测试通过 · {ms} ms',
  'settings.mcp.probe.toolsCount': '发现 {count} 个工具',
  'settings.mcp.probe.toolsCountTruncated': '发现 {count}+ 个工具（已截断）',
  'settings.mcp.probe.noTools': '未声明任何工具',
  'settings.mcp.probe.moreTools': '+{count} 个工具',
  'settings.mcp.probe.failedTitle': '测试失败（{stage}）· {ms} ms',
  'settings.mcp.probe.stage.connect': '连接阶段',
  'settings.mcp.probe.stage.list': '获取工具列表',
  'settings.mcp.probe.cleanupWarn': '测试后连接清理未确认，若持续异常请重启应用',
  'settings.mcp.probe.dismiss': '关闭结果',

  'settings.mcp.form.addTitle': '添加 MCP 服务器',
  'settings.mcp.form.editTitle': '编辑服务器',
  'settings.mcp.form.name': '名称',
  'settings.mcp.form.namePlaceholder': '例如 filesystem、github',
  'settings.mcp.form.nameHelpAria': '名称格式说明',
  'settings.mcp.form.nameHelp':
    '作为工具命名空间使用，仅支持 1–32 位字母、数字、下划线或连字符。',
  'settings.mcp.form.transport': '连接方式',
  'settings.mcp.form.transportStdio': '本地命令 (stdio)',
  'settings.mcp.form.transportHttp': '远程服务 (HTTP)',
  'settings.mcp.form.command': '命令',
  'settings.mcp.form.commandPlaceholder': '例如 npx、uvx、node',
  'settings.mcp.form.args': '参数',
  'settings.mcp.form.argsHelpAria': '参数格式说明',
  'settings.mcp.form.argsHelp':
    '逐条填写启动参数，原样传递给进程不做 Shell 拆分，可安全包含空格、空字符串或换行符。',
  'settings.mcp.form.addArg': '添加参数',
  'settings.mcp.form.argPlaceholder': '参数 #{index}',
  'settings.mcp.form.removeArgAria': '删除参数 #{index}',
  'settings.mcp.form.moveArgUpAria': '上移参数 #{index}',
  'settings.mcp.form.moveArgDownAria': '下移参数 #{index}',
  'settings.mcp.form.argMultilineAria': '切换参数 #{index} 为多行编辑',
  'settings.mcp.form.argSingleLineAria': '切换参数 #{index} 为单行编辑',
  'settings.mcp.form.argMultilineLabel': '多行',
  'settings.mcp.form.argSingleLineLabel': '单行',
  'settings.mcp.form.argMultilineLockedTitle': '参数包含换行符，已保持多行编辑',
  'settings.mcp.form.argCrlfBadge': 'CRLF',
  'settings.mcp.form.url': '服务地址',
  'settings.mcp.form.urlPlaceholder': 'https://example.com/mcp',
  'settings.mcp.form.httpUrlHelpAria': '远程服务地址与登录授权说明',
  'settings.mcp.form.httpUrlHelp':
    '若远程服务需要浏览器登录授权（OAuth 2.1），可改用本地 mcp-remote 命令接入，或直接在对话中让 AI 代为配置。',
  'settings.mcp.form.env': '环境变量',
  'settings.mcp.form.headers': '请求头',
  'settings.mcp.form.keyPlaceholder': '变量名',
  'settings.mcp.form.headerKeyPlaceholder': 'Header 名称',
  'settings.mcp.form.valuePlaceholder': '值，支持 ${credential:REF}',
  'settings.mcp.form.addPair': '添加一项',
  'settings.mcp.form.removePairAria': '删除此项',
  'settings.mcp.form.insertCredential': '插入凭据',
  'settings.mcp.form.credPickerExisting': '已有凭据',
  'settings.mcp.form.credPickerNameLabel': '凭据名称',
  'settings.mcp.form.credPickerPlaceholder': '例如 GITHUB_TOKEN、MCP_API_TOKEN',
  'settings.mcp.form.credPickerInsert': '插入引用',
  'settings.mcp.form.credPickerInsertBearer': '插入 Bearer 引用',
  'settings.mcp.form.credPickerInvalidName':
    '凭据名需以字母或下划线开头，仅含字母、数字或下划线',
  'settings.mcp.form.templateHelpAria': '凭据占位符说明',
  'settings.mcp.form.templateHelp':
    '需要填入密钥或 Token 时请写成 ${credential:名称}，密钥保存在本地凭据库，服务器配置中仅保存引用。',
  'settings.mcp.form.advancedToggle': '高级连接选项',
  'settings.mcp.form.cwd': '工作目录',
  'settings.mcp.form.cwdPlaceholder': '留空则使用默认目录',
  'settings.mcp.form.browseDir': '选择目录',
  'settings.mcp.form.startupTimeoutMs': '启动超时 (ms)',
  'settings.mcp.form.toolCallTimeoutMs': '单次调用超时 (ms)',
  'settings.mcp.form.closeTimeoutMs': '关闭清理超时 (ms)',
  'settings.mcp.form.optionalPlaceholder': '默认',
  'settings.mcp.form.reconnectEnabled': '断线自动重连',
  'settings.mcp.form.reconnectInitialDelayMs': '首次重连延迟 (ms)',
  'settings.mcp.form.reconnectMaxDelayMs': '最大退避延迟 (ms)',
  'settings.mcp.form.reconnectMaxAttempts': '最大重试次数',
  'settings.mcp.form.enabledOnCreate': '保存后立即启用',
  'settings.mcp.form.pluginReadonlyNote':
    '该服务器由插件自动注册，配置在此为只读，仍可执行测试或重启。',
  'settings.mcp.form.orphanedNote':
    '该服务器已从配置中移除，但旧连接清理尚未完成，重启应用后将自动清除。',
  'settings.mcp.form.remoteChangedWarning':
    '此服务器的配置在编辑期间已被其他位置修改。可重新加载最新配置，或直接保存以覆盖。',
  'settings.mcp.form.reloadLatest': '重新加载最新配置',
  'settings.mcp.form.conflictSaveError':
    '配置版本已过期，已自动刷新最新配置，请确认后再次保存。',
  'settings.mcp.form.conflictRefreshFailed':
    '配置版本已过期，但自动刷新失败。草稿已保留，请先重新刷新后再保存。',
  'settings.mcp.form.retryRefresh': '重试刷新',
  'settings.mcp.form.detachedBadge': '已移除（草稿保留）',
  'settings.mcp.form.remotelyDeletedWarning':
    '此服务器已在其他位置被删除，你的本地草稿已保留。可另存为新服务器，或放弃草稿。',
  'settings.mcp.form.remotelyRecreatedWarning':
    '此服务器曾被删除并已重新创建同名配置，当前编辑器已与原条目解绑以避免误覆盖。可重新加载新配置，或放弃草稿。',
  'settings.mcp.form.discardDraft': '放弃草稿',
  'settings.mcp.form.saveAsNew': '另存为新服务器',

  'settings.mcp.credentials.title': '引用的凭据',
  'settings.mcp.credentials.missing': '未配置',
  'settings.mcp.credentials.configured': '已配置',
  'settings.mcp.credentials.checking': '检查中…',
  'settings.mcp.credentials.loadFailed': '状态未知',
  'settings.mcp.credentials.loadErrorDetail':
    '无法确认该凭据当前状态（{error}），请重试后再修改。',
  'settings.mcp.credentials.retryCheck': '重试检查',
  'settings.mcp.credentials.inputPlaceholder': '输入密钥值（存入本地凭据库）',
  'settings.mcp.credentials.set': '存入凭据',
  'settings.mcp.credentials.update': '更新',
  'settings.mcp.credentials.clear': '清除',
  'settings.mcp.credentials.readOnly': '环境变量（只读）',
  'settings.mcp.credentials.confirmOverwrite':
    '覆盖全局凭据「{ref}」？所有引用该凭据的 MCP 服务器和模型供应商都会立即使用新值。',
  'settings.mcp.credentials.confirmClear':
    '清除全局凭据「{ref}」？所有引用该凭据的 MCP 服务器和模型供应商都会立即失效（若仅取消本项引用，请直接修改上方文本）。',
  'settings.mcp.credentials.savedNotice': '已更新凭据 {ref}',
  'settings.mcp.credentials.clearedNotice': '已清除凭据 {ref}',

  'settings.mcp.error.invalidName': '名称需为 1–32 位字母、数字、下划线或连字符',
  'settings.mcp.error.duplicateName': '服务器「{name}」已存在',
  'settings.mcp.error.commandRequired': '请填写启动命令',
  'settings.mcp.error.urlRequired': '请填写服务地址',
  'settings.mcp.error.invalidUrl': '服务地址需为有效的 http:// 或 https:// 链接',
  'settings.mcp.error.invalidTemplate': '凭据占位符格式无效：{token}（请使用 ${credential:REF}）',
  'settings.mcp.error.duplicateKey': '键名「{key}」重复',
  'settings.mcp.error.reservedKey': '不能使用保留键名「{key}」',
  'settings.mcp.error.reservedName': '不能使用保留名称「{name}」',
  'settings.mcp.error.emptyKeyWithValue': '存在未填写键名的条目',
  'settings.mcp.error.invalidTimeout': '超时时间需为正整数（不超过 2147483647 ms）',
  'settings.mcp.error.invalidReconnectRange': '首次重连延迟不能大于最大退避延迟',
  'settings.mcp.error.invalidReconnectAttempts': '最大重试次数需为正整数',
} as const satisfies Record<string, string>

export type McpSettingsLocaleKey = keyof typeof MCP_SETTINGS_ZH

export const MCP_SETTINGS_EN = {
  'settings.nav.mcp': 'MCP',

  'settings.mcp.title': 'MCP servers',
  'settings.mcp.subtitle':
    'Connect local command or remote HTTP tool servers for use in conversation',
  'settings.mcp.addServer': 'Add server',
  'settings.mcp.addMethodAria': 'Choose creation method',
  'settings.mcp.addInSession': 'Create in a session',
  'settings.mcp.addManual': 'Create manually',
  'settings.mcp.createInSessionPrompt': 'Please configure an MCP server based on the requirements.',
  'settings.mcp.searchPlaceholder': 'Search by name, command, or host…',
  'settings.mcp.searchEmpty': 'No matching MCP servers',
  'settings.mcp.emptyTitle': 'No MCP servers configured yet',
  'settings.mcp.emptyAddInSession': 'Create in a session',
  'settings.mcp.emptyAddStdio': 'Add local command (stdio)',
  'settings.mcp.emptyAddHttp': 'Add remote server (HTTP)',
  'settings.mcp.unavailable': 'MCP manager service is unavailable',
  'settings.mcp.streamDisconnected': 'Live status stream disconnected; attempting to reconnect…',
  'settings.mcp.streamEnded': 'Live status stream ended. Reconnect to resume live status updates.',
  'settings.mcp.streamReconnect': 'Reconnect',

  'settings.mcp.transport.stdio': 'stdio',
  'settings.mcp.transport.http': 'HTTP',

  'settings.mcp.source.plugin': 'Plugin-managed',
  'settings.mcp.source.base': 'Default',
  'settings.mcp.source.override': 'Customized',
  'settings.mcp.source.orphaned': 'Pending cleanup',

  'settings.mcp.status.connected': 'Connected · {count} tools',
  'settings.mcp.status.connectedOne': 'Connected · 1 tool',
  'settings.mcp.status.connectedNoTools': 'Connected',
  'settings.mcp.status.connecting': 'Connecting…',
  'settings.mcp.status.connectingRetry': 'Connecting (attempt {attempt})',
  'settings.mcp.status.reconnecting': 'Reconnecting ({attempt}/{max})',
  'settings.mcp.status.waitingCredentials': 'Waiting for credentials',
  'settings.mcp.status.disabled': 'Disabled',
  'settings.mcp.status.closed': 'Closed',
  'settings.mcp.status.failed': 'Failed',
  'settings.mcp.status.failedGaveUp': 'Retries exhausted',
  'settings.mcp.status.failedReconnectDisabled': 'Disconnected',
  'settings.mcp.status.failedLoad': 'Load failed',
  'settings.mcp.status.failedCleanup': 'Cleanup incomplete',
  'settings.mcp.cleanupRestartHint':
    'Previous connection cleanup is incomplete. Restart the app before retrying.',

  'settings.mcp.action.test': 'Test',
  'settings.mcp.action.testing': 'Testing…',
  'settings.mcp.action.restart': 'Restart',
  'settings.mcp.action.restarting': 'Restarting…',
  'settings.mcp.action.edit': 'Edit',
  'settings.mcp.action.details': 'Details',
  'settings.mcp.action.collapse': 'Collapse',
  'settings.mcp.action.remove': 'Remove',
  'settings.mcp.action.reset': 'Reset to default',
  'settings.mcp.confirmRemove': 'Remove this server?',
  'settings.mcp.confirmReset': 'Reset to default?',
  'settings.mcp.confirmYes': 'Confirm',
  'settings.mcp.toggleAria': 'Toggle server {name}',
  'settings.mcp.restartedNotice': 'Restarted {name}',
  'settings.mcp.removedNotice': 'Removed {name}',
  'settings.mcp.resetNotice': 'Reset {name} to default',

  'settings.mcp.probe.okTitle': 'Probe succeeded · {ms} ms',
  'settings.mcp.probe.toolsCount': '{count} tools discovered',
  'settings.mcp.probe.toolsCountTruncated': '{count}+ tools discovered (truncated)',
  'settings.mcp.probe.noTools': 'No tools advertised',
  'settings.mcp.probe.moreTools': '+{count} more',
  'settings.mcp.probe.failedTitle': 'Probe failed ({stage}) · {ms} ms',
  'settings.mcp.probe.stage.connect': 'connect',
  'settings.mcp.probe.stage.list': 'list tools',
  'settings.mcp.probe.cleanupWarn':
    'Connection closure was not confirmed after probe; restart the app if issues persist.',
  'settings.mcp.probe.dismiss': 'Dismiss',

  'settings.mcp.form.addTitle': 'Add MCP server',
  'settings.mcp.form.editTitle': 'Edit server',
  'settings.mcp.form.name': 'Name',
  'settings.mcp.form.namePlaceholder': 'e.g. filesystem, github',
  'settings.mcp.form.nameHelpAria': 'Server name rules',
  'settings.mcp.form.nameHelp':
    'Used as the tool namespace. 1–32 characters: letters, digits, _ or -.',
  'settings.mcp.form.transport': 'Transport',
  'settings.mcp.form.transportStdio': 'Local command (stdio)',
  'settings.mcp.form.transportHttp': 'Remote server (HTTP)',
  'settings.mcp.form.command': 'Command',
  'settings.mcp.form.commandPlaceholder': 'e.g. npx, uvx, node',
  'settings.mcp.form.args': 'Arguments',
  'settings.mcp.form.argsHelpAria': 'Arguments format help',
  'settings.mcp.form.argsHelp':
    'Add arguments individually. Passed directly without shell splitting, preserving spaces, empty strings, and newlines losslessly.',
  'settings.mcp.form.addArg': 'Add argument',
  'settings.mcp.form.argPlaceholder': 'Argument #{index}',
  'settings.mcp.form.removeArgAria': 'Remove argument #{index}',
  'settings.mcp.form.moveArgUpAria': 'Move argument #{index} up',
  'settings.mcp.form.moveArgDownAria': 'Move argument #{index} down',
  'settings.mcp.form.argMultilineAria': 'Switch argument #{index} to multiline editor',
  'settings.mcp.form.argSingleLineAria': 'Switch argument #{index} to single-line editor',
  'settings.mcp.form.argMultilineLabel': 'Multi',
  'settings.mcp.form.argSingleLineLabel': '1L',
  'settings.mcp.form.argMultilineLockedTitle':
    'Argument contains newlines; kept in multiline editor',
  'settings.mcp.form.argCrlfBadge': 'CRLF',
  'settings.mcp.form.url': 'Endpoint URL',
  'settings.mcp.form.urlPlaceholder': 'https://example.com/mcp',
  'settings.mcp.form.httpUrlHelpAria': 'Remote endpoint URL and login help',
  'settings.mcp.form.httpUrlHelp':
    'If the remote server requires browser login (OAuth 2.1), connect via a local mcp-remote command instead, or ask the AI in chat to configure it for you.',
  'settings.mcp.form.env': 'Environment variables',
  'settings.mcp.form.headers': 'Request headers',
  'settings.mcp.form.keyPlaceholder': 'Variable name',
  'settings.mcp.form.headerKeyPlaceholder': 'Header name',
  'settings.mcp.form.valuePlaceholder': 'Value, supports ${credential:REF}',
  'settings.mcp.form.addPair': 'Add entry',
  'settings.mcp.form.removePairAria': 'Remove entry',
  'settings.mcp.form.insertCredential': 'Insert credential',
  'settings.mcp.form.credPickerExisting': 'Existing credentials',
  'settings.mcp.form.credPickerNameLabel': 'Credential name',
  'settings.mcp.form.credPickerPlaceholder': 'e.g. GITHUB_TOKEN, MCP_API_TOKEN',
  'settings.mcp.form.credPickerInsert': 'Insert reference',
  'settings.mcp.form.credPickerInsertBearer': 'Insert Bearer',
  'settings.mcp.form.credPickerInvalidName':
    'Credential name must start with a letter or _ and use only letters, digits, or _',
  'settings.mcp.form.templateHelpAria': 'Credential placeholder syntax',
  'settings.mcp.form.templateHelp':
    'Use ${credential:REF} for secrets or tokens. Values are saved in the local credential store while server config stores only the reference.',
  'settings.mcp.form.advancedToggle': 'Advanced connection options',
  'settings.mcp.form.cwd': 'Working directory',
  'settings.mcp.form.cwdPlaceholder': 'Leave empty for default',
  'settings.mcp.form.browseDir': 'Browse',
  'settings.mcp.form.startupTimeoutMs': 'Startup timeout (ms)',
  'settings.mcp.form.toolCallTimeoutMs': 'Tool call timeout (ms)',
  'settings.mcp.form.closeTimeoutMs': 'Close timeout (ms)',
  'settings.mcp.form.optionalPlaceholder': 'Default',
  'settings.mcp.form.reconnectEnabled': 'Auto-reconnect',
  'settings.mcp.form.reconnectInitialDelayMs': 'Initial delay (ms)',
  'settings.mcp.form.reconnectMaxDelayMs': 'Max delay (ms)',
  'settings.mcp.form.reconnectMaxAttempts': 'Max attempts',
  'settings.mcp.form.enabledOnCreate': 'Enable after saving',
  'settings.mcp.form.pluginReadonlyNote':
    'Registered by a plugin. Configuration is read-only here, though you can still test or restart it.',
  'settings.mcp.form.orphanedNote':
    'Removed from configuration, but previous cleanup did not finish. Restart the app to clear it.',
  'settings.mcp.form.remoteChangedWarning':
    'This server’s configuration changed elsewhere while you were editing. Reload the latest values or save to overwrite.',
  'settings.mcp.form.reloadLatest': 'Reload latest',
  'settings.mcp.form.conflictSaveError':
    'Configuration revision is out of date. Latest settings have been loaded — review and save again.',
  'settings.mcp.form.conflictRefreshFailed':
    'Configuration revision is out of date and automatic refresh failed. Your draft is preserved — retry refresh before saving.',
  'settings.mcp.form.retryRefresh': 'Retry refresh',
  'settings.mcp.form.detachedBadge': 'Removed (draft kept)',
  'settings.mcp.form.remotelyDeletedWarning':
    'This server was removed elsewhere while you were editing. Your local draft is preserved — save it as a new server or discard it.',
  'settings.mcp.form.remotelyRecreatedWarning':
    'This server was deleted and recreated elsewhere with the same name. This editor is detached to prevent overwriting the replacement — reload the new server or discard your draft.',
  'settings.mcp.form.discardDraft': 'Discard draft',
  'settings.mcp.form.saveAsNew': 'Save as new',

  'settings.mcp.credentials.title': 'Referenced credentials',
  'settings.mcp.credentials.missing': 'Missing',
  'settings.mcp.credentials.configured': 'Configured',
  'settings.mcp.credentials.checking': 'Checking…',
  'settings.mcp.credentials.loadFailed': 'Status unknown',
  'settings.mcp.credentials.loadErrorDetail':
    'Unable to verify credential status ({error}). Retry before modifying.',
  'settings.mcp.credentials.retryCheck': 'Retry',
  'settings.mcp.credentials.inputPlaceholder': 'Enter secret value (stored in local credential store)',
  'settings.mcp.credentials.set': 'Store',
  'settings.mcp.credentials.update': 'Update',
  'settings.mcp.credentials.clear': 'Clear',
  'settings.mcp.credentials.readOnly': 'Environment (read-only)',
  'settings.mcp.credentials.confirmOverwrite':
    'Overwrite global credential "{ref}"? All MCP servers and model providers referencing it will immediately use the new value.',
  'settings.mcp.credentials.confirmClear':
    'Clear global credential "{ref}"? All MCP servers and model providers referencing it will lose access (to stop referencing it here, edit the text field above instead).',
  'settings.mcp.credentials.savedNotice': 'Stored credential {ref}',
  'settings.mcp.credentials.clearedNotice': 'Cleared credential {ref}',

  'settings.mcp.error.invalidName': 'Name must be 1–32 characters using letters, digits, _ or -',
  'settings.mcp.error.duplicateName': 'Server "{name}" already exists',
  'settings.mcp.error.commandRequired': 'Command is required',
  'settings.mcp.error.urlRequired': 'Endpoint URL is required',
  'settings.mcp.error.invalidUrl': 'Endpoint URL must be a valid http:// or https:// URL',
  'settings.mcp.error.invalidTemplate':
    'Invalid template token: {token} (use ${credential:REF})',
  'settings.mcp.error.duplicateKey': 'Duplicate key "{key}"',
  'settings.mcp.error.reservedKey': '"{key}" is a reserved key and cannot be used',
  'settings.mcp.error.reservedName': '"{name}" is a reserved name and cannot be used',
  'settings.mcp.error.emptyKeyWithValue': 'An entry has a value without a key',
  'settings.mcp.error.invalidTimeout':
    'Timeout must be a positive integer (at most 2147483647 ms)',
  'settings.mcp.error.invalidReconnectRange': 'Initial reconnect delay cannot exceed max delay',
  'settings.mcp.error.invalidReconnectAttempts':
    'Max reconnect attempts must be a positive integer',
} as const satisfies Record<McpSettingsLocaleKey, string>

export type McpTranslate = (
  key: McpSettingsLocaleKey | ApsisShellLocaleKey,
  params?: Readonly<Record<string, unknown>>,
) => string

function interpolateMcpTemplate(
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

/**
 * Translates both shared `ApsisShellLocaleKey` keys and `MCP_SETTINGS_*` keys.
 * Delegates to an explicit `ShellTranslate` (which already contains `MCP_SETTINGS_*`
 * via `i18n.ts`), falling back cleanly to `MCP_SETTINGS_ZH` / `MCP_SETTINGS_EN`.
 */
export function createMcpTranslator(
  lang: 'zh' | 'en',
  explicitT?: ShellTranslate | McpTranslate,
): McpTranslate {
  const mcpDict = lang === 'en' ? MCP_SETTINGS_EN : MCP_SETTINGS_ZH

  return (key, params) => {
    if (explicitT) {
      const translated = explicitT(key as ApsisShellLocaleKey, params)
      if (typeof translated === 'string' && translated.length > 0 && translated !== key) {
        return translated
      }
    }
    if (Object.prototype.hasOwnProperty.call(mcpDict, key)) {
      return interpolateMcpTemplate(mcpDict[key as McpSettingsLocaleKey], params)
    }
    return key
  }
}
