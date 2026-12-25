import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { resolveManagedHostWorkerLaunch } from '../src/desktop-bridge.js'

const requireFromDesktop = createRequire(import.meta.url)
const electronBinary = requireFromDesktop('electron') as string
const mainEntryJs = fileURLToPath(new URL('../lib/main.js', import.meta.url))
const workerLaunchPlan = resolveManagedHostWorkerLaunch()

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function removeDirWithRetry(targetDir: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      rmSync(targetDir, { recursive: true, force: true })
      return
    } catch {
      await new Promise(r => setTimeout(r, 150))
    }
  }
}

describe('Apsis Electron Desktop Shell End-to-End Lifecycle', () => {
  it(
    'launches managed Node Host over direct IPC, loads authenticated UI in BrowserWindow, mounts Tray, and exits cleanly without leaking temp dirs',
    async () => {
      const userDataDir = mkdtempSync(join(tmpdir(), 'apsis-desktop-test-userdata-'))
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        APSIS_NODE_BINARY: process.execPath,
        APSIS_USER_DATA_DIR: userDataDir,
      }
      delete childEnv.ELECTRON_RUN_AS_NODE

      try {
        const result = await new Promise<{
          mode?: string
          appUserModelId?: string
          defaultHotkey?: string | null
          deepSeekDesktopPlatform?: 'darwin' | 'win32' | 'linux' | null
          hostPid: number
          port: number
          homeDir: string
          agentsHomeDir: string
          appName?: string
          userDataDir?: string
          zoomFactor?: number
          trayActive: boolean
          iconTelemetry?: {
            variant: string
            appearance: string
            usedFallback: boolean
            windowIconEmpty: boolean
            notificationIconEmpty: boolean
            trayIconSize: { width: number; height: number }
            trayScaleFactors: number[]
            oppositeVariant: string
            oppositeUsedFallback: boolean
            oppositeWindowIconEmpty: boolean
            oppositeTrayIconEmpty: boolean
          }
          pageTitle: string
          preloadErrors: string[]
          hasDataPlatformAttr: boolean
          desktopTitlebarAttr?: string | null
          titlebarMode?: string
          titlebarHeight?: number
          titlebarOverlayUpdated?: boolean
          titlebarOverlayRejectedInvalid?: boolean
          nativeThemeMirroredDark: boolean
          nativeThemeMirroredLight: boolean
          nativeThemeRejectedInvalid: boolean
          nativeThemeMirroredSystem: boolean
          apsisDesktopProbe?: {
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
        }>((resolve, reject) => {
          const child = spawn(
            electronBinary,
            [mainEntryJs, '--mode=clean', '--smoke'],
            {
              env: childEnv,
              stdio: ['ignore', 'pipe', 'pipe'],
              windowsHide: true,
            },
          )

          let stdout = ''
          let stderr = ''
          child.stdout.setEncoding('utf8')
          child.stderr.setEncoding('utf8')
          child.stdout.on('data', (chunk: string) => {
            stdout += chunk
          })
          child.stderr.on('data', (chunk: string) => {
            stderr += chunk
          })

          child.on('error', reject)
          child.on('close', (code) => {
            const marker = '__APSIS_DESKTOP_SMOKE__'
            const idx = stdout.indexOf(marker)
            if (code !== 0 || idx === -1) {
              reject(
                new Error(`Desktop smoke failed (exit=${String(code)}):\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`),
              )
              return
            }
            // Ensure the one-time auth token was NOT leaked to worker stdout
            const nonMarkerStdout = stdout.slice(0, idx)
            expect(nonMarkerStdout).not.toContain('token=')

            const jsonLine = stdout.slice(idx + marker.length).split(/\r?\n/)[0] ?? '{}'
            resolve(JSON.parse(jsonLine))
          })
        })

        const expectedDesktopPlatform =
          process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux'
            ? process.platform
            : null

        expect(result.mode).toBe('clean')
        expect(result.appUserModelId).toBe('com.apsis.desktop.clean')
        expect(result.defaultHotkey).toBeNull()
        expect(result.deepSeekDesktopPlatform).toBe(expectedDesktopPlatform)
        expect(result.port).toBeGreaterThan(0)
        expect(result.appName).toBe('Apsis')
        expect(result.userDataDir).toBe(resolve(userDataDir))
        expect(result.zoomFactor).toBe(1)
        expect(result.trayActive).toBe(true)
        expect(result.iconTelemetry?.usedFallback).toBe(false)
        expect(result.iconTelemetry?.windowIconEmpty).toBe(false)
        expect(result.iconTelemetry?.notificationIconEmpty).toBe(false)
        expect(result.iconTelemetry?.trayIconSize).toEqual({ width: 16, height: 16 })
        expect(result.iconTelemetry?.trayScaleFactors).toEqual(
          process.platform === 'darwin' ? [1, 2] : [1, 1.5, 2],
        )
        expect(result.iconTelemetry?.oppositeUsedFallback).toBe(false)
        expect(result.iconTelemetry?.oppositeWindowIconEmpty).toBe(false)
        expect(result.iconTelemetry?.oppositeTrayIconEmpty).toBe(false)
        expect(result.hostPid).toBeGreaterThan(0)
        expect(result.agentsHomeDir).toBe(join(result.homeDir, '.agents'))
        expect(result.preloadErrors).toEqual([])
        expect(result.hasDataPlatformAttr).toBe(false)
        const expectedTitlebarMode =
          process.platform === 'win32' || process.platform === 'linux'
            ? 'overlay'
            : process.platform === 'darwin'
              ? 'inset'
              : 'native'
        expect(result.titlebarMode).toBe(expectedTitlebarMode)
        expect(result.titlebarHeight).toBe(expectedTitlebarMode === 'native' ? 0 : 36)
        expect(result.desktopTitlebarAttr).toBe(
          expectedTitlebarMode === 'native' ? null : expectedTitlebarMode,
        )
        expect(result.titlebarOverlayUpdated).toBe(true)
        expect(result.titlebarOverlayRejectedInvalid).toBe(true)
        expect(result.nativeThemeMirroredDark).toBe(true)
        expect(result.nativeThemeMirroredLight).toBe(true)
        expect(result.nativeThemeRejectedInvalid).toBe(true)
        expect(result.nativeThemeMirroredSystem).toBe(true)
        expect(result.apsisDesktopProbe?.exposed).toBe(true)
        expect(result.apsisDesktopProbe?.platform).toBe(process.platform)
        expect(result.apsisDesktopProbe?.titlebar).toEqual({
          mode: expectedTitlebarMode,
          height: expectedTitlebarMode === 'native' ? 0 : 36,
        })
        expect(result.apsisDesktopProbe?.hasSetTitleBarOverlay).toBe(true)
        expect(result.apsisDesktopProbe?.hasIsFullscreen).toBe(true)
        expect(result.apsisDesktopProbe?.hasOnFullscreenChange).toBe(true)
        expect(result.apsisDesktopProbe?.hasFlushStorage).toBe(true)
        expect(result.apsisDesktopProbe?.initialFullscreen).toBe(false)
        expect(result.apsisDesktopProbe?.initial?.defaultHotkey).toBeNull()
        expect(result.apsisDesktopProbe?.initial?.hotkey).toBeNull()
        expect(result.apsisDesktopProbe?.initial?.platform).toBe(process.platform)
        expect(result.apsisDesktopProbe?.invalidRejected).toBe(true)
        expect(result.apsisDesktopProbe?.hasPickDirectory).toBe(true)
        expect(result.apsisDesktopProbe?.hasSaveTextFile).toBe(true)
        expect(result.apsisDesktopProbe?.hasWriteClipboardText).toBe(true)
        expect(result.apsisDesktopProbe?.invalidSaveRejected).toBe(true)
        expect(result.apsisDesktopProbe?.invalidClipRejected).toBe(true)
        expect(result.apsisDesktopProbe?.clipboardWritePermState).toBe('granted')
        expect(result.apsisDesktopProbe?.hasOnNavigateSession).toBe(true)
        expect(result.apsisDesktopProbe?.hasConsumePendingNavigation).toBe(true)
        expect(result.apsisDesktopProbe?.hasPeekPendingNavigation).toBe(true)
        expect(result.apsisDesktopProbe?.hasAckPendingNavigation).toBe(true)
        expect(result.apsisDesktopProbe?.initialPeekPendingNavigation).toBeNull()
        expect(result.apsisDesktopProbe?.ackNonexistentReturnsFalse).toBe(true)
        expect(result.apsisDesktopProbe?.initialPendingNavigation).toBeNull()

        // Allow brief OS handle teardown and assert zero zombie Host process remains
        await new Promise(r => setTimeout(r, 250))
        expect(isPidAlive(result.hostPid)).toBe(false)
        expect(existsSync(result.homeDir)).toBe(false)
      } finally {
        await removeDirWithRetry(userDataDir)
      }
      expect(existsSync(userDataDir)).toBe(false)
    },
    90_000,
  )

  it(
    'self-terminates the managed Host worker immediately upon abrupt IPC disconnect (parent crash simulation)',
    async () => {
      const childEnv: NodeJS.ProcessEnv = { ...process.env }
      delete childEnv.ELECTRON_RUN_AS_NODE

      // Prefer compiled `@apsis-ai/host/ipc-worker` (`lib/ipc-worker.js`) directly on system Node (D1-07)
      expect(workerLaunchPlan.usesTsx).toBe(false)
      const child = spawn(
        process.execPath,
        [...workerLaunchPlan.execArgs, '--mode', 'clean', '--port', '0'],
        {
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          windowsHide: true,
        },
      )

      const readyInfo = await new Promise<{ pid: number; homeDir: string }>((resolve, reject) => {
        child.on('message', (msg: unknown) => {
          if (typeof msg === 'object' && msg !== null && (msg as { type?: string }).type === 'ready') {
            resolve(msg as { pid: number; homeDir: string })
          } else if (typeof msg === 'object' && msg !== null && (msg as { type?: string }).type === 'fatal') {
            reject(new Error(String((msg as { message?: string }).message)))
          }
        })
        child.once('exit', (code, signal) => {
          reject(new Error(`Worker exited before ready (code=${String(code)}, signal=${String(signal)})`))
        })
      })

      // Direct `--import tsx` ensures child.pid IS the real Host PID (no tsx/cli middleman process)
      expect(readyInfo.pid).toBe(child.pid)
      expect(isPidAlive(readyInfo.pid)).toBe(true)

      // Simulate sudden Electron parent crash by severing the IPC channel without sending { type: 'shutdown' }
      child.disconnect()

      const deadline = Date.now() + 6000
      while (isPidAlive(readyInfo.pid) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 100))
      }

      expect(isPidAlive(readyInfo.pid)).toBe(false)
      await new Promise(r => setTimeout(r, 200))
      expect(existsSync(readyInfo.homeDir)).toBe(false)
    },
    60_000,
  )

  it(
    'runs isolated prod and dev Desktop instances concurrently on the same machine with distinct AUMID, userData, ports, hotkeys, and desktopPlatform (P0-3)',
    async () => {
      const prodHomeDir = mkdtempSync(join(tmpdir(), 'apsis-desktop-dual-prod-home-'))
      const devHomeDir = mkdtempSync(join(tmpdir(), 'apsis-desktop-dual-dev-home-'))
      const prodUserDataDir = mkdtempSync(join(tmpdir(), 'apsis-desktop-dual-prod-ud-'))
      const devUserDataDir = mkdtempSync(join(tmpdir(), 'apsis-desktop-dual-dev-ud-'))

      interface SmokePayload {
        mode: string
        appUserModelId: string
        defaultHotkey: string
        deepSeekDesktopPlatform: 'darwin' | 'win32' | 'linux' | null
        hostPid: number
        port: number
        homeDir: string
        userDataDir: string
        preloadErrors: string[]
        apsisDesktopProbe?: {
          exposed: boolean
          initial?: { defaultHotkey: string }
        }
      }

      const runSmokeInstance = (
        mode: 'prod' | 'dev',
        homeDir: string,
        userDataDir: string,
      ): Promise<SmokePayload> =>
        new Promise((resolveRun, rejectRun) => {
          const childEnv: NodeJS.ProcessEnv = {
            ...process.env,
            APSIS_NODE_BINARY: process.execPath,
            APSIS_ISOLATE_AGENTS: '1',
          }
          delete childEnv.ELECTRON_RUN_AS_NODE

          const child = spawn(
            electronBinary,
            [
              mainEntryJs,
              '--mode',
              mode,
              '--home',
              homeDir,
              '--user-data-dir',
              userDataDir,
              '--smoke',
            ],
            {
              env: childEnv,
              stdio: ['ignore', 'pipe', 'pipe'],
              windowsHide: true,
            },
          )

          let stdout = ''
          let stderr = ''
          child.stdout.setEncoding('utf8')
          child.stderr.setEncoding('utf8')
          child.stdout.on('data', (chunk: string) => {
            stdout += chunk
          })
          child.stderr.on('data', (chunk: string) => {
            stderr += chunk
          })
          child.on('error', rejectRun)
          child.on('close', (code) => {
            const marker = '__APSIS_DESKTOP_SMOKE__'
            const idx = stdout.indexOf(marker)
            if (code !== 0 || idx === -1) {
              rejectRun(
                new Error(
                  `Desktop ${mode} smoke failed (exit=${String(code)}):\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
                ),
              )
              return
            }
            const jsonLine = stdout.slice(idx + marker.length).split(/\r?\n/)[0] ?? '{}'
            resolveRun(JSON.parse(jsonLine) as SmokePayload)
          })
        })

      try {
        const [prodRes, devRes] = await Promise.all([
          runSmokeInstance('prod', prodHomeDir, prodUserDataDir),
          runSmokeInstance('dev', devHomeDir, devUserDataDir),
        ])

        const expectedDesktopPlatform =
          process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux'
            ? process.platform
            : null

        expect(prodRes.mode).toBe('prod')
        expect(prodRes.appUserModelId).toBe('com.apsis.desktop')
        expect(prodRes.defaultHotkey).toBe('Alt+Shift+S')
        expect(prodRes.apsisDesktopProbe?.initial?.defaultHotkey).toBe('Alt+Shift+S')
        expect(prodRes.deepSeekDesktopPlatform).toBe(expectedDesktopPlatform)
        expect(prodRes.homeDir).toBe(resolve(prodHomeDir))
        expect(prodRes.userDataDir).toBe(resolve(prodUserDataDir))
        expect(prodRes.preloadErrors).toEqual([])

        expect(devRes.mode).toBe('dev')
        expect(devRes.appUserModelId).toBe('com.apsis.desktop.dev')
        expect(devRes.defaultHotkey).toBe('Alt+Shift+D')
        expect(devRes.apsisDesktopProbe?.initial?.defaultHotkey).toBe('Alt+Shift+D')
        expect(devRes.deepSeekDesktopPlatform).toBe(expectedDesktopPlatform)
        expect(devRes.homeDir).toBe(resolve(devHomeDir))
        expect(devRes.userDataDir).toBe(resolve(devUserDataDir))
        expect(devRes.preloadErrors).toEqual([])

        // Zero port / process / data collision between concurrent prod & dev instances
        expect(prodRes.port).toBeGreaterThan(0)
        expect(devRes.port).toBeGreaterThan(0)
        expect(prodRes.port).not.toBe(devRes.port)
        expect(prodRes.hostPid).not.toBe(devRes.hostPid)

        await new Promise(r => setTimeout(r, 250))
        expect(isPidAlive(prodRes.hostPid)).toBe(false)
        expect(isPidAlive(devRes.hostPid)).toBe(false)
      } finally {
        await Promise.all([
          removeDirWithRetry(prodHomeDir),
          removeDirWithRetry(devHomeDir),
          removeDirWithRetry(prodUserDataDir),
          removeDirWithRetry(devUserDataDir),
        ])
      }
    },
    120_000,
  )

  it(
    'flushes localStorage to Chromium LevelDB before immediate quit so floating window preferredWindowSize survives full Desktop restart',
    async () => {
      const homeDir = mkdtempSync(join(tmpdir(), 'apsis-desktop-persist-home-'))
      const userDataDir = mkdtempSync(join(tmpdir(), 'apsis-desktop-persist-ud-'))

      const freePort = await new Promise<number>((resolvePort, rejectPort) => {
        const srv = createServer()
        srv.unref()
        srv.on('error', rejectPort)
        srv.listen(0, '127.0.0.1', () => {
          const addr = srv.address()
          const port = typeof addr === 'object' && addr ? addr.port : 0
          srv.close((closeErr) => {
            if (closeErr) rejectPort(closeErr)
            else resolvePort(port)
          })
        })
      })

      const expectedPayload = JSON.stringify({
        version: 1,
        lens: 'partner',
        kuiperDepth: 48,
        starStyle: 'volumetric',
        preferredWindowSize: { w: 940, h: 780 },
      })

      interface PersistSmokePayload {
        hostPid: number
        port: number
        preloadErrors: string[]
        apsisDesktopProbe?: {
          hasFlushStorage?: boolean
          persistedAtlasPrefsBefore?: string | null
          persistedAtlasPrefsAfter?: string | null
        }
      }

      const runPersistSmoke = (writePayload?: string): Promise<PersistSmokePayload> =>
        new Promise((resolveRun, rejectRun) => {
          const childEnv: NodeJS.ProcessEnv = {
            ...process.env,
            APSIS_NODE_BINARY: process.execPath,
            APSIS_ISOLATE_AGENTS: '1',
          }
          delete childEnv.ELECTRON_RUN_AS_NODE
          if (writePayload !== undefined) {
            childEnv.APSIS_SMOKE_PERSIST_WRITE = writePayload
          } else {
            delete childEnv.APSIS_SMOKE_PERSIST_WRITE
          }

          const child = spawn(
            electronBinary,
            [
              mainEntryJs,
              '--mode',
              'dev',
              '--port',
              String(freePort),
              '--home',
              homeDir,
              '--user-data-dir',
              userDataDir,
              '--smoke',
            ],
            {
              env: childEnv,
              stdio: ['ignore', 'pipe', 'pipe'],
              windowsHide: true,
            },
          )

          let stdout = ''
          let stderr = ''
          child.stdout.setEncoding('utf8')
          child.stderr.setEncoding('utf8')
          child.stdout.on('data', (chunk: string) => {
            stdout += chunk
          })
          child.stderr.on('data', (chunk: string) => {
            stderr += chunk
          })
          child.on('error', rejectRun)
          child.on('close', (code) => {
            const marker = '__APSIS_DESKTOP_SMOKE__'
            const idx = stdout.indexOf(marker)
            if (code !== 0 || idx === -1) {
              rejectRun(
                new Error(
                  `Desktop persist smoke failed (exit=${String(code)}):\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
                ),
              )
              return
            }
            const jsonLine = stdout.slice(idx + marker.length).split(/\r?\n/)[0] ?? '{}'
            resolveRun(JSON.parse(jsonLine) as PersistSmokePayload)
          })
        })

      try {
        // Launch #1: write preferredWindowSize, call flushStorage(), and quit immediately (<100ms)
        const first = await runPersistSmoke(expectedPayload)
        expect(first.port).toBe(freePort)
        expect(first.preloadErrors).toEqual([])
        expect(first.apsisDesktopProbe?.hasFlushStorage).toBe(true)
        expect(first.apsisDesktopProbe?.persistedAtlasPrefsAfter).toBe(expectedPayload)

        await new Promise(r => setTimeout(r, 250))
        expect(isPidAlive(first.hostPid)).toBe(false)

        // Launch #2: cold restart against the same origin + userDataDir; localStorage must survive
        const second = await runPersistSmoke()
        expect(second.port).toBe(freePort)
        expect(second.preloadErrors).toEqual([])
        expect(second.apsisDesktopProbe?.persistedAtlasPrefsBefore).toBe(expectedPayload)

        await new Promise(r => setTimeout(r, 250))
        expect(isPidAlive(second.hostPid)).toBe(false)
      } finally {
        await Promise.all([
          removeDirWithRetry(homeDir),
          removeDirWithRetry(userDataDir),
        ])
      }
    },
    120_000,
  )
})
