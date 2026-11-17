import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, globalShortcut, Menu, nativeImage, shell, Tray } from 'electron'
import { createApsisOrbitIconPng } from './icon.js'

interface DesktopFlags {
  readonly mode: 'dev' | 'clean' | 'custom'
  readonly home?: string
  readonly hotkey: string
  readonly disableHotkey: boolean
  readonly quitOnClose: boolean
  readonly smoke: boolean
}

interface HostReadyPayload {
  readonly type: 'ready'
  readonly pid: number
  readonly homeDir: string
  readonly profileDir: string
  readonly port: number
  readonly url: string
  readonly entryUrl: string
}

function parseDesktopFlags(argv: readonly string[]): DesktopFlags {
  let mode: 'dev' | 'clean' | 'custom' = 'dev'
  let home: string | undefined
  let hotkey = 'CommandOrControl+Shift+Space'
  let disableHotkey = false
  let quitOnClose = false
  let smoke = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--mode' && argv[i + 1]) {
      const next = argv[++i]
      if (next === 'dev' || next === 'clean' || next === 'custom') mode = next
    } else if (arg === '--home' && argv[i + 1]) {
      home = argv[++i]
    } else if (arg === '--hotkey' && argv[i + 1]) {
      hotkey = argv[++i]!
    } else if (arg === '--no-hotkey') {
      disableHotkey = true
    } else if (arg === '--quit-on-close') {
      quitOnClose = true
    } else if (arg === '--smoke') {
      smoke = true
    }
  }

  return { mode, home, hotkey, disableHotkey, quitOnClose, smoke }
}

const flags = parseDesktopFlags(process.argv.slice(2))

const ephemeralUserDataDir = flags.smoke
  ? mkdtempSync(join(tmpdir(), 'apsis-electron-userdata-'))
  : undefined

if (ephemeralUserDataDir !== undefined) {
  app.setPath('userData', ephemeralUserDataDir)
  app.disableHardwareAcceleration()
}

const i18n = {
  zh: {
    openWindow: '打开 Apsis · 星回',
    toggleWindow: '显示 / 隐藏窗口',
    quitApp: '完全退出',
    tooltip: 'Apsis · 星回',
  },
  en: {
    openWindow: 'Open Apsis',
    toggleWindow: 'Show / Hide Window',
    quitApp: 'Quit Apsis',
    tooltip: 'Apsis',
  },
} as const

function resolveSystemNodeBinary(): string {
  return process.env.APSIS_NODE_BINARY ?? 'node'
}

function spawnManagedHost(desktopFlags: DesktopFlags): {
  child: ChildProcess
  ready: Promise<HostReadyPayload>
  shutdown(): Promise<void>
} {
  const requireFromDesktop = createRequire(import.meta.url)
  const workerScriptPath = fileURLToPath(new URL('../../host/src/ipc-worker.ts', import.meta.url))
  const tsxCliPath = requireFromDesktop.resolve('tsx/cli')

  const childArgs = [tsxCliPath, workerScriptPath, '--mode', desktopFlags.mode, '--port', '0']
  if (desktopFlags.home !== undefined) {
    childArgs.push('--home', desktopFlags.home)
  }

  const childEnv = { ...process.env }
  delete childEnv.ELECTRON_RUN_AS_NODE

  const child = spawn(resolveSystemNodeBinary(), childArgs, {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })

  child.stdout?.on('data', (chunk: Buffer) => {
    process.stdout.write(chunk)
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    process.stderr.write(chunk)
  })

  const ready = new Promise<HostReadyPayload>((resolve, reject) => {
    const onMessage = (msg: unknown) => {
      if (typeof msg !== 'object' || msg === null || !('type' in msg)) return
      const typed = msg as { type: string; message?: string }
      if (typed.type === 'ready') {
        cleanup()
        resolve(msg as HostReadyPayload)
      } else if (typed.type === 'fatal') {
        cleanup()
        reject(new Error(typed.message ?? 'Host process reported fatal error'))
      }
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup()
      reject(new Error(`Host process exited prematurely (code=${String(code)}, signal=${String(signal)})`))
    }
    const cleanup = () => {
      child.off('message', onMessage)
      child.off('exit', onExit)
    }
    child.on('message', onMessage)
    child.on('exit', onExit)
  })

  let shutdownPromise: Promise<void> | undefined
  const shutdown = (): Promise<void> => {
    shutdownPromise ??= new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.killed) {
        resolve()
        return
      }
      const forceKillTimer = setTimeout(() => {
        if (child.exitCode === null) {
          child.kill('SIGKILL')
        }
        resolve()
      }, 4000)

      child.once('exit', () => {
        clearTimeout(forceKillTimer)
        resolve()
      })

      if (child.connected) {
        child.send({ type: 'shutdown' })
      } else {
        child.kill('SIGTERM')
      }
    })
    return shutdownPromise
  }

  return { child, ready, shutdown }
}

