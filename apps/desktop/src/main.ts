import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  session,
  shell,
  Tray,
} from 'electron'
import {
  assertDesktopPathNotUpstreamDshHome,
  attachDesktopWebContentsGuards,
  buildDesktopPlatformLoginUrl,
  buildDesktopWindowChromeOptions,
  computeNextZoomFactor,
  createActiveNotificationTracker,
  createBoundedDedupeSet,
  createDesktopDirectoryPickerIpcHandler,
  createDesktopFilePickerIpcHandler,
  createDesktopHotkeyManager,
  createDesktopNavigationBridge,
  createDesktopSaveTextFileIpcHandler,
  createDesktopTitleBarOverlayIpcHandler,
  createDesktopWriteClipboardIpcHandler,
  createTrustedOriginPermissionHandlers,
  DEFAULT_DESKTOP_WINDOW_BG_COLOR,
  DEFAULT_DESKTOP_ZOOM_FACTOR,
  DESKTOP_ACCOUNT_AUTH_FOCUS_IPC_TYPE,
  DESKTOP_ACCOUNT_AUTH_OPEN_IPC_TYPE,
  DESKTOP_ACK_NAV_CHANNEL,
  DESKTOP_APP_NAME,
  DESKTOP_CONSUME_NAV_CHANNEL,
  DESKTOP_FLUSH_STORAGE_CHANNEL,
  DESKTOP_FULLSCREEN_CHANGE_CHANNEL,
  DESKTOP_FULLSCREEN_GET_CHANNEL,
  DESKTOP_HOTKEY_GET_CHANNEL,
  DESKTOP_HOTKEY_RESET_CHANNEL,
  DESKTOP_HOTKEY_SET_CHANNEL,
  DESKTOP_NAVIGATE_SESSION_CHANNEL,
  DESKTOP_PEEK_NAV_CHANNEL,
  DESKTOP_PICK_DIRECTORY_CHANNEL,
  DESKTOP_PICK_FILE_CHANNEL,
  DESKTOP_SAVE_TEXT_FILE_CHANNEL,
  DESKTOP_TITLEBAR_OVERLAY_CHANNEL,
  DESKTOP_WRITE_CLIPBOARD_TEXT_CHANNEL,
  extractDesktopCliArgv,
  isTrustedMainFrameIpcSender,
  isTrustedOrigin,
  migrateLegacyDesktopPrefsIfNeeded,
  normalizeDesktopAccountAuthMessage,
  normalizeDesktopNotificationMessage,
  parseDesktopFlags,
  patchDesktopPrefs,
  pruneStaleEphemeralUserDataDirs,
  readDesktopPrefs,
  removeEphemeralUserDataDir,
  resolveDefaultDesktopHotkey,
  resolveDesktopAppUserModelId,
  resolveDesktopHostPort,
  resolveDesktopModeDisplaySuffix,
  resolveDesktopTitlebarMode,
  resolveDesktopUserDataTarget,
  resolveDesktopWindowTitle,
  resolveZoomActionFromInput,
  shutdownManagedHostChild,
  writeEphemeralUserDataPidMarker,
  type DesktopFlags,
  type DesktopRunMode,
} from './desktop-bridge.js'
import {
  loadDesktopIconBundle,
  resolveDesktopSystemAppearance,
  type DesktopIconBundle,
  type DesktopSystemAppearance,
} from './icon.js'
import { resolveDesktopRuntime } from './packaged-runtime.js'
import { DesktopUpdateCoordinator } from './update-coordinator.js'
import { checkDesktopUpdate } from './electron-updates.js'

export {
  DEFAULT_DESKTOP_DEV_HOTKEY,
  DEFAULT_DESKTOP_HOTKEY,
  DEFAULT_DESKTOP_TITLEBAR_HEIGHT,
  DESKTOP_ACCOUNT_AUTH_FOCUS_IPC_TYPE,
  DESKTOP_ACCOUNT_AUTH_OPEN_IPC_TYPE,
  DESKTOP_ACK_NAV_CHANNEL,
  DESKTOP_APP_USER_MODEL_ID,
  DESKTOP_CONSUME_NAV_CHANNEL,
  DESKTOP_FLUSH_STORAGE_CHANNEL,
  DESKTOP_FULLSCREEN_CHANGE_CHANNEL,
  DESKTOP_FULLSCREEN_GET_CHANNEL,
  DESKTOP_HOTKEY_GET_CHANNEL,
  DESKTOP_HOTKEY_RESET_CHANNEL,
  DESKTOP_HOTKEY_SET_CHANNEL,
  DESKTOP_NAVIGATE_SESSION_CHANNEL,
  DESKTOP_PEEK_NAV_CHANNEL,
  DESKTOP_PICK_DIRECTORY_CHANNEL,
  DESKTOP_PICK_FILE_CHANNEL,
  DESKTOP_SAVE_TEXT_FILE_CHANNEL,
  DESKTOP_TITLEBAR_OVERLAY_CHANNEL,
  DESKTOP_WRITE_CLIPBOARD_TEXT_CHANNEL,
  resolveDefaultDesktopHotkey,
  resolveDesktopAppUserModelId,
} from './desktop-bridge.js'

interface HostReadyPayload {
  readonly type: 'ready'
  readonly bundledPnpmConfigured: boolean
  readonly mode?: DesktopRunMode
  readonly pid: number
  readonly homeDir: string
  readonly agentsHomeDir: string
  readonly profileDir: string
  readonly port: number
  readonly url: string
  readonly entryUrl: string
  readonly deepSeekDesktopPlatform?: 'darwin' | 'win32' | 'linux' | null
}

export const DEFAULT_DESKTOP_DEV_PORT = 3180
export const DEFAULT_DESKTOP_PROD_PORT = 3181
export const DESKTOP_NATIVE_THEME_CHANNEL = 'apsis:desktop:native-theme-set'
const UPDATE_CHANNEL = 'apsis:desktop:update:'

const VALID_NATIVE_THEME_SOURCES = new Set<typeof nativeTheme.themeSource>(['light', 'dark', 'system'])

function resolvePreloadPath(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url))
  const sibling = join(currentDir, 'preload.cjs')
  if (existsSync(sibling)) return sibling
  const srcFallback = resolve(currentDir, '../src/preload.cjs')
  if (existsSync(srcFallback)) return srcFallback
  return sibling
}

let flags: DesktopFlags
try {
  flags = parseDesktopFlags(extractDesktopCliArgv(process.argv, app.isPackaged), {
    isPackaged: app.isPackaged,
  })
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`${message}\n`)
  app.exit(1)
  throw error
}
const appUserModelId = resolveDesktopAppUserModelId(flags.mode, flags.home, process.platform)
const defaultDesktopHotkey = resolveDefaultDesktopHotkey(flags.mode)
const modeDisplaySuffix = resolveDesktopModeDisplaySuffix(flags.mode)

