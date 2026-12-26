import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ProfilePnpmInvocation } from '@deepseek-ai/dsh-app-boot'
import { desktopPnpmInvocation } from './desktop-pnpm.js'
import { assertNotUpstreamDshHome, normalizeComparablePath } from './env.js'

interface DshBinModule {
  runCli(options?: { readonly packageManager?: ProfilePnpmInvocation }): Promise<void>
}

const STATELESS_ROOT_PROBES = new Set(['--version', '-V', '--help', '-h'])

export function resolvePackagedDshCliSupportDir(
  moduleDir = dirname(fileURLToPath(import.meta.url)),
): string {
  // Packaged layout: <resources>/host/lib/dsh-cli-entry.js -> <resources>/runtime
  return resolve(moduleDir, '..', '..', 'runtime')
}

export function isDirectDshCliEntry(
  argv1 = process.argv[1],
  modulePath = fileURLToPath(import.meta.url),
): boolean {
  return (
    typeof argv1 === 'string' &&
    argv1.length > 0 &&
    normalizeComparablePath(argv1) === normalizeComparablePath(modulePath)
  )
}

export function isStatelessDshCliProbe(argv: readonly string[]): boolean {
  if (argv.length === 0) return true
  if (argv.length === 1 && STATELESS_ROOT_PROBES.has(argv[0] ?? '')) return true
  if (argv.length === 2 && argv[0] === 'plugin' && (argv[1] === '--help' || argv[1] === '-h')) return true
  return false
}

function expandTildeHomePath(rawPath: string, userHomeDir: string): string {
  if (rawPath === '~') return userHomeDir
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(userHomeDir, rawPath.slice(2))
  }
  return rawPath
}

/**
 * Prevent packaged `dsh` invocations from silently falling back to or writing into the user's
 * personal upstream `~/.dsh` directory (D1-R3-01). Stateless metadata probes (`--version`, `--help`)
 * remain permitted without `DSH_HOME`; every stateful command requires an explicit isolated home.
 */
export function assertIsolatedPackagedDshCliHome(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  userHomeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): void {
  if (isStatelessDshCliProbe(argv)) return
  const rawHome = env.DSH_HOME?.trim() ?? ''
  if (rawHome.length === 0) {
    throw new Error(
      '[apsis-dsh-cli] Refusing to execute packaged dsh without an explicit isolated DSH_HOME (would fall back to upstream ~/.dsh).',
    )
  }
  const expandedHome = expandTildeHomePath(rawHome, userHomeDir)
  assertNotUpstreamDshHome(expandedHome, userHomeDir, platform)
}

export async function runPackagedDshCli(
  supportDir = resolvePackagedDshCliSupportDir(),
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  assertIsolatedPackagedDshCliHome(argv, env)
  const pnpmEntry = join(supportDir, 'pnpm', 'bin', 'pnpm.mjs')
  const binDir = join(supportDir, 'bin')
  const packageManager = existsSync(pnpmEntry)
    ? desktopPnpmInvocation(
        pnpmEntry,
        existsSync(binDir) ? binDir : undefined,
        process.execPath,
        env.PATH ?? '',
      )
    : undefined

  // Dynamic import resolves from this packaged Host's own node_modules/@deepseek-ai/dsh.
  const dshBinSpecifier = '@deepseek-ai/dsh/lib/bin.js'
  const mod = (await import(dshBinSpecifier)) as DshBinModule
  await mod.runCli(packageManager ? { packageManager } : undefined)
}

if (isDirectDshCliEntry()) {
  runPackagedDshCli().catch((error: unknown) => {
    const detail = error instanceof Error ? error.stack ?? error.message : String(error)
    process.stderr.write(`[apsis-dsh-cli] ${detail}\n`)
    process.exit(1)
  })
}
