import { parseArgs } from 'node:util'
import { bootApsisHost } from './boot.js'
import type { ApsisHostMode } from './env.js'

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string', default: 'dev' },
      home: { type: 'string' },
      'share-external-agents': { type: 'boolean', default: false },
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string' },
      'no-open': { type: 'boolean', default: false },
      smoke: { type: 'boolean', default: false },
    },
    strict: true,
  })

  const rawMode = values.mode as string
  if (rawMode !== 'dev' && rawMode !== 'clean' && rawMode !== 'custom') {
    throw new Error(`[apsis-host] Invalid --mode "${rawMode}". Expected "dev", "clean", or "custom".`)
  }
  const mode: ApsisHostMode = rawMode
  const port = values.port !== undefined ? Number.parseInt(values.port, 10) : undefined
  if (port !== undefined && (!Number.isSafeInteger(port) || port < 0 || port > 65535)) {
    throw new Error(`[apsis-host] Invalid --port "${String(values.port)}".`)
  }

  const booted = await bootApsisHost({
    mode,
    customHome: values.home,
    shareExternalAgents: values['share-external-agents'] ? true : undefined,
    host: values.host,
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
    ? 'isolated (set APSIS_SHARE_EXTERNAL_AGENTS=1 to share ~/.agents)'
    : 'sharing external ~/.agents'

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
