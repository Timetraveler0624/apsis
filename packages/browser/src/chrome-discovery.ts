/**
 * Cross-platform Chrome / Edge / Brave executable discovery, isolated persistent profile setup,
 * lazy launch over CDP (`--remote-debugging-port=0`), and orphan-safe process-tree termination
 * (guarding Windows Edge/Chrome launcher stub exits + stale DevToolsActivePort files).
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { BrowserViewport } from './types.js'

export interface DiscoveredBrowserExecutable {
  readonly executablePath: string
  readonly label: string
}

export interface DiscoverBrowserOptions {
  readonly overridePath?: string
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly homeDir?: string
  readonly exists?: (filePath: string) => boolean
  readonly which?: (command: string) => string | null
}

export interface LaunchManagedBrowserOptions {
  readonly executablePath: string
  readonly executableLabel: string
  readonly profileDir: string
  readonly headless: boolean
  readonly viewport: BrowserViewport
  readonly startupTimeoutMs?: number
  readonly signal?: AbortSignal
  readonly spawnFn?: typeof spawn
  readonly platform?: NodeJS.Platform
  readonly now?: () => number
}

export interface ManagedBrowserProcess {
  readonly child: ChildProcess
  readonly wsUrl: string
  readonly executablePath: string
  readonly executableLabel: string
  readonly profileDir: string
  readonly headless: boolean
}

export class BrowserDiscoveryError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'BrowserDiscoveryError'
    this.code = code
  }
}

export function resolveBrowserProfileDir(dshHomeDir: string): string {
  return join(resolve(dshHomeDir), 'browser-profile')
}

export function resolveBrowserDownloadsDir(dshHomeDir: string): string {
  return join(resolve(dshHomeDir), 'browser-downloads')
}

export function resolveBrowserScreenshotsDir(dshHomeDir: string): string {
  return join(resolveBrowserProfileDir(dshHomeDir), 'screenshots')
}

function inferExecutableLabel(filePath: string): string {
  const lower = basename(filePath).toLowerCase()
  if (lower.includes('edge') || lower.includes('msedge')) return 'Microsoft Edge'
  if (lower.includes('brave')) return 'Brave'
  if (lower.includes('chromium')) return 'Chromium'
  if (lower.includes('chrome')) return 'Google Chrome'
  return basename(filePath)
}

function defaultWhich(command: string, platform: NodeJS.Platform): string | null {
  try {
    const tool = platform === 'win32' ? 'where' : 'which'
    const res = spawnSync(tool, [command], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    })
    if (res.status !== 0 || !res.stdout) return null
    const firstLine = res.stdout
      .split(/\r?\n/)
      .map(s => s.trim())
      .find(Boolean)
    return firstLine || null
  } catch {
    return null
  }
}

interface CandidatePath {
  readonly path: string
  readonly label: string
}

function buildPlatformCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string,
): readonly CandidatePath[] {
  if (platform === 'win32') {
    const programFiles = env.PROGRAMFILES || 'C:\\Program Files'
    const programFilesX86 = env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)'
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    return [
      { path: join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'), label: 'Google Chrome' },
      { path: join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'), label: 'Google Chrome' },
      { path: join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'), label: 'Google Chrome' },
      { path: join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), label: 'Microsoft Edge' },
      { path: join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), label: 'Microsoft Edge' },
      { path: join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), label: 'Microsoft Edge' },
      { path: join(programFiles, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'), label: 'Brave' },
      { path: join(programFilesX86, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'), label: 'Brave' },
      { path: join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'), label: 'Brave' },
    ]
  }

  if (platform === 'darwin') {
    return [
      { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', label: 'Google Chrome' },
      { path: join(home, 'Applications', 'Google Chrome.app', 'Contents/MacOS', 'Google Chrome'), label: 'Google Chrome' },
      { path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', label: 'Microsoft Edge' },
      { path: join(home, 'Applications', 'Microsoft Edge.app', 'Contents/MacOS', 'Microsoft Edge'), label: 'Microsoft Edge' },
      { path: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', label: 'Brave' },
      { path: join(home, 'Applications', 'Brave Browser.app', 'Contents/MacOS', 'Brave Browser'), label: 'Brave' },
      { path: '/Applications/Chromium.app/Contents/MacOS/Chromium', label: 'Chromium' },
    ]
  }

  return [
    { path: '/usr/bin/google-chrome', label: 'Google Chrome' },
    { path: '/usr/bin/google-chrome-stable', label: 'Google Chrome' },
    { path: '/usr/bin/chromium', label: 'Chromium' },
    { path: '/usr/bin/chromium-browser', label: 'Chromium' },
    { path: '/snap/bin/chromium', label: 'Chromium' },
    { path: '/usr/bin/microsoft-edge', label: 'Microsoft Edge' },
    { path: '/usr/bin/microsoft-edge-stable', label: 'Microsoft Edge' },
    { path: '/usr/bin/brave-browser', label: 'Brave' },
  ]
}

const LINUX_PATH_COMMANDS: readonly { readonly cmd: string; readonly label: string }[] = [
  { cmd: 'google-chrome', label: 'Google Chrome' },
  { cmd: 'google-chrome-stable', label: 'Google Chrome' },
  { cmd: 'chromium', label: 'Chromium' },
  { cmd: 'chromium-browser', label: 'Chromium' },
  { cmd: 'microsoft-edge', label: 'Microsoft Edge' },
  { cmd: 'microsoft-edge-stable', label: 'Microsoft Edge' },
  { cmd: 'brave-browser', label: 'Brave' },
]

/**
 * Discover a locally installed Chrome / Edge / Brave / Chromium executable without downloading a duplicate binary.
 */