app.setName(DESKTOP_APP_NAME)
if (process.platform === 'win32') {
  app.setAppUserModelId(appUserModelId)
}
const appDataDir = app.getPath('appData')
let userDataTarget: ReturnType<typeof resolveDesktopUserDataTarget>
try {
  userDataTarget = resolveDesktopUserDataTarget({
    mode: flags.mode,
    smoke: flags.smoke,
    explicitUserDataDir: flags.userDataDir ?? process.env.APSIS_USER_DATA_DIR,
    customHome: flags.home,
    appDataDir,
  })
  assertDesktopPathNotUpstreamDshHome(userDataTarget.userDataDir)
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`${message}\n`)
  app.exit(1)
  throw error
}
mkdirSync(userDataTarget.userDataDir, { recursive: true })
if (userDataTarget.isEphemeral) {
  writeEphemeralUserDataPidMarker(userDataTarget.userDataDir)
}
// Reclaim stale clean userData dirs left by dead processes (e.g. Windows Chromium lock release after exit, D1-05)
pruneStaleEphemeralUserDataDirs({ excludeDir: userDataTarget.userDataDir })
app.setPath('userData', userDataTarget.userDataDir)
if (userDataTarget.shouldMigrateLegacyPrefs) {
  migrateLegacyDesktopPrefsIfNeeded({
    appDataDir,
    targetUserDataDir: userDataTarget.userDataDir,
  })
}

function cleanupEphemeralUserDataDir(): void {
  if (!userDataTarget.isEphemeral) return
  removeEphemeralUserDataDir(userDataTarget.userDataDir)
}

// Schedule final cleanup after Chromium releases LevelDB/Cache handles on quit/process exit (D1-05)
app.once('will-quit', () => {
  cleanupEphemeralUserDataDir()
})
process.once('exit', () => {
  cleanupEphemeralUserDataDir()
})

if (flags.smoke) {
  app.disableHardwareAcceleration()
}

const i18n = {
  zh: {
    openWindow: '打开 Apsis · 星回',
    toggleWindow: '显示 / 隐藏窗口',
    quitApp: '完全退出',
    tooltip: 'Apsis · 星回',
    hostExitedTitle: 'Apsis 宿主进程意外退出',
    hostExitedMessage: '后台宿主服务已意外终止。是否立即重新启动宿主，还是退出应用？',
    restartHost: '重启宿主',
    exitNow: '退出应用',
  },
  en: {
    openWindow: 'Open Apsis',
    toggleWindow: 'Show / Hide Window',
    quitApp: 'Quit Apsis',
    tooltip: 'Apsis',
    hostExitedTitle: 'Apsis Host Exited Unexpectedly',
    hostExitedMessage: 'The managed background host terminated unexpectedly. Restart the host now or quit Apsis?',
    restartHost: 'Restart Host',
    exitNow: 'Quit Apsis',
  },
} as const

interface ManagedHostHandle {
  readonly child: ChildProcess
  readonly hostRuntimeKind: 'embedded-electron' | 'system-node'
  readonly hostWorkerPath: string
  readonly ready: Promise<HostReadyPayload>
  readonly isShuttingDown: () => boolean
  shutdown(timeoutMs?: number): Promise<void>
}

function spawnManagedHost(desktopFlags: DesktopFlags): ManagedHostHandle {
  const runtime = resolveDesktopRuntime({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath })

  // Resolve port policy: explicit `--port` wins; clean/custom/smoke force ephemeral `0`;
  // `prod` (3181 w/ busy fallback) and `dev` (3180) delegate default port selection to `@apsis-ai/host`.
  const targetPort = resolveDesktopHostPort({
    mode: desktopFlags.mode,
    ...(desktopFlags.port !== undefined ? { explicitPort: desktopFlags.port } : {}),
    smoke: desktopFlags.smoke,
  })

  // Spawn a single Node process directly so IPC `disconnect` connects straight to the Host worker.
  const childArgs = [
    ...runtime.args,
    '--mode',
    desktopFlags.mode,
  ]
  if (targetPort !== undefined) {
    childArgs.push('--port', String(targetPort))
  }
  if (desktopFlags.home !== undefined) {
    childArgs.push('--home', desktopFlags.home)
  }

  const child = spawn(runtime.command, childArgs, {
    env: runtime.childEnv,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  })

  child.stdout?.on('data', (chunk: Buffer) => {
    process.stdout.write(chunk)
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    process.stderr.write(chunk)
  })

  // Persistent post-ready error guard so async child process errors never crash the Electron main process (D1-05).
  child.on('error', (err: Error) => {
    console.error('[apsis-desktop] Managed Host process error:', err)
  })

  const ready = new Promise<HostReadyPayload>((resolveReady, rejectReady) => {
    const onMessage = (msg: unknown) => {
      if (typeof msg !== 'object' || msg === null || !('type' in msg)) return
      const typed = msg as { type: string; message?: string }
      if (typed.type === 'ready') {
        cleanup()
        resolveReady(msg as HostReadyPayload)
      } else if (typed.type === 'fatal') {
        cleanup()
        rejectReady(new Error(typed.message ?? 'Host process reported fatal error'))
      }
    }
    const onError = (err: Error) => {
      cleanup()
      rejectReady(new Error(`Failed to spawn managed Host process: ${err.message}`))
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup()
      rejectReady(new Error(`Host process exited prematurely (code=${String(code)}, signal=${String(signal)})`))
    }
    const cleanup = () => {
      child.off('message', onMessage)
      child.off('error', onError)
      child.off('exit', onExit)
    }
    child.on('message', onMessage)
    child.on('error', onError)
    child.on('exit', onExit)
  })

  let shuttingDownFlag = false
  let shutdownPromise: Promise<void> | undefined
  const shutdown = (timeoutMs?: number): Promise<void> => {
    shuttingDownFlag = true
    shutdownPromise ??= shutdownManagedHostChild(child, { timeoutMs })
    return shutdownPromise
  }

  return {
    child,
    hostRuntimeKind: runtime.hostRuntimeKind,
    hostWorkerPath: runtime.hostWorkerPath,
    ready,
    isShuttingDown: () => shuttingDownFlag,
    shutdown,
  }
}

let mainWindow: BrowserWindow | null = null
let hostOrigin = ''
let tray: Tray | null = null
let isQuitting = false

function showAndFocusWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  if (!mainWindow.isVisible()) mainWindow.show()
  mainWindow.focus()
}

function toggleWindowVisibility(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isVisible() && mainWindow.isFocused()) {
    mainWindow.hide()
  } else {
    showAndFocusWindow()
  }
}

// Closing the last window during an update must not race Host shutdown or quitAndInstall.
app.on('window-all-closed', () => {
  if (!isQuitting) app.quit()
})

