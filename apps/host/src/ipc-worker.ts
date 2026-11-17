import { parseArgs } from 'node:util'
import { bootApsisHost, type BootedApsisHost } from './boot.js'
import type { ApsisHostMode } from './env.js'

export interface HostIpcReadyMessage {
  readonly type: 'ready'
  readonly pid: number
  readonly homeDir: string
  readonly agentsHomeDir: string
  readonly profileDir: string
  readonly port: number
  readonly url: string
  readonly entryUrl: string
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
      port: { type: 'string', default: '3180' },
    },
    strict: false,
  })

  const rawMode = String(values.mode ?? 'dev')
  if (rawMode !== 'dev' && rawMode !== 'clean' && rawMode !== 'custom') {
    throw new Error(`[apsis-ipc-worker] Invalid --mode "${rawMode}". Expected "dev", "clean", or "custom".`)
  }
  const mode: ApsisHostMode = rawMode

  const port = Number.parseInt(String(values.port ?? '3180'), 10)
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error(`[apsis-ipc-worker] Invalid --port "${String(values.port)}".`)
  }

  // Suppress printing one-time login token URLs to worker stdout in managed Desktop mode
  process.env.APSIS_PRINT_ENTRY_URL ??= '0'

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
    customHome: typeof values.home === 'string' ? values.home : undefined,
    host: '127.0.0.1',
    port,
    openBrowser: false,
  })

  const readyMsg: HostIpcReadyMessage = {
    type: 'ready',
    pid: process.pid,
    homeDir: hostInstance.homeDir,
    agentsHomeDir: hostInstance.agentsHomeDir,
    profileDir: hostInstance.profileDir,
    port: hostInstance.port,
    url: hostInstance.url,
    entryUrl: hostInstance.entryUrl,
  }
  await sendIpc(readyMsg)
}

main().catch(async (error: unknown) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error)
  await sendIpc({ type: 'fatal', message } satisfies HostIpcFatalMessage)
  process.stderr.write(`[apsis-ipc-worker] Fatal error: ${message}\n`)
  process.exit(1)
})
