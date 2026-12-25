/**
 * Cross-platform Chrome / Edge / Brave executable discovery, isolated persistent profile setup,
 * lazy launch over CDP (`--remote-debugging-port=0`), and orphan-safe process-tree termination
 * (guarding Windows Edge/Chrome launcher stub exits + stale DevToolsActivePort files).
 */

import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve, win32 as win32Path } from 'node:path'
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

export interface WindowsProcessInfo {
  readonly processId: number
  readonly name: string
  readonly commandLine: string
}

const CHROMIUM_WINDOWS_NAME_RE = /^(?:chrome|msedge|brave|chromium)\.exe$/i

/**
 * Parse a Windows command line into individual argv tokens, preserving quoted arguments
 * (handles `"--user-data-dir=C:\My Dir\profile"`, `--user-data-dir="C:\My Dir\profile"`,
 * and `--user-data-dir "C:\My Dir\profile"`).
 */
export function parseWindowsCommandLineArgs(commandLine: string): string[] {
  const args: string[] = []
  let current = ''
  let inQuotes = false
  let hasToken = false

  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i]!
    if (ch === '"') {
      hasToken = true
      if (inQuotes && commandLine[i + 1] === '"') {
        current += '"'
        i += 1
      } else {
        inQuotes = !inQuotes
      }
      continue
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (hasToken) {
        args.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    hasToken = true
    current += ch
  }
  if (hasToken) {
    args.push(current)
  }
  return args
}

/**
 * Normalize a Windows directory path for exact case-insensitive equality comparison
 * (resolves `.` / `..`, normalizes separators, and strips trailing backslashes except drive root).
 */
export function normalizeWindowsProfilePath(dirPath: string): string {
  const trimmed = dirPath.trim()
  if (!trimmed) return ''
  const resolved = win32Path.resolve(trimmed.replace(/\//g, '\\'))
  const stripped = resolved.replace(/\\+$/, '')
  return (stripped || resolved).toLowerCase()
}

/**
 * Extract the exact `--user-data-dir` directory argument from a Windows process CommandLine,
 * or `null` if the flag is absent.
 */
export function extractWindowsUserDataDir(commandLine: string): string | null {
  if (!commandLine || !commandLine.trim()) return null
  const args = parseWindowsCommandLineArgs(commandLine)
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    const lower = arg.toLowerCase()
    if (lower.startsWith('--user-data-dir=')) {
      const value = arg.slice('--user-data-dir='.length).trim()
      return value || null
    }
    if (lower === '--user-data-dir') {
      const next = args[i + 1]?.trim() ?? ''
      return next || null
    }
  }
  return null
}

/**
 * Strictly determine whether a Windows process belongs to a Chromium-family browser launched
 * with the EXACT isolated `profileDir` (never substring-matching sibling directories with a shared prefix).
 */
export function matchesWindowsOrphanBrowserProcess(
  proc: { readonly name?: string | null; readonly commandLine?: string | null },
  profileDir: string,
): boolean {
  const procName = (proc.name ?? '').trim()
  if (!CHROMIUM_WINDOWS_NAME_RE.test(procName)) return false
  const cmdLine = (proc.commandLine ?? '').trim()
  if (!cmdLine) return false
  const extracted = extractWindowsUserDataDir(cmdLine)
  if (!extracted) return false
  const targetNorm = normalizeWindowsProfilePath(profileDir)
  if (!targetNorm) return false
  return normalizeWindowsProfilePath(extracted) === targetNorm
}

function execFileAsync(
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveExec, rejectExec) => {
    execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          rejectExec(err)
          return
        }
        resolveExec({ stdout: stdout ?? '', stderr: stderr ?? '' })
      },
    )
  })
}

async function listWindowsChromiumProcesses(): Promise<readonly WindowsProcessInfo[]> {
  const psScript = [
    `Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe' OR Name='brave.exe' OR Name='chromium.exe'"`,
    `| Select-Object ProcessId, Name, CommandLine`,
    `| ConvertTo-Json -Compress`,
  ].join(' ')
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      5000,
    )
    const trimmed = stdout.trim()
    if (!trimmed) return []
    const parsed = JSON.parse(trimmed) as unknown
    const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : []
    const out: WindowsProcessInfo[] = []
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const row = item as { ProcessId?: unknown; Name?: unknown; CommandLine?: unknown }
      if (typeof row.ProcessId === 'number' && Number.isInteger(row.ProcessId) && row.ProcessId > 0) {
        out.push({
          processId: row.ProcessId,
          name: typeof row.Name === 'string' ? row.Name : '',
          commandLine: typeof row.CommandLine === 'string' ? row.CommandLine : '',
        })
      }
    }
    return out
  } catch {
    return []
  }
}

async function killWindowsPidAsync(pid: number): Promise<void> {
  try {
    await execFileAsync('taskkill', ['/T', '/F', '/PID', String(pid)], 4000)
  } catch {
    // Process already exited or inaccessible
  }
}

/**
 * Windows fallback cleanup targeting ONLY Chromium-family processes launched with the exact
 * isolated `--user-data-dir` argument matching normalized `profileDir` (handles Windows Edge/Chrome
 * launcher stubs whose spawned stub PID already exited before teardown). Never touches user's
 * personal browser or sibling directories sharing a common path prefix!
 */
async function cleanupOrphanedWindowsProfileProcesses(
  profileDir: string,
  hooks?: {
    readonly listWindowsProcesses?: () => Promise<readonly WindowsProcessInfo[]>
    readonly killWindowsPid?: (pid: number) => Promise<void>
  },
): Promise<void> {
  const listFn = hooks?.listWindowsProcesses ?? listWindowsChromiumProcesses
  const killFn = hooks?.killWindowsPid ?? killWindowsPidAsync
  try {
    const procs = await listFn()
    const matchedPids = new Set<number>()
    for (const proc of procs) {
      if (proc.processId === process.pid) continue
      if (matchesWindowsOrphanBrowserProcess(proc, profileDir)) {
        matchedPids.add(proc.processId)
      }
    }
    for (const pid of matchedPids) {
      await killFn(pid)
    }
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
 *    sweeps only processes carrying the exact isolated `--user-data-dir` flag matching normalized `profileDir`.
 */
export async function terminateBrowserProcess(
  child: ChildProcess | null | undefined,
  cdpCloseFn?: () => Promise<void>,
  options?: {
    readonly graceMs?: number
    readonly platform?: NodeJS.Platform
    readonly profileDir?: string
    readonly listWindowsProcesses?: () => Promise<readonly WindowsProcessInfo[]>
    readonly killWindowsPid?: (pid: number) => Promise<void>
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
          if (options?.killWindowsPid) {
            await options.killWindowsPid(child.pid)
          } else {
            await execFileAsync('taskkill', ['/T', '/F', '/PID', String(child.pid)], 4000)
          }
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
    await cleanupOrphanedWindowsProfileProcesses(options.profileDir, {
      ...(options.listWindowsProcesses ? { listWindowsProcesses: options.listWindowsProcesses } : {}),
      ...(options.killWindowsPid ? { killWindowsPid: options.killWindowsPid } : {}),
    })
  }
}