export function discoverBrowserExecutable(
  overridePath?: string,
  options?: DiscoverBrowserOptions,
): DiscoveredBrowserExecutable {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const home = options?.homeDir ?? homedir()
  const exists = options?.exists ?? existsSync
  const which = options?.which ?? (cmd => defaultWhich(cmd, platform))

  const explicit = (overridePath ?? options?.overridePath ?? env.APSIS_BROWSER_EXECUTABLE_PATH ?? '').trim()
  if (explicit) {
    const resolved = resolve(explicit)
    if (!exists(resolved)) {
      throw new BrowserDiscoveryError(
        'EXECUTABLE_NOT_FOUND',
        `Configured browser executable path does not exist: "${resolved}". Update executablePath or clear it for auto-detection.`,
      )
    }
    return {
      executablePath: resolved,
      label: inferExecutableLabel(resolved),
    }
  }

  const candidates = buildPlatformCandidates(platform, env, home)
  for (const candidate of candidates) {
    if (exists(candidate.path)) {
      return {
        executablePath: candidate.path,
        label: candidate.label,
      }
    }
  }

  if (platform === 'linux') {
    for (const entry of LINUX_PATH_COMMANDS) {
      const found = which(entry.cmd)
      if (found && exists(found)) {
        return {
          executablePath: found,
          label: entry.label,
        }
      }
    }
  }

  throw new BrowserDiscoveryError(
    'BROWSER_NOT_INSTALLED',
    'No local Chrome, Microsoft Edge, Brave, or Chromium installation was found. Install a Chromium-based browser, or set executablePath / customCdpUrl in Browser settings.',
  )
}

/**
 * Build Chrome / Edge launch arguments using a dedicated isolated `--user-data-dir`
 * (never touching the user's daily browser profile and compliant with Chrome 136+ remote debugging policy).
 */
export function buildManagedBrowserArgs(options: {
  readonly profileDir: string
  readonly headless: boolean
  readonly viewport: BrowserViewport
}): string[] {
  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${resolve(options.profileDir)}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-component-update',
    '--disable-features=Translate,MediaRouter',
    `--window-size=${String(Math.max(320, Math.floor(options.viewport.width)))},${String(Math.max(240, Math.floor(options.viewport.height)))}`,
  ]
  if (options.headless) {
    args.push('--headless=new', '--mute-audio')
  }
  args.push('about:blank')
  return args
}

const DEVTOOLS_WS_RE = /DevTools listening on (ws:\/\/[^\s]+)/i

/**
 * Read `DevToolsActivePort` ONLY if it was written at or after `minMtimeMs`
 * (rejecting stale port files left over from earlier browser runs).
 */
export function tryReadFreshDevToolsActivePort(profileDir: string, minMtimeMs: number): string | null {
  const portFile = join(profileDir, 'DevToolsActivePort')
  if (!existsSync(portFile)) return null
  try {
    const st = statSync(portFile)
    if (st.mtimeMs < minMtimeMs) return null
    const lines = readFileSync(portFile, 'utf8')
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean)
    if (lines.length >= 2 && /^\d+$/.test(lines[0]!) && lines[1]!.startsWith('/')) {
      return `ws://127.0.0.1:${lines[0]!}${lines[1]!}`
    }
  } catch {
    // File may still be flushing
  }
  return null
}

