import { parseArgs } from 'node:util'
import { bootApsisHost, type BootedApsisHost } from './boot.js'
import {
  attachDeepSeekAccountDesktopBridge,
  type DeepSeekAccountServiceLike,
  type HostIpcAccountAuthFocusMessage,
  type HostIpcAccountAuthOpenMessage,
} from './deepseek-account-bridge.js'
import { APSIS_DESKTOP_SHELL_ENV, isApsisHostMode, type ApsisHostMode } from './env.js'

export type { HostIpcAccountAuthFocusMessage, HostIpcAccountAuthOpenMessage }

export interface HostIpcReadyMessage {
  readonly type: 'ready'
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
    process.send(payload, () => {
      resolve()
    })
  })
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string', default: 'dev' },
      home: { type: 'string' },
      port: { type: 'string' },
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

  // Suppress printing one-time login token URLs to worker stdout in managed Desktop mode
  process.env.APSIS_PRINT_ENTRY_URL ??= '0'
  // Mark Host as managed by `@apsis-ai/desktop` so DeepSeek account reports desktop platform identity
  process.env[APSIS_DESKTOP_SHELL_ENV] ??= '1'

  let hostInstance: BootedApsisHost | undefined
  let shuttingDown: Promise<void> | undefined

  const gracefulStop = (): Promise<void> => {
    shuttingDown ??= (async () => {
      try {
        await hostInstance?.stop()
      } finally {
        await sendIpc({ type: 'shutdown-complete' })
        if (process.connected) {
          process.disconnect()
        }
        process.exit(0)
      }
    })()
    return shuttingDown
  }

  process.on('message', (msg: unknown) => {
    if (typeof msg === 'object' && msg !== null && (msg as { type?: string }).type === 'shutdown') {
      void gracefulStop()
    }
  })

  // Anti-orphan safeguard: direct IPC pipe to Electron (no tsx/cli middleman), triggers immediately if parent crashes
  process.once('disconnect', () => {
    void gracefulStop()
  })

  hostInstance = await bootApsisHost({
    mode,
    customHome,
    host: '127.0.0.1',
    ...(port !== undefined ? { port } : {}),
    openBrowser: false,
  })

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

main().catch(async (error: unknown) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error)
  await sendIpc({ type: 'fatal', message } satisfies HostIpcFatalMessage)
  process.stderr.write(`[apsis-ipc-worker] Fatal error: ${message}\n`)
  process.exit(1)
})