async function bootstrapDesktop(recoveredUpdates?: DesktopUpdateCoordinator): Promise<void> {
  if (!flags.smoke && !recoveredUpdates) {
    const gotLock = app.requestSingleInstanceLock()
    if (!gotLock) {
      // The primary already received this launch. On Windows a deferred quit can
      // initialize Chromium and contend for the primary's GPU cache before exiting.
      if (process.platform === 'win32') app.exit(0)
      else app.quit()
      return
    }
    app.on('second-instance', () => {
      showAndFocusWindow()
    })
  }

  await app.whenReady()

  const localeKey = app.getLocale().toLowerCase().startsWith('zh') ? 'zh' : 'en'
  const strings = i18n[localeKey]

  const iconBundleCache = new Map<
    DesktopSystemAppearance,
    DesktopIconBundle<Electron.NativeImage>
  >()
  const getIconBundleForAppearance = (
    appearance: DesktopSystemAppearance,
  ): DesktopIconBundle<Electron.NativeImage> => {
    const cached = iconBundleCache.get(appearance)
    if (cached) return cached
    const loaded = loadDesktopIconBundle(nativeImage, {
      platform: process.platform,
      appearance,
    })
    iconBundleCache.set(appearance, loaded)
    return loaded
  }

  let currentIcons = getIconBundleForAppearance(
    resolveDesktopSystemAppearance(nativeTheme, process.platform),
  )
  if (process.platform === 'darwin' && currentIcons.dockIcon && app.dock) {
    try {
      app.dock.setIcon(currentIcons.dockIcon)
    } catch {
      // Dock icon override is best-effort on macOS dev launches
    }
  }

  let currentHost = spawnManagedHost(flags)
  let hostInfo: HostReadyPayload
  try {
    hostInfo = await currentHost.ready
  } catch (error) {
    console.error('[apsis-desktop] Failed to start managed Host:', error)
    await currentHost.shutdown()
    cleanupEphemeralUserDataDir()
    app.exit(1)
    return
  }

  hostOrigin = new URL(hostInfo.url).origin

  const activeNotifications = createActiveNotificationTracker<Notification>()
  const navigationBridge = createDesktopNavigationBridge({
    sendToRenderer: (payload) => {
      if (
        !mainWindow ||
        mainWindow.isDestroyed() ||
        mainWindow.webContents.isDestroyed() ||
        mainWindow.webContents.isCrashed()
      ) {
        return false
      }
      try {
        mainWindow.webContents.send(DESKTOP_NAVIGATE_SESSION_CHANNEL, payload)
        return true
      } catch {
        return false
      }
    },
  })

  const attachHostNotificationMonitor = (handle: ManagedHostHandle): void => {
    handle.child.on('message', (rawMessage: unknown) => {
      if (isQuitting || flags.smoke) return
      const payload = normalizeDesktopNotificationMessage(rawMessage)
      if (!payload || !Notification.isSupported()) return
      let created: Notification | null = null
      try {
        const notification = new Notification({
          title: payload.title,
          body: payload.body,
          icon: currentIcons.notificationIcon,
        })
        created = notification
        activeNotifications.add(notification)
        notification.once('close', () => {
          activeNotifications.delete(notification)
        })
        notification.once('failed', () => {
          activeNotifications.delete(notification)
        })
        notification.once('click', () => {
          activeNotifications.delete(notification)
          showAndFocusWindow()
          navigationBridge.dispatch({
            id: payload.id,
            sessionId: payload.sessionId,
            ...(payload.agentId ? { agentId: payload.agentId } : {}),
          })
        })
        notification.show()
      } catch (err) {
        if (created) {
          activeNotifications.delete(created)
        }
        console.warn('[apsis-desktop] Failed to display OS notification:', err)
      }
    })
  }

  const openedAccountAttempts = createBoundedDedupeSet<string>(128)
  const focusedAccountAttempts = createBoundedDedupeSet<string>(128)
  const attachHostAccountAuthMonitor = (handle: ManagedHostHandle): void => {
    handle.child.on('message', (rawMessage: unknown) => {
      if (isQuitting || flags.smoke) return
      const payload = normalizeDesktopAccountAuthMessage(rawMessage)
      if (!payload) return
      if (payload.type === DESKTOP_ACCOUNT_AUTH_OPEN_IPC_TYPE) {
        if (openedAccountAttempts.has(payload.attemptId)) return
        openedAccountAttempts.add(payload.attemptId)
        try {
          const themedUrl = buildDesktopPlatformLoginUrl(
            payload.authorizeUrl,
            nativeTheme.shouldUseDarkColors,
          )
          void shell.openExternal(themedUrl).catch((err: unknown) => {
            console.warn('[apsis-desktop] Failed to open DeepSeek account login in system browser:', err)
          })
        } catch (err) {
          console.warn('[apsis-desktop] Failed to construct DeepSeek account login URL:', err)
        }
      } else if (payload.type === DESKTOP_ACCOUNT_AUTH_FOCUS_IPC_TYPE) {
        if (focusedAccountAttempts.has(payload.attemptId)) return
        focusedAccountAttempts.add(payload.attemptId)
        showAndFocusWindow()
      }
    })
  }

  const attachUnexpectedExitMonitor = (handle: ManagedHostHandle): void => {
    handle.child.once('exit', (code, signal) => {
      if (isQuitting || handle.isShuttingDown() || flags.smoke) return
      console.error(`[apsis-desktop] Managed Host exited unexpectedly (code=${String(code)}, signal=${String(signal)}).`)
      void (async () => {
        const response = await dialog.showMessageBox({
          type: 'error',
          title: strings.hostExitedTitle,
          message: strings.hostExitedMessage,
          detail: `exit code: ${String(code)}, signal: ${String(signal)}`,
          buttons: [strings.restartHost, strings.exitNow],
          defaultId: 0,
          cancelId: 1,
        })
        if (response.response === 0 && !isQuitting) {
          try {
            currentHost = spawnManagedHost(flags)
            hostInfo = await currentHost.ready
            hostOrigin = new URL(hostInfo.url).origin
            attachHostNotificationMonitor(currentHost)
            attachHostAccountAuthMonitor(currentHost)
            attachUnexpectedExitMonitor(currentHost)
            if (mainWindow && !mainWindow.isDestroyed()) {
              await mainWindow.loadURL(hostInfo.entryUrl)
            }
          } catch (restartErr) {
            console.error('[apsis-desktop] Failed to restart Host:', restartErr)
            isQuitting = true
            app.quit()
          }
        } else {
          isQuitting = true
          app.quit()
        }
      })()
    })
  }

  attachHostNotificationMonitor(currentHost)
  attachHostAccountAuthMonitor(currentHost)
  attachUnexpectedExitMonitor(currentHost)

  const titlebarDescriptor = resolveDesktopTitlebarMode(process.platform)
  const windowChromeOptions = buildDesktopWindowChromeOptions(process.platform)

  // Global defense-in-depth WebContents guard (`D1-02`): every WebContents (main window and any
  // derived/child contents) receives strict `setWindowOpenHandler`, `will-navigate`, and `will-frame-navigate`.
  const openExternalSafely = (url: string): void => {
    void shell.openExternal(url).catch((err: unknown) => {
      console.warn('[apsis-desktop] Failed to open external URL in system browser:', err)
    })
  }
  const handleWebContentsCreated = (
    _event: Electron.Event,
    contents: Electron.WebContents,
  ): void => {
    attachDesktopWebContentsGuards(contents, {
      getHostOrigin: () => hostOrigin,
      openExternal: openExternalSafely,
    })
  }
  app.on('web-contents-created', handleWebContentsCreated)

  // macOS Dock icon click restores the tray-hidden main window (`D1-09`).
  const handleAppActivate = (): void => {
    if (isQuitting) return
    showAndFocusWindow()
  }
  app.on('activate', handleAppActivate)

  mainWindow = new BrowserWindow({
    title: resolveDesktopWindowTitle(app.getLocale(), flags.mode),
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    show: !flags.smoke,
    backgroundColor: DEFAULT_DESKTOP_WINDOW_BG_COLOR,
    icon: currentIcons.windowIcon,
    autoHideMenuBar: true,
    ...windowChromeOptions,
    webPreferences: {
      preload: resolvePreloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      zoomFactor: DEFAULT_DESKTOP_ZOOM_FACTOR,
    },
  })

  mainWindow.webContents.on('before-input-event', (event, input) => {
    const action = resolveZoomActionFromInput(input)
    if (!action || !mainWindow || mainWindow.isDestroyed()) return
    event.preventDefault()
    const nextZoomFactor = computeNextZoomFactor(
      mainWindow.webContents.getZoomFactor(),
      action,
    )
    mainWindow.webContents.setZoomFactor(nextZoomFactor)
  })

  const preloadErrors: string[] = []
  mainWindow.webContents.on('preload-error', (_event, preloadPath, error) => {
    const detail = `${preloadPath}: ${error instanceof Error ? error.message : String(error)}`
    preloadErrors.push(detail)
    console.error('[apsis-desktop] Preload error:', detail)
  })

  const isTrustedMainFrameSender = (
    event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent,
  ): boolean =>
    isTrustedMainFrameIpcSender({
      event,
      mainWindow,
      hostOrigin,
    })

  const observedThemeSources: Array<typeof nativeTheme.themeSource> = []
  const handleNativeThemeSet = (event: Electron.IpcMainEvent, rawSource: unknown): void => {
    if (!isTrustedMainFrameSender(event)) return
    if (
      typeof rawSource !== 'string' ||
      !VALID_NATIVE_THEME_SOURCES.has(rawSource as typeof nativeTheme.themeSource)
    ) {
      return
    }
    const nextSource = rawSource as typeof nativeTheme.themeSource
    nativeTheme.themeSource = nextSource
    if (flags.smoke) {
      observedThemeSources.push(nextSource)
    }
  }
  ipcMain.on(DESKTOP_NATIVE_THEME_CHANNEL, handleNativeThemeSet)

  const handleFlushStorage = (event: Electron.IpcMainEvent): void => {
    if (!isTrustedMainFrameSender(event)) return
    try {
      session.defaultSession.flushStorageData()
    } catch {
      // Ignore storage flush errors during teardown
    }
  }
  ipcMain.on(DESKTOP_FLUSH_STORAGE_CHANNEL, handleFlushStorage)

  const titlebarOverlayController = createDesktopTitleBarOverlayIpcHandler({
    platform: process.platform,
    isTrustedSender: (event) =>
      isTrustedMainFrameSender(event as Electron.IpcMainEvent),
    isWindowAvailable: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
    setTitleBarOverlay: (overlayOptions) => {
      if (!mainWindow || mainWindow.isDestroyed()) return
      mainWindow.setTitleBarOverlay(overlayOptions)
    },
    setBackgroundColor: (bgColor) => {
      if (!mainWindow || mainWindow.isDestroyed()) return
      mainWindow.setBackgroundColor(bgColor)
    },
    ...(windowChromeOptions.titleBarOverlay
      ? { initialOverlay: windowChromeOptions.titleBarOverlay }
      : {}),
    initialBackgroundColor: DEFAULT_DESKTOP_WINDOW_BG_COLOR,
  })
  const handleTitleBarOverlaySet = (event: Electron.IpcMainEvent, rawPayload: unknown): void => {
    titlebarOverlayController.handle(event, rawPayload)
  }
  ipcMain.on(DESKTOP_TITLEBAR_OVERLAY_CHANNEL, handleTitleBarOverlaySet)

  let htmlFullscreen = false
  const isMainWindowFullscreen = (): boolean => {
    if (!mainWindow || mainWindow.isDestroyed()) return false
    return Boolean(mainWindow.isFullScreen() || htmlFullscreen)
  }
  const broadcastFullscreenState = (): void => {
    if (
      !mainWindow ||
      mainWindow.isDestroyed() ||
      mainWindow.webContents.isDestroyed() ||
      mainWindow.webContents.isCrashed()
    ) {
      return
    }
    try {
      mainWindow.webContents.send(DESKTOP_FULLSCREEN_CHANGE_CHANNEL, isMainWindowFullscreen())
    } catch {
      // Ignore transient renderer teardown races
    }
  }
  mainWindow.on('enter-full-screen', () => {
    broadcastFullscreenState()
  })
  mainWindow.on('leave-full-screen', () => {
    broadcastFullscreenState()
  })
  mainWindow.on('enter-html-full-screen', () => {
    htmlFullscreen = true
    broadcastFullscreenState()
  })
  mainWindow.on('leave-html-full-screen', () => {
    htmlFullscreen = false
    broadcastFullscreenState()
  })
  ipcMain.handle(DESKTOP_FULLSCREEN_GET_CHANNEL, (event) => {
    if (!isTrustedMainFrameSender(event)) {
      throw new Error('Unauthorized IPC sender')
    }
    return isMainWindowFullscreen()
  })

  // Grant ONLY `local-fonts` and `clipboard-sanitized-write` from our exact trusted local `hostOrigin`
  // so `window.queryLocalFonts()` in Settings and `navigator.clipboard.write()` (Copy Session as Markdown) work cleanly.
  const permissionHandlers = createTrustedOriginPermissionHandlers({
    getHostOrigin: () => hostOrigin,
    getMainWebContents: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null),
  })
  session.defaultSession.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin, details) =>
      permissionHandlers.permissionCheckHandler(webContents, permission, requestingOrigin, details),
  )
  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      permissionHandlers.permissionRequestHandler(webContents, permission, callback, details)
    },
  )

  const hotkeyManager = createDesktopHotkeyManager({
    userDataDir: app.getPath('userData'),
    ...(flags.hotkeyFlag !== undefined ? { hotkeyFlag: flags.hotkeyFlag } : {}),
    disableHotkey: flags.disableHotkey,
    defaultHotkey: defaultDesktopHotkey,
    shortcutRegistrar: globalShortcut,
    onTrigger: () => toggleWindowVisibility(),
    warn: (message) => console.warn(message),
  })

  ipcMain.handle(DESKTOP_HOTKEY_GET_CHANNEL, (event) => {
    if (!isTrustedMainFrameSender(event)) {
      throw new Error('Unauthorized IPC sender')
    }
    return hotkeyManager.getState()
  })

  ipcMain.handle(DESKTOP_HOTKEY_SET_CHANNEL, (event, next: unknown) => {
    if (!isTrustedMainFrameSender(event)) {
      throw new Error('Unauthorized IPC sender')
    }
    return hotkeyManager.setHotkey(next)
  })

  ipcMain.handle(DESKTOP_HOTKEY_RESET_CHANNEL, (event) => {
    if (!isTrustedMainFrameSender(event)) {
      throw new Error('Unauthorized IPC sender')
    }
    return hotkeyManager.resetHotkey()
  })

  const directoryPickerHandler = createDesktopDirectoryPickerIpcHandler({
    isTrustedSender: (event) =>
      isTrustedMainFrameSender(event as Electron.IpcMainInvokeEvent),
    isWindowAvailable: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
    showOpenDialog: async (dialogOptions) => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        throw new Error('Main window is not available.')
      }
      const res = await dialog.showOpenDialog(mainWindow, {
        properties: [...dialogOptions.properties],
        ...(dialogOptions.title !== undefined ? { title: dialogOptions.title } : {}),
        ...(dialogOptions.defaultPath !== undefined ? { defaultPath: dialogOptions.defaultPath } : {}),
        ...(dialogOptions.buttonLabel !== undefined ? { buttonLabel: dialogOptions.buttonLabel } : {}),
      })
      return {
        canceled: res.canceled,
        filePaths: res.filePaths,
      }
    },
  })

  ipcMain.handle(DESKTOP_PICK_DIRECTORY_CHANNEL, (event, rawOptions: unknown) =>
    directoryPickerHandler.handle(event, rawOptions),
  )

  const filePickerHandler = createDesktopFilePickerIpcHandler({
    isTrustedSender: (event) =>
      isTrustedMainFrameSender(event as Electron.IpcMainInvokeEvent),
    isWindowAvailable: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
    showOpenDialog: async (dialogOptions) => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        throw new Error('Main window is not available.')
      }
      const res = await dialog.showOpenDialog(mainWindow, {
        properties: [...dialogOptions.properties],
        ...(dialogOptions.title !== undefined ? { title: dialogOptions.title } : {}),
        ...(dialogOptions.defaultPath !== undefined ? { defaultPath: dialogOptions.defaultPath } : {}),
        ...(dialogOptions.buttonLabel !== undefined ? { buttonLabel: dialogOptions.buttonLabel } : {}),
        ...(dialogOptions.filters !== undefined
          ? {
              filters: dialogOptions.filters.map(f => ({
                name: f.name,
                extensions: [...f.extensions],
              })),
            }
          : {}),
      })
      return {
        canceled: res.canceled,
        filePaths: res.filePaths,
      }
    },
  })

  ipcMain.handle(DESKTOP_PICK_FILE_CHANNEL, (event, rawOptions: unknown) =>
    filePickerHandler.handle(event, rawOptions),
  )

  const saveTextFileHandler = createDesktopSaveTextFileIpcHandler({
    isTrustedSender: (event) =>
      isTrustedMainFrameSender(event as Electron.IpcMainInvokeEvent),
    isWindowAvailable: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
    resolveDefaultDirectory: () => {
      try {
        return app.getPath('downloads')
      } catch {
        return ''
      }
    },
    showSaveDialog: async (dialogOptions) => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        throw new Error('Main window is not available.')
      }
      const res = await dialog.showSaveDialog(mainWindow, {
        defaultPath: dialogOptions.defaultPath,
        ...(dialogOptions.title !== undefined ? { title: dialogOptions.title } : {}),
        ...(dialogOptions.filters !== undefined
          ? {
              filters: dialogOptions.filters.map(f => ({
                name: f.name,
                extensions: [...f.extensions],
              })),
            }
          : {}),
      })
      return {
        canceled: res.canceled,
        filePath: res.filePath,
      }
    },
  })

  ipcMain.handle(DESKTOP_SAVE_TEXT_FILE_CHANNEL, (event, rawOptions: unknown) =>
    saveTextFileHandler.handle(event, rawOptions),
  )

  const writeClipboardTextHandler = createDesktopWriteClipboardIpcHandler({
    isTrustedSender: (event) =>
      isTrustedMainFrameSender(event as Electron.IpcMainInvokeEvent),
    writeText: (text) => {
      clipboard.writeText(text)
    },
  })

  ipcMain.handle(DESKTOP_WRITE_CLIPBOARD_TEXT_CHANNEL, (event, rawText: unknown) =>
    writeClipboardTextHandler(event, rawText),
  )

  ipcMain.handle(DESKTOP_CONSUME_NAV_CHANNEL, (event) => {
    if (!isTrustedMainFrameSender(event)) {
      throw new Error('Unauthorized IPC sender')
    }
    return navigationBridge.consumePending()
  })

  ipcMain.handle(DESKTOP_PEEK_NAV_CHANNEL, (event) => {
    if (!isTrustedMainFrameSender(event)) {
      throw new Error('Unauthorized IPC sender')
    }
    return navigationBridge.peekPending({ markReady: true })
  })

  ipcMain.handle(DESKTOP_ACK_NAV_CHANNEL, (event, id: unknown) => {
    if (!isTrustedMainFrameSender(event)) {
      throw new Error('Unauthorized IPC sender')
    }
    if (typeof id !== 'string') return false
    return navigationBridge.ackPending(id)
  })

  mainWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      navigationBridge.markRendererUnready()
    }
  })

  mainWindow.webContents.on('render-process-gone', () => {
    navigationBridge.markRendererUnready()
  })

  mainWindow.on('closed', () => {
    mainWindow = null
    navigationBridge.markRendererUnready()
  })

  // Attach strict window-open (always deny, opening safe external HTTP(S) in system browser),
  // top-level navigation, and child iframe navigation guards (`D1-02`).
  attachDesktopWebContentsGuards(mainWindow.webContents, {
    getHostOrigin: () => hostOrigin,
    openExternal: openExternalSafely,
  })

  // H10 Lifecycle Rule: closing the window hides to tray; full quit terminates everything cleanly
  mainWindow.on('close', (event) => {
    if (!isQuitting && !flags.quitOnClose && !flags.smoke) {
      event.preventDefault()
      mainWindow?.hide()
    }
  })

  mainWindow.on('hide', () => {
    try {
      session.defaultSession.flushStorageData()
    } catch {
      // Ignore storage flush errors during hide
    }
  })

  tray = new Tray(currentIcons.trayIcon)
  tray.setToolTip(`${strings.tooltip}${modeDisplaySuffix}`)
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: strings.openWindow, click: () => showAndFocusWindow() },
      { label: strings.toggleWindow, click: () => toggleWindowVisibility() },
      { type: 'separator' },
      {
        label: strings.quitApp,
        click: () => {
          isQuitting = true
          app.quit()
        },
      },
    ]),
  )
  tray.on('click', () => showAndFocusWindow())

  const handleSystemAppearanceUpdated = (): void => {
    if (isQuitting) return
    const nextAppearance = resolveDesktopSystemAppearance(nativeTheme, process.platform)
    if (nextAppearance === currentIcons.appearance) return
    const nextIcons = getIconBundleForAppearance(nextAppearance)
    currentIcons = nextIcons
    if (process.platform !== 'darwin' && mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.setIcon(nextIcons.windowIcon)
      } catch {
        // Ignore transient window teardown errors
      }
    }
    if (tray && !tray.isDestroyed()) {
      try {
        tray.setImage(nextIcons.trayIcon)
      } catch {
        // Ignore transient tray teardown errors
      }
    }
  }
  nativeTheme.on('updated', handleSystemAppearanceUpdated)

  let registeredHotkey = false
  if (!flags.smoke) {
    registeredHotkey = hotkeyManager.registerInitial()
  }

  let cleanupPromise: Promise<void> | null = null
  let cleanupFinished = false
  let closingForUpdate = false
  const handleTerminationSignal = (): void => {
    if (isQuitting) return
    isQuitting = true
    app.quit()
  }
  if (!flags.smoke) {
    process.on('SIGINT', handleTerminationSignal)
    process.on('SIGTERM', handleTerminationSignal)
  }

  const flushChromiumStorage = (): void => {
    try {
      session.defaultSession.flushStorageData()
    } catch {
      // Ignore storage flush errors if session is already torn down
    }
  }

  const closeMainWindowGracefully = async (allowForce = true): Promise<void> => {
    const win = mainWindow
    if (!win || win.isDestroyed()) return
    await new Promise<void>((resolveClosed, rejectClosed) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timeoutId)
        win.off('closed', done)
        if (!allowForce && !win.isDestroyed()) rejectClosed(new Error('Window did not close'))
        else resolveClosed()
      }
      const timeoutId = setTimeout(() => {
        if (allowForce && !win.isDestroyed()) {
          try {
            win.destroy()
          } catch {
            // Ignore destroy race
          }
        }
        done()
      }, allowForce ? 600 : 5_000)
      win.once('closed', done)
      try {
        win.close()
      } catch {
        done()
      }
    })
  }

  const performFullCleanup = (): Promise<void> => {
    cleanupPromise ??= (async () => {
      isQuitting = true
      process.off('SIGINT', handleTerminationSignal)
      process.off('SIGTERM', handleTerminationSignal)
      app.off('web-contents-created', handleWebContentsCreated)
      app.off('activate', handleAppActivate)
      // Flush & close the renderer window first so `pagehide`/`beforeunload` handlers and pending
      // `localStorage` commits reach Chromium's StorageService and flush to LevelDB before exit.
      flushChromiumStorage()
      await closeMainWindowGracefully()
      flushChromiumStorage()
      nativeTheme.off('updated', handleSystemAppearanceUpdated)
      ipcMain.removeListener(DESKTOP_NATIVE_THEME_CHANNEL, handleNativeThemeSet)
      ipcMain.removeListener(DESKTOP_FLUSH_STORAGE_CHANNEL, handleFlushStorage)
      ipcMain.removeListener(DESKTOP_TITLEBAR_OVERLAY_CHANNEL, handleTitleBarOverlaySet)
      ipcMain.removeHandler(DESKTOP_FULLSCREEN_GET_CHANNEL)
      ipcMain.removeHandler(DESKTOP_HOTKEY_GET_CHANNEL)
      ipcMain.removeHandler(DESKTOP_HOTKEY_SET_CHANNEL)
      ipcMain.removeHandler(DESKTOP_HOTKEY_RESET_CHANNEL)
      ipcMain.removeHandler(DESKTOP_PICK_DIRECTORY_CHANNEL)
      ipcMain.removeHandler(DESKTOP_PICK_FILE_CHANNEL)
      ipcMain.removeHandler(DESKTOP_SAVE_TEXT_FILE_CHANNEL)
      ipcMain.removeHandler(DESKTOP_WRITE_CLIPBOARD_TEXT_CHANNEL)
      ipcMain.removeHandler(DESKTOP_CONSUME_NAV_CHANNEL)
      ipcMain.removeHandler(DESKTOP_PEEK_NAV_CHANNEL)
      ipcMain.removeHandler(DESKTOP_ACK_NAV_CHANNEL)
      for (const name of Object.keys(updateHandlers)) ipcMain.removeHandler(UPDATE_CHANNEL + name)
      if (!closingForUpdate) updates.dispose()
      activeNotifications.clear(true)
      navigationBridge.clear()
      session.defaultSession.setPermissionCheckHandler(null)
      session.defaultSession.setPermissionRequestHandler(null)
      globalShortcut.unregisterAll()
      tray?.destroy()
      tray = null
      await currentHost.shutdown(closingForUpdate ? 30_000 : undefined)
      flushChromiumStorage()
      // Ephemeral userData cleanup also runs in `will-quit` / `process.once('exit')` after Chromium
      // releases LevelDB handles, plus stale-dir pruning on next startup (`D1-05`).
      cleanupFinished = true
    })()
    return cleanupPromise
  }

  const finishGracefulQuit = (): void => {
    // Re-trigger graceful `app.quit()` so Chromium finalizes StorageService/LevelDB shutdown
    // cleanly, with a hard fallback timer only if shutdown stalls.
    const forceExitTimer = setTimeout(() => {
      app.exit(0)
    }, 1500)
    forceExitTimer.unref()
    app.quit()
  }

  const handleBeforeQuit = (event: Electron.Event): void => {
    if (!cleanupFinished) {
      event.preventDefault()
      if (closingForUpdate) return
      void performFullCleanup().then(() => {
        finishGracefulQuit()
      })
    }
  }
  app.on('before-quit', handleBeforeQuit)

  const initialUpdatePrefs = readDesktopPrefs(app.getPath('userData'))
  const updates = recoveredUpdates ?? new DesktopUpdateCoordinator({
    isPackaged: app.isPackaged,
    mode: flags.mode,
    smoke: flags.smoke,
    currentVersion: app.getVersion(),
    autoCheck: initialUpdatePrefs.autoCheckUpdates,
    source: initialUpdatePrefs.updateSource,
    persist: enabled => patchDesktopPrefs(app.getPath('userData'), { autoCheckUpdates: enabled }),
    persistSource: source => patchDesktopPrefs(app.getPath('userData'), { updateSource: source }),
    check: source => checkDesktopUpdate({ source, locale: app.getLocale() }),
    notify: state => {
      try {
        if (!mainWindow || mainWindow.isDestroyed()) return
        const contents = mainWindow.webContents
        if (contents.isDestroyed() || contents.isCrashed() || !isTrustedOrigin(contents.mainFrame.url, hostOrigin)) return
        contents.mainFrame.send(UPDATE_CHANNEL + 'state', state)
      } catch {
        // A new main frame reads the current snapshot on mount.
      }
    },
  })

  const installUpdate = async (saved: unknown) => {
    let closed = false
    const state = await updates.install(saved === true, async () => {
      if (isQuitting || !mainWindow || mainWindow.isDestroyed()) throw new Error('Window unavailable')
      session.defaultSession.flushStorageData()
      closingForUpdate = true
      isQuitting = true
      try {
        await closeMainWindowGracefully(false)
      } catch (error) {
        closingForUpdate = false
        isQuitting = false
        throw error
      }
      closed = true
      await performFullCleanup()
      if (currentHost.child.exitCode !== 0) throw new Error('Host did not shut down cleanly')
      session.defaultSession.flushStorageData()
    })
    if (closed && state.status === 'install-error') {
      // The installer can fail after the renderer and Host are gone. Rebuild the shell
      // with the same coordinator and preferences, without a second lock.
      app.off('before-quit', handleBeforeQuit)
      isQuitting = false
      await bootstrapDesktop(updates)
    }
    return state
  }
  const updateHandlers = {
    get: () => updates.snapshot,
    check: () => updates.check(),
    auto: (enabled: unknown) => updates.setAutoCheck(enabled),
    source: (source: unknown) => updates.setUpdateSource(source),
    install: installUpdate,
    open: async () => {
      if (!['manual-download', 'install-error'].includes(updates.snapshot.status)) return false
      await shell.openExternal(updates.downloadUrl)
      return true
    },
  }
  for (const [name, handler] of Object.entries(updateHandlers)) {
    ipcMain.handle(UPDATE_CHANNEL + name, (event, value: unknown) => {
      if (!isTrustedMainFrameSender(event)) throw new Error('Unauthorized IPC sender')
      return handler(value)
    })
  }

  await mainWindow.loadURL(hostInfo.entryUrl)

  if (flags.smoke) {
    // Wait for initial client boot handoff (`[data-dsh-boot]` cleared) so late-mounting
    // theme presenters do not overwrite `data-ds-theme-source` mid-smoke check.
    const bootDeadline = Date.now() + 5000
    while (Date.now() < bootDeadline) {
      const stillBooting = Boolean(
        await mainWindow.webContents.executeJavaScript(
          "Boolean(document.querySelector('[data-dsh-boot]'))",
        ),
      )
      if (!stillBooting) break
      await new Promise(r => setTimeout(r, 50))
    }

    const waitForThemeSource = async (
      expected: typeof nativeTheme.themeSource,
      sinceIndex: number,
      timeoutMs = 1500,
    ): Promise<boolean> => {
      const matched = (): boolean =>
        nativeTheme.themeSource === expected ||
        observedThemeSources.slice(sinceIndex).includes(expected)
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (matched()) return true
        await new Promise(r => setTimeout(r, 25))
      }
      return matched()
    }

    const pageTitle = await mainWindow.webContents.executeJavaScript('document.title')
    const apsisUiMounted = await mainWindow.webContents.executeJavaScript(
      `Boolean(document.querySelector('[data-apsis-root-shell="active"] [data-apsis-slot="main"]') &&
        document.querySelector('style[data-apsis-style]'))`,
    )
    const hasDataPlatformAttr = Boolean(
      await mainWindow.webContents.executeJavaScript("document.documentElement.hasAttribute('data-platform')"),
    )
    const desktopTitlebarAttr = (await mainWindow.webContents.executeJavaScript(
      "document.documentElement.getAttribute('data-apsis-desktop-titlebar')",
    )) as string | null

    // Exercise preload -> IPC -> setTitleBarOverlay / setBackgroundColor allowlist roundtrip
    const waitForOverlayState = async (
      predicate: (state: ReturnType<typeof titlebarOverlayController.getState>) => boolean,
      timeoutMs = 1500,
    ): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (predicate(titlebarOverlayController.getState())) return true
        await new Promise(r => setTimeout(r, 25))
      }
      return predicate(titlebarOverlayController.getState())
    }

    await mainWindow.webContents.executeJavaScript(
      "window.apsisDesktop && window.apsisDesktop.setTitleBarOverlay({ color: '#00000000', symbolColor: '#ecebe6', backgroundColor: '#11203a' })",
    )
    const titlebarOverlayUpdated = await waitForOverlayState(
      state =>
        state.backgroundColor === '#11203a' &&
        (titlebarDescriptor.mode !== 'overlay' || state.overlay.symbolColor === '#ecebe6'),
    )
    await mainWindow.webContents.executeJavaScript(
      "window.apsisDesktop && window.apsisDesktop.setTitleBarOverlay({ color: 'javascript:alert(1)', symbolColor: 'not-a-color', backgroundColor: '#11203a88' })",
    )
    await new Promise(r => setTimeout(r, 60))
    const postInvalidOverlay = titlebarOverlayController.getState()
    const titlebarOverlayRejectedInvalid =
      postInvalidOverlay.backgroundColor !== '#11203a88' &&
      postInvalidOverlay.overlay.color !== 'javascript:alert(1)' &&
      postInvalidOverlay.overlay.symbolColor !== 'not-a-color'

    // Exercise preload MutationObserver -> IPC -> nativeTheme.themeSource allowlist roundtrip.
    // Track observed IPC transitions since each mutation because ApsisThemePresenter legitimately
    // re-enforces `'dark'` on `prefers-color-scheme` changes when OS appearance is dark.
    const darkCursor = observedThemeSources.length
    await mainWindow.webContents.executeJavaScript(
      "document.documentElement.setAttribute('data-ds-theme-source', 'dark')",
    )
    const nativeThemeMirroredDark = await waitForThemeSource('dark', darkCursor)

    const lightCursor = observedThemeSources.length
    await mainWindow.webContents.executeJavaScript(
      "document.documentElement.setAttribute('data-ds-theme-source', 'light')",
    )
    const nativeThemeMirroredLight = await waitForThemeSource('light', lightCursor)

    const invalidCursor = observedThemeSources.length
    await mainWindow.webContents.executeJavaScript(
      "document.documentElement.setAttribute('data-ds-theme-source', 'invalid-source')",
    )
    await new Promise(r => setTimeout(r, 80))
    const nativeThemeRejectedInvalid =
      observedThemeSources.length === invalidCursor && nativeTheme.themeSource === 'light'

    const systemCursor = observedThemeSources.length
    await mainWindow.webContents.executeJavaScript(
      "document.documentElement.setAttribute('data-ds-theme-source', 'system')",
    )
    const nativeThemeMirroredSystem = await waitForThemeSource('system', systemCursor)

    // Exercise `window.apsisDesktop` preload bridge + clipboard-sanitized-write permission verification
    const apsisDesktopProbe = (await mainWindow.webContents.executeJavaScript(`(async () => {
      const api = window.apsisDesktop;
      if (!api || typeof api.getGlobalHotkey !== 'function') return { exposed: false };
      const initial = await api.getGlobalHotkey();
      const updateState = await api.getUpdateState();
      const updateCheck = await api.checkForUpdates();
      const assets = await Promise.all([
        '/apsis-fonts/inter/inter-latin-400-normal.woff2',
        '/apsis-backdrops/city-night-rain.webp',
        '/apsis-brand/apsis-mark.png',
        '/apsis-artifact-runtimes/mermaid.min.js',
      ].map(async path => {
        const response = await fetch(path);
        return { path, status: response.status, type: response.headers.get('content-type'), bytes: (await response.arrayBuffer()).byteLength };
      }));
      const invalidRes = await api.setGlobalHotkey('');
      const invalidSaveRes = typeof api.saveTextFile === 'function'
        ? await api.saveTextFile({ content: 123 })
        : undefined;
      const invalidClipRes = typeof api.writeClipboardText === 'function'
        ? await api.writeClipboardText(123)
        : undefined;
      let clipboardWritePermState = 'unknown';
      try {
        if (navigator.permissions && typeof navigator.permissions.query === 'function') {
          const status = await navigator.permissions.query({ name: 'clipboard-write' });
          clipboardWritePermState = status.state;
        }
      } catch (e) {
        clipboardWritePermState = 'error:' + String(e && e.message ? e.message : e);
      }
      const peekedNav = typeof api.peekPendingNavigation === 'function'
        ? await api.peekPendingNavigation()
        : undefined;
      const ackMissing = typeof api.ackPendingNavigation === 'function'
        ? await api.ackPendingNavigation('nonexistent-id')
        : undefined;
      const pendingNav = typeof api.consumePendingNavigation === 'function'
        ? await api.consumePendingNavigation()
        : undefined;
      const initialFullscreen = typeof api.isFullscreen === 'function'
        ? await api.isFullscreen()
        : undefined;
      const smokePersistWrite = ${JSON.stringify(process.env.APSIS_SMOKE_PERSIST_WRITE ?? null)};
      const persistedAtlasPrefsBefore = window.localStorage.getItem('apsis.ui-shell.atlas3d.v1');
      if (typeof smokePersistWrite === 'string' && smokePersistWrite.length > 0) {
        window.localStorage.setItem('apsis.ui-shell.atlas3d.v1', smokePersistWrite);
        if (typeof api.flushStorage === 'function') {
          api.flushStorage();
        }
      }
      const persistedAtlasPrefsAfter = window.localStorage.getItem('apsis.ui-shell.atlas3d.v1');
      return {
        exposed: true,
        updateState,
        updateCheck,
        assets,
        platform: api.platform,
        titlebar: api.titlebar,
        hasSetTitleBarOverlay: typeof api.setTitleBarOverlay === 'function',
        hasIsFullscreen: typeof api.isFullscreen === 'function',
        hasOnFullscreenChange: typeof api.onFullscreenChange === 'function',
        hasFlushStorage: typeof api.flushStorage === 'function',
        persistedAtlasPrefsBefore,
        persistedAtlasPrefsAfter,
        initialFullscreen,
        initial,
        invalidRejected: invalidRes && invalidRes.ok === false && typeof invalidRes.error === 'string',
        hasPickDirectory: typeof api.pickDirectory === 'function',
        hasPickFile: typeof api.pickFile === 'function',
        hasSaveTextFile: typeof api.saveTextFile === 'function',
        hasWriteClipboardText: typeof api.writeClipboardText === 'function',
        invalidSaveRejected: invalidSaveRes && invalidSaveRes.ok === false,
        invalidClipRejected: invalidClipRes && invalidClipRes.ok === false,
        clipboardWritePermState,
        hasOnNavigateSession: typeof api.onNavigateSession === 'function',
        hasConsumePendingNavigation: typeof api.consumePendingNavigation === 'function',
        hasPeekPendingNavigation: typeof api.peekPendingNavigation === 'function',
        hasAckPendingNavigation: typeof api.ackPendingNavigation === 'function',
        initialPeekPendingNavigation: peekedNav,
        ackNonexistentReturnsFalse: ackMissing === false,
        initialPendingNavigation: pendingNav,
      };
    })()`)) as {
      exposed: boolean
      platform?: string
      titlebar?: { mode: string; height: number }
      hasSetTitleBarOverlay?: boolean
      hasIsFullscreen?: boolean
      hasOnFullscreenChange?: boolean
      hasFlushStorage?: boolean
      persistedAtlasPrefsBefore?: string | null
      persistedAtlasPrefsAfter?: string | null
      initialFullscreen?: boolean
      initial?: { hotkey: string | null; defaultHotkey: string | null; platform: string }
      invalidRejected?: boolean
      hasPickDirectory?: boolean
      hasPickFile?: boolean
      hasSaveTextFile?: boolean
      hasWriteClipboardText?: boolean
      invalidSaveRejected?: boolean
      invalidClipRejected?: boolean
      clipboardWritePermState?: string
      hasOnNavigateSession?: boolean
      hasConsumePendingNavigation?: boolean
      hasPeekPendingNavigation?: boolean
      hasAckPendingNavigation?: boolean
      initialPeekPendingNavigation?: unknown
      ackNonexistentReturnsFalse?: boolean
      initialPendingNavigation?: unknown
    }

    const oppositeAppearance: DesktopSystemAppearance =
      currentIcons.appearance === 'dark' ? 'light' : 'dark'
    const oppositeIcons = getIconBundleForAppearance(oppositeAppearance)
    const iconTelemetry = {
      variant: currentIcons.variant,
      appearance: currentIcons.appearance,
      usedFallback: currentIcons.usedFallback,
      windowIconEmpty: currentIcons.windowIcon.isEmpty(),
      notificationIconEmpty: currentIcons.notificationIcon.isEmpty(),
      trayIconSize: currentIcons.trayIcon.getSize(),
      trayScaleFactors: currentIcons.trayIcon.getScaleFactors(),
      oppositeVariant: oppositeIcons.variant,
      oppositeUsedFallback: oppositeIcons.usedFallback,
      oppositeWindowIconEmpty: oppositeIcons.windowIcon.isEmpty(),
      oppositeTrayIconEmpty: oppositeIcons.trayIcon.isEmpty(),
    }

    process.stdout.write(
      '__APSIS_DESKTOP_SMOKE__' +
        JSON.stringify({
          mode: flags.mode,
          isPackaged: app.isPackaged,
          hostRuntimeKind: currentHost.hostRuntimeKind,
          hostWorkerPath: currentHost.hostWorkerPath,
          bundledPnpmConfigured: hostInfo.bundledPnpmConfigured,
          appUserModelId,
          defaultHotkey: defaultDesktopHotkey,
          deepSeekDesktopPlatform: hostInfo.deepSeekDesktopPlatform ?? null,
          hostPid: hostInfo.pid,
          port: hostInfo.port,
          homeDir: hostInfo.homeDir,
          agentsHomeDir: hostInfo.agentsHomeDir,
          appName: app.getName(),
          userDataDir: app.getPath('userData'),
          zoomFactor: mainWindow.webContents.getZoomFactor(),
          trayActive: tray !== null,
          apsisUiMounted,
          iconTelemetry,
          registeredHotkey,
          pageTitle,
          preloadErrors,
          hasDataPlatformAttr,
          desktopTitlebarAttr,
          titlebarMode: titlebarDescriptor.mode,
          titlebarHeight: titlebarDescriptor.height,
          titlebarOverlayUpdated,
          titlebarOverlayRejectedInvalid,
          nativeThemeMirroredDark,
          nativeThemeMirroredLight,
          nativeThemeRejectedInvalid,
          nativeThemeMirroredSystem,
          apsisDesktopProbe,
        }) +
        '\n',
    )
    await performFullCleanup()
    finishGracefulQuit()
  }
}

void bootstrapDesktop()
