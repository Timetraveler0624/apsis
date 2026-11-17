import { parseArgs } from 'node:util'
import { bootApsisHost } from './boot.js'
import type { ApsisHostMode } from './env.js'

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string', default: 'dev' },
      home: { type: 'string' },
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
    host: values.host,
    port,
    openBrowser: values.smoke ? false : !values['no-open'],
  })

  process.stdout.write(
    `[apsis-host] Ready (${mode} mode)\n` +
      `  DSH_HOME : ${booted.homeDir}\n` +
      `  Profile  : ${booted.profileDir}\n` +
      `  URL      : ${booted.url}\n`,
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
