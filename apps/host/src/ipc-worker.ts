import { parseArgs } from 'node:util'
import { bootApsisHost, type BootedApsisHost } from './boot.js'
import type { ApsisHostMode } from './env.js'

export interface HostIpcReadyMessage {
  readonly type: 'ready'
  readonly pid: number
  readonly homeDir: string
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
      port: { type: 'string', default: '0' },
    },
    strict: false,
  })

  const rawMode = String(values.mode ?? 'dev')
  const mode: ApsisHostMode = rawMode === 'clean' || rawMode === 'custom' ? rawMode : 'dev'
  const port = Number.parseInt(String(values.port ?? '0'), 10)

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

  // Anti-orphan safeguard: if parent Electron process dies unexpectedly, shut down immediately
  process.once('disconnect', () => {
    void gracefulStop()
  })

  hostInstance = await bootApsisHost({
    mode,
    customHome: typeof values.home === 'string' ? values.home : undefined,
    host: '127.0.0.1',
    port: Number.isSafeInteger(port) ? port : 0,
    openBrowser: false,
  })

  const readyMsg: HostIpcReadyMessage = {
    type: 'ready',
    pid: process.pid,
    homeDir: hostInstance.homeDir,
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
