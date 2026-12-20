import { BROWSER_LOCALE_NS } from '../types.js'

export const LOCALE_NS = BROWSER_LOCALE_NS

export const zh = {
  // Config apsisUi fields (exact 1:1 with BrowserPluginConfig)
  'fields.enabled': '启用独立浏览器',
  'fields.enabled.hint': '开启后，任务模式可按需冷启动浏览器执行网页读取与交互操作；未调用时不常驻后台进程。',
  'fields.defaultHeadless': '默认无头运行',
  'fields.defaultHeadless.hint': '默认在后台无头运行以减少打扰，随时可在右侧预览栏一键弹出可见窗口。',
  'fields.idleTimeoutMinutes': '空闲自动关闭（分钟）',
  'fields.idleTimeoutMinutes.hint': '浏览器连续无操作达到设定分钟数后自动退出并释放内存，默认 15 分钟。',
  'fields.viewportWidth': '默认视口宽度（px）',
  'fields.viewportWidth.hint': '新建浏览器实例与实时预览画布的默认页面宽度（像素）。',
  'fields.viewportHeight': '默认视口高度（px）',
  'fields.viewportHeight.hint': '新建浏览器实例与实时预览画布的默认页面高度（像素）。',
  'fields.executablePath': '浏览器可执行文件路径',
  'fields.executablePath.hint': '留空时自动探测本机 Chrome / Edge / Brave；也可手动填写自定义 Chromium 内核路径。',
  'fields.customCdpUrl': '自定义远程 CDP 地址',
  'fields.customCdpUrl.hint': '可选：填写已有浏览器的远程调试地址（如 http://127.0.0.1:9223）以直接附着，留空则由插件隔离拉起。',

  // Sidebar tab & guide copy
  'tab.title': '浏览器',
  'tab.guideDescription': '实时查看浏览器画面，随时接管登录或人机验证',
  'tab.untitled': '未命名标签页',

  // Run modes
  'mode.headless': '无头',
  'mode.visible': '可见窗口',
  'mode.remote_cdp': '远程 CDP',

  // Lifecycle statuses
  'status.idle': '休眠中',
  'status.starting': '启动中',
  'status.running': '运行中',
  'status.paused_for_human': '人类接管中',
  'status.error': '异常',

  // Controls & actions
  'actions.openUrl': '打开',
  'actions.openBlank': '启动空白页',
  'actions.navigate': '访问',
  'actions.back': '后退',
  'actions.forward': '前进',
  'actions.reload': '刷新页面',
  'actions.urlPlaceholder': '输入网址或搜索词…',
  'actions.newTab': '新建标签页',
  'actions.closeTab': '关闭标签页',
  'actions.popOutVisible': '弹出可见窗口',
  'actions.focusRemote': '前置远程窗口',
  'actions.handoff': '接管',
  'actions.handback': '交还给 AI',
  'actions.finishHandback': '完成并交还给 AI',
  'actions.closeBrowser': '关闭浏览器',
  'actions.testRemoteCdp': '测试自定义 CDP',
  'actions.refresh': '刷新状态',
  'actions.retryLaunch': '重新连接',
  'actions.resetBrowser': '关闭重置',
  'actions.zoomFit': '适应',
  'actions.zoomActual': '100%',

  // Human handoff banner
  'handoff.bannerTitle': 'AI 已暂停，当前由你直接操控',
  'handoff.bannerBody': '你可以直接在下方画布点击、拖拽、滚动或中英文输入，或弹出可见窗口完成登录与人机验证，完成后再交还给 AI。',
  'handoff.reasonVisible': '已切换至可见浏览器窗口，AI 暂停自动操作。',
  'handoff.reasonUser': '人工接管已启用，AI 不会抢夺页面控制权。',

  // Idle / empty / loading states
  'empty.title': '浏览器当前处于休眠状态',
  'empty.description': '按需冷启动，未调用时零后台进程。你可以输入网址立即启动，或在任务模式中让助手自动打开网页。',
  'empty.disabled': '独立浏览器插件当前已在设置中停用。',
  'empty.disabledHint': '可在左侧「设置 → 浏览器」中重新启用，或配置自定义 Chromium / 远程 CDP。',
  'empty.starting': '正在启动浏览器并建立实时画面连接…',
  'empty.waitingFrame': '浏览器已就绪，正在等待首帧实时画面…',

  // Interactive canvas
  'canvas.ariaLabel': '浏览器实时交互画布（点击、拖拽、滚轮或键盘输入会自动暂停 AI 并转由人工接管）',
  'canvas.interactionHint': '点击自动接管 · 支持拖拽、滚轮与中英文输入',
  'canvas.disconnected': '实时画面流已断开，正在重连…',

  // Remote CDP probe feedback
  'cdpTest.testing': '正在测试自定义 CDP 连接…',
  'cdpTest.ok': '远程 CDP 连接正常',
  'cdpTest.failed': '远程 CDP 连接失败',

  // Errors
  'error.actionFailed': '操作未能完成',
  'error.networkFailed': '无法连接到本地浏览器服务',
  'error.panelTitle': '浏览器连接异常',
  'error.panelBody': '浏览器实例未能正常启动或连接已断开。请重试连接，或在「设置 → 浏览器」中核对可执行文件路径与远程 CDP 配置。',
} as const

