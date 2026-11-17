import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { applyIsolatedEnvironment, type ApsisHostMode } from './env.js'

/** Profile name dedicated to Apsis (avoids reserved official names: web, desktop, headless, sdk, acp). */
export const APSIS_PROFILE_NAME = 'apsis' as const

/** Ordered bundle stack for a fresh Apsis profile. */
export const APSIS_DEFAULT_BUNDLES = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@apsis-ai/bundle-app',
] as const

/** Anchor pointing to `@apsis-ai/host/package.json` so runtime BFS discovers both `@deepseek-ai/*` and `@apsis-ai/*`. */
export const HOST_INSTALL_ANCHOR = fileURLToPath(new URL('../package.json', import.meta.url))

export interface BootApsisHostOptions {
  readonly mode?: ApsisHostMode
  readonly customHome?: string
  readonly host?: string
  readonly port?: number
  readonly openBrowser?: boolean
  readonly patchFiles?: readonly string[]
}

export interface BootedApsisHost {
  readonly ctx: Context
  readonly homeDir: string
  readonly profileDir: string
  readonly host: string
  readonly port: number
  readonly url: string
  /** Authenticated entry URL carrying a one-time login token issued by `authentication-token`. */
  readonly entryUrl: string
  stop(): Promise<void>
}

/**
 * Programmatically boot an isolated Apsis Host instance.
 */
export async function bootApsisHost(options: BootApsisHostOptions = {}): Promise<BootedApsisHost> {
  const mode = options.mode ?? 'dev'
  const envState = applyIsolatedEnvironment({
    mode,
    customHome: options.customHome,
  })

  // Dynamic imports guarantee `process.env.DSH_HOME` is committed prior to module initialization.
  const { initProfile, loadLayeredEnv, loadProfileDirectory, reportSkippedBundles, resolveProfileDir } =
    await import('@deepseek-ai/dsh-app-boot')
  const { runProfile } = await import('@deepseek-ai/dsh/profile-boot')

  const profileDir = resolveProfileDir(APSIS_PROFILE_NAME, envState.homeDir)
  initProfile(profileDir, APSIS_DEFAULT_BUNDLES)

  const profile = loadProfileDirectory('apsis', profileDir, HOST_INSTALL_ANCHOR)
  reportSkippedBundles('apsis', profile)
  if (profile.skippedBundles.length > 0) {
    const reasons = profile.skippedBundles.map(item => `${item.packageName} (${item.reason})`).join('; ')
    throw new Error(`[apsis-host] Required bundle(s) skipped during boot: ${reasons}`)
  }

  const bindHost = options.host ?? '127.0.0.1'
  const bindPort = options.port ?? (mode === 'clean' ? 0 : 3180)
  const innerArgs: string[] = ['--host', bindHost, '--port', String(bindPort)]
  if (options.openBrowser === false) {
    innerArgs.unshift('--no-open')
  }

  let announcedEntryUrl: string | undefined
  const originalConsoleLog = console.log
  console.log = (...args: unknown[]) => {
    if (typeof args[0] === 'string') {
      const match = /^dsh web:\s+(https?:\/\/\S+)/.exec(args[0].trim())
      if (match?.[1]) {
        announcedEntryUrl = match[1]
      }
    }
    originalConsoleLog(...args)
  }

  let ctx: Context
  let shutdown: { shutdown(code: number): Promise<void> }
  try {
    const booted = await runProfile({
      environment: loadLayeredEnv('apsis'),
      profile: APSIS_PROFILE_NAME,
      resolvedProfile: {
        profile,
        installAnchor: HOST_INSTALL_ANCHOR,
      },
      patchFiles: options.patchFiles ?? [],
      args: innerArgs,
    })
    ctx = booted.ctx
    shutdown = booted.shutdown

    await (ctx as unknown as {
      get(name: 'loader'): { await(): Promise<void> } | undefined
    }).get('loader')?.await()

    // Wait briefly if `web-app`'s async startup audit microtask is still announcing the entry URL
    const waitDeadline = Date.now() + 2000
    while (announcedEntryUrl === undefined && Date.now() < waitDeadline) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  } finally {
    console.log = originalConsoleLog
  }

  const webServer = (ctx as unknown as {
    get(name: 'webServer'): { protocol: string; port: number; getOrigin(): string } | undefined
  }).get('webServer')

  if (!webServer) {
    await shutdown.shutdown(1)
    throw new Error('[apsis-host] webServer service failed to mount on Host Context.')
  }

  const actualPort = webServer.port
  const origin = typeof webServer.getOrigin === 'function'
    ? webServer.getOrigin()
    : `${webServer.protocol}//${bindHost}:${String(actualPort)}`
  const url = `${origin}/`
  const entryUrl = announcedEntryUrl ?? url

  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    await ctx.fiber.dispose()
    if (envState.isEphemeral) {
      try {
        rmSync(join(envState.homeDir), { recursive: true, force: true })
      } catch {
        // Best-effort cleanup on Windows when OS handles release asynchronously.
      }
    }
  }

  return {
    ctx,
    homeDir: envState.homeDir,
    profileDir,
    host: bindHost,
    port: actualPort,
    url,
    entryUrl,
    stop,
  }
}
