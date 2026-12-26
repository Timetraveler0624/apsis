import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { bootApsisHost, type BootedApsisHost } from './boot.js'
import { createManagedHostShutdownController } from './cli.js'
import { desktopPnpmInvocation } from './desktop-pnpm.js'
import {
  attachDeepSeekAccountDesktopBridge,
  type DeepSeekAccountServiceLike,
  type HostIpcAccountAuthFocusMessage,
  type HostIpcAccountAuthOpenMessage,
} from './deepseek-account-bridge.js'
import {
  APSIS_DESKTOP_SHELL_ENV,
  isApsisHostMode,
  normalizeComparablePath,
  type ApsisHostMode,
} from './env.js'

export type { HostIpcAccountAuthFocusMessage, HostIpcAccountAuthOpenMessage }

export interface HostIpcReadyMessage {
  readonly type: 'ready'
  readonly bundledPnpmConfigured: boolean
  readonly mode: ApsisHostMode
  readonly pid: number
  readonly homeDir: string
  readonly agentsHomeDir: string
  readonly profileDir: string
  readonly port: number
  readonly url: string
  readonly entryUrl: string
  readonly deepSeekDesktopPlatform?: 'darwin' | 'win32' | 'linux' | null
}

export interface HostIpcFatalMessage {
  readonly type: 'fatal'
  readonly message: string
}

function sendIpc(payload: object): Promise<void> {
  return new Promise((resolve) => {
    if (!process.connected || typeof process.send !== 'function') {
      resolve()
      return
    }
    try {
      process.send(payload, () => {
        resolve()
      })
    } catch {
      resolve()
    }
  })
}

export function parseWorkerOptions(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      mode: { type: 'string', default: 'dev' },
      home: { type: 'string' },
      port: { type: 'string' },
      'pnpm-entry': { type: 'string' },
      'node-bin-dir': { type: 'string' },
    },
    strict: false,
  })

  const rawMode = values.mode
  if (typeof rawMode !== 'string' || !isApsisHostMode(rawMode)) {
    throw new Error(
      `[apsis-ipc-worker] Invalid --mode "${String(rawMode ?? '')}". Expected "prod", "dev", "clean", or "custom".`,
    )
  }
  const mode: ApsisHostMode = rawMode

  let customHome: string | undefined
  if (values.home !== undefined) {
    if (typeof values.home !== 'string' || values.home.trim().length === 0) {
      throw new Error('[apsis-ipc-worker] Missing value for --home.')
    }
    customHome = values.home.trim()
  }

  let port: number | undefined
  if (values.port !== undefined) {
    if (typeof values.port !== 'string') {
      throw new Error('[apsis-ipc-worker] Missing value for --port.')
    }
    const trimmedPort = values.port.trim()
    const parsedPort = /^\d+$/.test(trimmedPort) ? Number.parseInt(trimmedPort, 10) : Number.NaN
    if (!Number.isSafeInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
      throw new Error(`[apsis-ipc-worker] Invalid --port "${String(values.port)}".`)
    }
    port = parsedPort
  }

  const packageManager = desktopPnpmInvocation(values['pnpm-entry'], values['node-bin-dir'])
  return { mode, customHome, port, packageManager }
}