/**
 * Launch a managed Chromium-family browser process lazily and resolve once its CDP WebSocket URL is ready.
 * Clears stale `DevToolsActivePort` before spawn and tolerates Windows Edge/Chrome launcher stub exit (code=0)
 * while waiting for the fresh `DevToolsActivePort` file to appear.
 */
export async function launchManagedBrowser(
  options: LaunchManagedBrowserOptions,
): Promise<ManagedBrowserProcess> {
  const profileDir = resolve(options.profileDir)
  mkdirSync(profileDir, { recursive: true })

  // Remove any stale DevToolsActivePort left over from a previous run
  const stalePortFile = join(profileDir, 'DevToolsActivePort')
  try {
    if (existsSync(stalePortFile)) unlinkSync(stalePortFile)
  } catch {
    // Ignore locked/missing file; mtime freshness check still guards against stale reads
  }

  const nowFn = options.now ?? (() => Date.now())
  const launchStartedAt = nowFn() - 500
  const platform = options.platform ?? process.platform

  const args = buildManagedBrowserArgs({
    profileDir,
    headless: options.headless,
    viewport: options.viewport,
  })
  const spawnFn = options.spawnFn ?? spawn
  const startupTimeoutMs = Math.max(1000, options.startupTimeoutMs ?? 15_000)

  const child = spawnFn(options.executablePath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: platform !== 'win32',
    windowsHide: options.headless,
  })

  try {
    const wsUrl = await new Promise<string>((resolveWs, rejectWs) => {
      let settled = false
      let stderrBuf = ''

      const finish = (fn: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearInterval(portFilePoller)
        options.signal?.removeEventListener('abort', onAbort)
        child.stderr?.removeListener('data', onStderr)
        child.removeListener('error', onError)
        child.removeListener('exit', onExit)
        fn()
      }

      const onStderr = (chunk: Buffer | string): void => {
        stderrBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        if (stderrBuf.length > 32_768) {
          stderrBuf = stderrBuf.slice(-16_384)
        }
        const match = DEVTOOLS_WS_RE.exec(stderrBuf)
        if (match?.[1]) {
          finish(() => resolveWs(match[1]!))
        }
      }

      const onError = (err: Error): void => {
        finish(() =>
          rejectWs(
            new BrowserDiscoveryError(
              'LAUNCH_FAILED',
              `Failed to launch ${options.executableLabel}: ${err.message}`,
            ),
          ),
        )
      }

      const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        const freshUrl = tryReadFreshDevToolsActivePort(profileDir, launchStartedAt)
        if (freshUrl) {
          finish(() => resolveWs(freshUrl))
          return
        }
        // On Windows, Edge/Chrome launcher stubs frequently exit with code 0 after handing off
        // to the real browser process — keep polling DevToolsActivePort until startupTimeoutMs!
        if (platform === 'win32' && code === 0 && signal === null) {
          return
        }
        finish(() =>
          rejectWs(
            new BrowserDiscoveryError(
              'LAUNCH_EXITED_EARLY',
              `${options.executableLabel} exited before DevTools became ready (code=${String(code)}, signal=${String(signal)}). ${stderrBuf.trim().slice(0, 400)}`,
            ),
          ),
        )
      }

      const onAbort = (): void => {
        finish(() =>
          rejectWs(new BrowserDiscoveryError('LAUNCH_ABORTED', 'Browser startup was aborted.')),
        )
      }

      const timer = setTimeout(() => {
        finish(() =>
          rejectWs(
            new BrowserDiscoveryError(
              'LAUNCH_TIMEOUT',
              `${options.executableLabel} did not expose a CDP endpoint within ${String(startupTimeoutMs)}ms.`,
            ),
          ),
        )
      }, startupTimeoutMs)
      timer.unref?.()

      // Fallback poll for fresh DevToolsActivePort (handles Windows Edge/Chrome launcher stub handoff)
      const portFilePoller = setInterval(() => {
        const found = tryReadFreshDevToolsActivePort(profileDir, launchStartedAt)
        if (found) {
          finish(() => resolveWs(found))
        }
      }, 150)
      portFilePoller.unref?.()

      if (options.signal?.aborted) {
        onAbort()
        return
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      child.stderr?.on('data', onStderr)
      child.once('error', onError)
      child.once('exit', onExit)
    })

    return {
      child,
      wsUrl,
      executablePath: options.executablePath,
      executableLabel: options.executableLabel,
      profileDir,
      headless: options.headless,
    }
  } catch (err) {
    await terminateBrowserProcess(child, undefined, { profileDir, platform })
    throw err
  }
}

