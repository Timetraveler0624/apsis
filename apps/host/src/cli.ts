import { parseArgs } from 'node:util'
import { bootApsisHost } from './boot.js'
import { isApsisHostMode, type ApsisHostMode } from './env.js'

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

  const booted = await bootApsisHost({
    mode,
    customHome,
    shareExternalAgents: values['isolate-agents'] ? false : undefined,
    host: bindHost,
    port,
    openBrowser: values.smoke ? false : !values['no-open'],
  })

  let signalHandled = false
  const handleTerminateSignal = (signal: NodeJS.Signals): void => {
    if (signalHandled) return
    signalHandled = true
    process.stdout.write(`\n[apsis-host] Received ${signal}, shutting down cleanly...\n`)
    void booted.stop().finally(() => {
      process.exit(0)
    })
  }
  process.once('SIGINT', () => handleTerminateSignal('SIGINT'))
  process.once('SIGTERM', () => handleTerminateSignal('SIGTERM'))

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
    await booted.stop()
    process.stdout.write('[apsis-host] Smoke check passed and shut down cleanly.\n')
    process.exit(0)
  }
}

main().catch((error: unknown) => {
  console.error('[apsis-host] Fatal startup error:', error)
  process.exitCode = 1
})