let mainWindow: BrowserWindow | null = null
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

async function bootstrapDesktop(): Promise<void> {
  if (!flags.smoke) {
    const gotLock = app.requestSingleInstanceLock()
    if (!gotLock) {
      app.quit()
      return
    }
    app.on('second-instance', () => {
      showAndFocusWindow()
    })
  }

  await app.whenReady()

  const localeKey = app.getLocale().toLowerCase().startsWith('zh') ? 'zh' : 'en'
  const strings = i18n[localeKey]
  const iconImage = nativeImage.createFromBuffer(createApsisOrbitIconPng(32))

  const managedHost = spawnManagedHost(flags)
  let hostInfo: HostReadyPayload
  try {
    hostInfo = await managedHost.ready
  } catch (error) {
    console.error('[apsis-desktop] Failed to start managed Host:', error)
    await managedHost.shutdown()
    app.exit(1)
    return
  }

  const hostOrigin = new URL(hostInfo.url).origin

  mainWindow = new BrowserWindow({
    title: 'Apsis · 星回',
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    show: !flags.smoke,
    backgroundColor: '#111318',
    icon: iconImage,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  // External links open in system default browser instead of hijacking the app window
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      if (new URL(url).origin !== hostOrigin) {
        void shell.openExternal(url)
        return { action: 'deny' }
      }
    } catch {
      return { action: 'deny' }
    }
    return { action: 'allow' }
  })

  // H10 Lifecycle Rule: closing the window hides to tray; full quit terminates everything cleanly
  mainWindow.on('close', (event) => {
    if (!isQuitting && !flags.quitOnClose && !flags.smoke) {
      event.preventDefault()
      mainWindow?.hide()
    }
  })

  tray = new Tray(iconImage.resize({ width: 16, height: 16 }))
  tray.setToolTip(strings.tooltip)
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

  let registeredHotkey = false
  if (!flags.disableHotkey && !flags.smoke) {
    try {
      registeredHotkey = globalShortcut.register(flags.hotkey, () => {
        toggleWindowVisibility()
      })
    } catch {
      registeredHotkey = false
    }
  }

  let cleanedUp = false
  const performFullCleanup = async (): Promise<void> => {
    if (cleanedUp) return
    cleanedUp = true
    isQuitting = true
    globalShortcut.unregisterAll()
    tray?.destroy()
    tray = null
    await managedHost.shutdown()
    if (ephemeralUserDataDir !== undefined) {
      try {
        rmSync(ephemeralUserDataDir, { recursive: true, force: true })
      } catch {
        // Ignore locked Chromium cache files during exit
      }
    }
  }

  app.on('before-quit', (event) => {
    if (!cleanedUp) {
      event.preventDefault()
      void performFullCleanup().then(() => {
        app.exit(0)
      })
    }
  })

  await mainWindow.loadURL(hostInfo.entryUrl)

  if (flags.smoke) {
    const pageTitle = await mainWindow.webContents.executeJavaScript('document.title')
    process.stdout.write(
      '__APSIS_DESKTOP_SMOKE__' +
        JSON.stringify({
          hostPid: hostInfo.pid,
          port: hostInfo.port,
          homeDir: hostInfo.homeDir,
          trayActive: tray !== null,
          registeredHotkey,
          pageTitle,
        }) +
        '\n',
    )
    await performFullCleanup()
    app.exit(0)
  }
}

void bootstrapDesktop()
