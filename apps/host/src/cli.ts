import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { bootApsisHost, type BootedApsisHost } from './boot.js'
import { isApsisHostMode, normalizeComparablePath, type ApsisHostMode } from './env.js'

export interface ManagedSignalShutdownController {
  readonly isShutdownRequested: () => boolean
  setBootPromise(promise: Promise<BootedApsisHost | undefined>): void
  setHostInstance(host: BootedApsisHost): void
  requestShutdown(reason: string): Promise<number>
}

/**
 * Race-free lifecycle coordinator for CLI & IPC Host entrypoints (D1-03 / D1-04):
 * - Registers shutdown intent immediately even while `bootApsisHost()` is still starting.
 * - Awaits in-flight startup settlement before invoking `host.stop()`, preventing leaked
 *   `.apsis-host.lock` files, clean sandboxes, or child processes.
 * - Catches `stop()` rejections so teardown never produces an unhandled promise rejection.
 */
export function createManagedHostShutdownController(options: {
  readonly onShutdownRequested?: (reason: string) => void
  readonly onStopError?: (error: unknown) => void
  readonly onAfterStop?: (exitCode: number) => Promise<void> | void
}): ManagedSignalShutdownController {
  let hostInstance: BootedApsisHost | undefined
  let bootPromise: Promise<BootedApsisHost | undefined> | undefined
  let shutdownRequested = false
  let shutdownPromise: Promise<number> | undefined

  const requestShutdown = (reason: string): Promise<number> => {
    if (!shutdownRequested) {
      shutdownRequested = true
      options.onShutdownRequested?.(reason)
    }
    shutdownPromise ??= (async () => {
      let exitCode = 0
      if (hostInstance === undefined && bootPromise !== undefined) {
        try {
          const resolved = await bootPromise
          if (resolved !== undefined) {
            hostInstance = resolved
          }
        } catch {
          // `bootApsisHost` already cleaned up partial startup resources on rejection.
        }
      }
      if (hostInstance !== undefined) {
        const instanceToStop = hostInstance
        hostInstance = undefined
        try {
          await instanceToStop.stop()
        } catch (err) {
          exitCode = 1
          options.onStopError?.(err)
        }
      }
      await options.onAfterStop?.(exitCode)
      return exitCode
    })()
    return shutdownPromise
  }

  return {
    isShutdownRequested: () => shutdownRequested,
    setBootPromise(promise) {
      bootPromise = promise
    },
    setHostInstance(host) {
      hostInstance = host
    },
    requestShutdown,
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string', default: 'dev' },
      home: { type: 'string' },
      'isolate-agents': { type: 'boolean', default: false },
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string' },
      'no-open': { type: 'boolean', default: false },
      smoke: { type: 'boolean', default: false },
    },
    strict: true,
  })

  const rawMode = values.mode as string
  if (!isApsisHostMode(rawMode)) {
    throw new Error(`[apsis-host] Invalid --mode "${rawMode}". Expected "prod", "dev", "clean", or "custom".`)
  }
  const mode: ApsisHostMode = rawMode
  let customHome: string | undefined
  if (values.home !== undefined) {
    const trimmedHome = values.home.trim()
    if (trimmedHome.length === 0) {
      throw new Error('[apsis-host] Missing value for --home.')
    }
    customHome = trimmedHome
  }
  const bindHost = typeof values.host === 'string' ? values.host.trim() : ''
  if (bindHost.length === 0) {
    throw new Error(`[apsis-host] Invalid --host "${String(values.host ?? '')}".`)
  }
  let port: number | undefined
  if (values.port !== undefined) {
    const trimmedPort = values.port.trim()
    const parsedPort = /^\d+$/.test(trimmedPort) ? Number.parseInt(trimmedPort, 10) : Number.NaN
    if (!Number.isSafeInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
      throw new Error(`[apsis-host] Invalid --port "${String(values.port)}".`)
    }
    port = parsedPort
  }

  // Register SIGINT/SIGTERM BEFORE calling `bootApsisHost()` so signals arriving during the
  // startup window drain cleanly instead of terminating mid-boot and leaking locks/temp dirs.
  const shutdownController = createManagedHostShutdownController({
    onShutdownRequested(signal) {
      process.stdout.write(`\n[apsis-host] Received ${signal}, shutting down cleanly...\n`)
    },
    onStopError(err) {
      console.error('[apsis-host] Error during graceful shutdown:', err)
    },
    onAfterStop(exitCode) {
      process.exit(exitCode)
    },
  })

  const onSigInt = (): void => {
    void shutdownController.requestShutdown('SIGINT')
  }
  const onSigTerm = (): void => {
    void shutdownController.requestShutdown('SIGTERM')
  }
  process.once('SIGINT', onSigInt)
  process.once('SIGTERM', onSigTerm)

  const bootPromise = bootApsisHost({
    mode,
    customHome,
    shareExternalAgents: values['isolate-agents'] ? false : undefined,
    host: bindHost,
    port,
    openBrowser: values.smoke ? false : !values['no-open'],
  })
  shutdownController.setBootPromise(bootPromise)

  const booted = await bootPromise
  shutdownController.setHostInstance(booted)

  if (shutdownController.isShutdownRequested()) {
    await shutdownController.requestShutdown('pending-startup-signal')
    return
  }

  const agentsNote = booted.isAgentsIsolated
    ? 'isolated sandbox'
    : 'sharing ~/.agents (set APSIS_ISOLATE_AGENTS=1 to isolate)'

  process.stdout.write(
    `[apsis-host] Ready (${mode} mode)\n` +
      `  DSH_HOME        : ${booted.homeDir}\n` +
      `  DSH_AGENTS_HOME : ${booted.agentsHomeDir} [${agentsNote}]\n` +
      `  Profile         : ${booted.profileDir}\n` +
      `  URL             : ${booted.url}\n`,
  )

  if (values.smoke) {
    process.off('SIGINT', onSigInt)
    process.off('SIGTERM', onSigTerm)
    await booted.stop()
    process.stdout.write('[apsis-host] Smoke check passed and shut down cleanly.\n')
    process.exit(0)
  }
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  normalizeComparablePath(process.argv[1]) === normalizeComparablePath(fileURLToPath(import.meta.url))

if (isDirectEntry) {
  main().catch((error: unknown) => {
    console.error('[apsis-host] Fatal startup error:', error)
    process.exitCode = 1
  })
}