export const en: Record<keyof typeof zh, string> = {
  // Config apsisUi fields (exact 1:1 with BrowserPluginConfig)
  'fields.enabled': 'Enable Standalone Browser',
  'fields.enabled.hint': 'Allow Task mode to lazily launch a local browser for web reading and interaction; zero background processes when idle.',
  'fields.defaultHeadless': 'Run Headless by Default',
  'fields.defaultHeadless.hint': 'Start in background headless mode to stay unobtrusive; pop out a visible window anytime from the preview tab.',
  'fields.idleTimeoutMinutes': 'Idle Auto-Close (Minutes)',
  'fields.idleTimeoutMinutes.hint': 'Automatically close the managed browser and reclaim memory after this many idle minutes (default 15).',
  'fields.viewportWidth': 'Default Viewport Width (px)',
  'fields.viewportWidth.hint': 'Default viewport width in pixels for newly launched browser sessions and live preview.',
  'fields.viewportHeight': 'Default Viewport Height (px)',
  'fields.viewportHeight.hint': 'Default viewport height in pixels for newly launched browser sessions and live preview.',
  'fields.executablePath': 'Browser Executable Path',
  'fields.executablePath.hint': 'Leave empty to auto-detect Chrome, Edge, or Brave; set a custom Chromium binary path to override.',
  'fields.customCdpUrl': 'Custom Remote CDP URL',
  'fields.customCdpUrl.hint': 'Optional: attach directly to an existing browser CDP endpoint (e.g. http://127.0.0.1:9223) instead of launching an isolated instance.',

  // Sidebar tab & guide copy
  'tab.title': 'Browser',
  'tab.guideDescription': 'Watch live browser activity and take over anytime for sign-in or verification',
  'tab.untitled': 'Untitled Tab',

  // Run modes
  'mode.headless': 'Headless',
  'mode.visible': 'Visible Window',
  'mode.remote_cdp': 'Remote CDP',

  // Lifecycle statuses
  'status.idle': 'Idle',
  'status.starting': 'Starting',
  'status.running': 'Running',
  'status.paused_for_human': 'Human Takeover',
  'status.error': 'Error',

  // Controls & actions
  'actions.openUrl': 'Open',
  'actions.openBlank': 'Launch blank page',
  'actions.navigate': 'Go',
  'actions.back': 'Back',
  'actions.forward': 'Forward',
  'actions.reload': 'Reload',
  'actions.urlPlaceholder': 'Enter URL or search…',
  'actions.newTab': 'New Tab',
  'actions.closeTab': 'Close Tab',
  'actions.popOutVisible': 'Pop Out Visible Window',
  'actions.focusRemote': 'Focus Remote Window',
  'actions.handoff': 'Take Over',
  'actions.handback': 'Hand Back to AI',
  'actions.finishHandback': 'Finish & Hand Back to AI',
  'actions.closeBrowser': 'Close Browser',
  'actions.testRemoteCdp': 'Test Custom CDP',
  'actions.refresh': 'Refresh',
  'actions.retryLaunch': 'Retry',
  'actions.resetBrowser': 'Reset browser',
  'actions.zoomFit': 'Fit',
  'actions.zoomActual': '100%',

  // Human handoff banner
  'handoff.bannerTitle': 'AI is paused — you are in direct control',
  'handoff.bannerBody': 'Click, drag, scroll, or type directly on the canvas below, or pop out a visible window to sign in or pass verification, then hand back to AI.',
  'handoff.reasonVisible': 'Switched to a visible browser window; AI actions are paused.',
  'handoff.reasonUser': 'Human takeover is active; AI will wait until you hand back control.',

  // Idle / empty / loading states
  'empty.title': 'Browser is currently asleep',
  'empty.description': 'Launches lazily on demand with zero background processes while idle. Enter a URL below to launch now, or let an assistant browse in Task mode.',
  'empty.disabled': 'The standalone browser plugin is currently disabled in Settings.',
  'empty.disabledHint': 'Re-enable it under Settings → Browser, or configure a custom Chromium binary / Remote CDP URL.',
  'empty.starting': 'Launching browser and connecting live preview…',
  'empty.waitingFrame': 'Browser is active, waiting for the first live frame…',

  // Interactive canvas
  'canvas.ariaLabel': 'Interactive live browser canvas (clicking, dragging, scrolling, or typing pauses AI automatically)',
  'canvas.interactionHint': 'Click to take over · Drag, scroll & IME typing supported',
  'canvas.disconnected': 'Live preview stream disconnected, reconnecting…',

  // Remote CDP probe feedback
  'cdpTest.testing': 'Testing custom CDP connection…',
  'cdpTest.ok': 'Remote CDP connected',
  'cdpTest.failed': 'Remote CDP connection failed',

  // Errors
  'error.actionFailed': 'Action failed',
  'error.networkFailed': 'Unable to reach the local browser service',
  'error.panelTitle': 'Browser connection error',
  'error.panelBody': 'The browser failed to launch or disconnected. Retry below, or check your browser path and Remote CDP URL in Settings → Browser.',
}

export type BrowserLocaleKey = keyof typeof zh

export const LOCALE_DICTS = { zh, en } as const

export type BrowserTranslator = (key: BrowserLocaleKey) => string

export function createBrowserTranslator(
  localeBind?: (key: BrowserLocaleKey) => string,
  fallbackLocale: 'zh' | 'en' = 'zh',
): BrowserTranslator {
  const dict = LOCALE_DICTS[fallbackLocale]
  return (key: BrowserLocaleKey): string => {
    if (localeBind) {
      const resolved = localeBind(key)
      if (typeof resolved === 'string' && resolved.length > 0 && resolved !== key && resolved !== `${LOCALE_NS}.${key}`) {
        return resolved
      }
    }
    return dict[key]
  }
}