async function main(): Promise<void> {
  const options = parseWorkerOptions(process.argv.slice(2))
  // Keep ELECTRON_RUN_AS_NODE on embedded Hosts for plugins spawning process.execPath.
  // Suppress printing one-time login token URLs to worker stdout in managed Desktop mode
  process.env.APSIS_PRINT_ENTRY_URL ??= '0'
  // Mark Host as managed by `@apsis-ai/desktop` so DeepSeek account reports desktop platform identity
  process.env[APSIS_DESKTOP_SHELL_ENV] ??= '1'

  // Register IPC `shutdown` / `disconnect` AND `SIGINT` / `SIGTERM` BEFORE `bootApsisHost()` starts (D1-03).
  // Any shutdown signal received during boot sets `shutdownRequested`, awaits boot settlement,
  // disposes cleanly (catching errors), and exits without leaking locks, temp sandboxes, or child processes.
  const shutdownController = createManagedHostShutdownController({
    onStopError(err) {
      const detail = err instanceof Error ? err.stack ?? err.message : String(err)
      process.stderr.write(`[apsis-ipc-worker] Error during graceful shutdown: ${detail}\n`)
    },
    async onAfterStop(exitCode) {
      await sendIpc({ type: 'shutdown-complete' })
      if (process.connected) {
        try {
          process.disconnect()
        } catch {
          // Ignore already-closed IPC channel
        }
      }
      process.exit(exitCode)
    },
  })

  process.on('message', (msg: unknown) => {
    if (typeof msg === 'object' && msg !== null && (msg as { type?: string }).type === 'shutdown') {
      void shutdownController.requestShutdown('ipc-shutdown')
    }
  })

  // Anti-orphan safeguard: direct IPC pipe to Electron (no tsx/cli middleman), triggers immediately if parent crashes
  process.once('disconnect', () => {
    void shutdownController.requestShutdown('ipc-disconnect')
  })

  // Fallback OS termination signals when Desktop falls back from IPC shutdown to `SIGTERM`
  process.once('SIGTERM', () => {
    void shutdownController.requestShutdown('SIGTERM')
  })
  process.once('SIGINT', () => {
    void shutdownController.requestShutdown('SIGINT')
  })

  const bootPromise: Promise<BootedApsisHost> = bootApsisHost({
    ...options,
    host: '127.0.0.1',
    openBrowser: false,
  })
  shutdownController.setBootPromise(bootPromise)

  let hostInstance: BootedApsisHost
  try {
    hostInstance = await bootPromise
  } catch (err) {
    if (shutdownController.isShutdownRequested()) {
      await shutdownController.requestShutdown('startup-aborted')
      return
    }
    throw err
  }

  shutdownController.setHostInstance(hostInstance)
  if (shutdownController.isShutdownRequested()) {
    await shutdownController.requestShutdown('pending-startup-shutdown')
    return
  }

  attachDeepSeekAccountDesktopBridge(hostInstance.ctx, {
    send: sendIpc,
    onError(error, nextDelayMs) {
      const detail = error instanceof Error ? error.message : String(error)
      process.stderr.write(
        `[apsis-ipc-worker] DeepSeek account watcher error (${detail}); resubscribing in ${String(nextDelayMs)}ms\n`,
      )
    },
  })

  const deepSeekAccount = (hostInstance.ctx as unknown as {
    get(name: 'deepseekAccount'): DeepSeekAccountServiceLike | undefined
  }).get('deepseekAccount')
  const deepSeekDesktopPlatform =
    deepSeekAccount && 'platform' in deepSeekAccount
      ? (deepSeekAccount.platform ?? null)
      : undefined

  const readyMsg: HostIpcReadyMessage = {
    type: 'ready',
    bundledPnpmConfigured: hostInstance.ctx.get('profileContext')?.packageManager !== undefined,
    mode: hostInstance.mode,
    pid: process.pid,
    homeDir: hostInstance.homeDir,
    agentsHomeDir: hostInstance.agentsHomeDir,
    profileDir: hostInstance.profileDir,
    port: hostInstance.port,
    url: hostInstance.url,
    entryUrl: hostInstance.entryUrl,
    ...(deepSeekDesktopPlatform !== undefined ? { deepSeekDesktopPlatform } : {}),
  }
  await sendIpc(readyMsg)
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  normalizeComparablePath(process.argv[1]) === normalizeComparablePath(fileURLToPath(import.meta.url))

if (isDirectEntry) {
  main().catch(async (error: unknown) => {
    const message = error instanceof Error ? error.stack ?? error.message : String(error)
    await sendIpc({ type: 'fatal', message } satisfies HostIpcFatalMessage)
    process.stderr.write(`[apsis-ipc-worker] Fatal error: ${message}\n`)
    process.exit(1)
  })
}