/**
 * Windows fallback cleanup targeting ONLY Chromium-family processes launched with the exact
 * isolated `--user-data-dir=<profileDir>` argument (handles Windows Edge/Chrome launcher stubs
 * whose spawned stub PID already exited before teardown). Never touches user's personal browser!
 */
function cleanupOrphanedWindowsProfileProcesses(profileDir: string): void {
  const needle = `--user-data-dir=${resolve(profileDir)}`
  const escaped = needle.replace(/'/g, "''")
  const psScript = [
    `$needle = '${escaped}'`,
    `Get-CimInstance Win32_Process | Where-Object {`,
    `  $_.Name -match '^(chrome|msedge|brave|chromium)\\.exe$' -and $_.CommandLine -and $_.CommandLine.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0`,
    `} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
  ].join('; ')
  try {
    spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      stdio: 'ignore',
      timeout: 5000,
      windowsHide: true,
    })
  } catch {
    // Best-effort orphan cleanup
  }
}

/**
 * Terminate a managed browser cleanly without leaving Windows Edge/Chrome orphan processes:
 * 1. Sends CDP `Browser.close` first (flushes profile state & closes launcher-spawned real browser even if Windows stub exited).
 * 2. Awaits graceful exit within `graceMs`.
 * 3. Force-kills remaining process tree (`taskkill /T /F /PID` on win32; detached `-pid` SIGTERM/SIGKILL on POSIX).
 * 4. On win32, if the launcher stub had already exited OR CDP close failed and `profileDir` is provided,
 *    sweeps only processes carrying the exact isolated `--user-data-dir=<profileDir>` flag.
 */
export async function terminateBrowserProcess(
  child: ChildProcess | null | undefined,
  cdpCloseFn?: () => Promise<void>,
  options?: {
    readonly graceMs?: number
    readonly platform?: NodeJS.Platform
    readonly profileDir?: string
  },
): Promise<void> {
  const graceMs = Math.max(200, options?.graceMs ?? 2000)
  const platform = options?.platform ?? process.platform
  const stubAlreadyExitedBeforeClose = Boolean(child && child.exitCode !== null)
  let cdpCloseSucceeded = false

  if (cdpCloseFn) {
    await Promise.race([
      cdpCloseFn()
        .then(() => {
          cdpCloseSucceeded = true
        })
        .catch(() => undefined),
      new Promise<void>(r => {
        const t = setTimeout(r, Math.min(1500, graceMs))
        t.unref?.()
      }),
    ])
  }

  if (child && typeof child.pid === 'number' && child.pid > 0) {
    if (child.exitCode === null && !child.killed) {
      await new Promise<void>(resolveWait => {
        let done = false
        const finish = (): void => {
          if (done) return
          done = true
          clearTimeout(t)
          child.removeListener('exit', finish)
          child.removeListener('close', finish)
          resolveWait()
        }
        const t = setTimeout(finish, graceMs)
        t.unref?.()
        child.once('exit', finish)
        child.once('close', finish)
      })
    }

    if (child.exitCode === null) {
      if (platform === 'win32') {
        try {
          spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
            stdio: 'ignore',
            timeout: 4000,
            windowsHide: true,
          })
        } catch {
          try {
            child.kill('SIGKILL')
          } catch {
            // Process already gone
          }
        }
      } else {
        try {
          process.kill(-child.pid, 'SIGTERM')
        } catch {
          try {
            child.kill('SIGTERM')
          } catch {
            // Already exited
          }
        }
        await new Promise<void>(r => {
          const t = setTimeout(r, 300)
          t.unref?.()
        })
        if (child.exitCode === null) {
          try {
            process.kill(-child.pid, 'SIGKILL')
          } catch {
            try {
              child.kill('SIGKILL')
            } catch {
              // Already exited
            }
          }
        }
      }
    }
  }

  // Fallback sweep on Windows when launcher stub exited early or CDP close did not complete
  if (platform === 'win32' && options?.profileDir && (stubAlreadyExitedBeforeClose || !cdpCloseSucceeded)) {
    cleanupOrphanedWindowsProfileProcesses(options.profileDir)
  }
}
