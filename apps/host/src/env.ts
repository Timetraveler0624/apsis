import { existsSync, mkdtempSync, mkdirSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export type ApsisHostMode = 'dev' | 'clean' | 'custom'

export interface IsolatedEnvOptions {
  readonly mode: ApsisHostMode
  /** Explicit home directory required when mode === 'custom', or optional override for 'dev'. */
  readonly customHome?: string
  /** Optional explicit user home directory for deterministic cross-platform unit testing. */
  readonly userHomeDir?: string
  /**
   * Whether to share the external `~/.agents` directory (cross-tool shared skills & global instructions).
   * - `dev` / `custom`: defaults to `true` (unless `APSIS_ISOLATE_AGENTS=1` is set).
   * - `clean`: always forced to `false` so clean sandboxes and automated tests stay 100% hermetic.
   */
  readonly shareExternalAgents?: boolean
}

export interface IsolatedEnvResult {
  readonly mode: ApsisHostMode
  readonly homeDir: string
  readonly agentsHomeDir: string
  readonly isAgentsIsolated: boolean
  readonly isEphemeral: boolean
}

function tryRealpath(targetPath: string): string {
  if (!existsSync(targetPath)) return resolve(targetPath)
  try {
    return realpathSync(targetPath)
  } catch {
    return resolve(targetPath)
  }
}

/**
 * Normalize a filesystem path for safe equality comparison across platforms
 * (resolving symlinks/junctions when present, case-insensitive on win32/darwin, trailing-separator stripped).
 */
export function normalizeComparablePath(targetPath: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = tryRealpath(targetPath).replace(/[\\/]+$/, '')
  return platform === 'win32' || platform === 'darwin' ? resolved.toLowerCase() : resolved
}

/**
 * Guardrail: strictly forbid Apsis from touching the user's personal upstream `~/.dsh` directory.
 */
export function assertNotUpstreamDshHome(
  candidateHome: string,
  userHomeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): void {
  const upstreamDshHome = join(userHomeDir, '.dsh')
  const normalizedCandidate = normalizeComparablePath(candidateHome, platform)
  const normalizedUpstream = normalizeComparablePath(upstreamDshHome, platform)
  const sep = platform === 'win32' ? '\\' : '/'
  if (
    normalizedCandidate === normalizedUpstream ||
    normalizedCandidate.startsWith(`${normalizedUpstream}${sep}`)
  ) {
    throw new Error(
      `[apsis-host] Refusing to use "${candidateHome}": upstream personal "~/.dsh" is strictly off-limits. ` +
        `Please use "~/.apsis-dev", "--mode clean", or a separate custom directory.`,
    )
  }
}

/**
 * Compute and apply isolated process environment variables BEFORE importing `@deepseek-ai/*` boot modules.
 * Note: `dsh-app-boot` ignores `DSH_*` keys inside `.env` files, so `process.env.DSH_HOME` and `process.env.DSH_AGENTS_HOME`
 * must be committed directly onto `process.env`.
 */
export function applyIsolatedEnvironment(options: IsolatedEnvOptions): IsolatedEnvResult {
  const baseUserHome = options.userHomeDir ?? homedir()
  let homeDir: string
  let isEphemeral = false

  switch (options.mode) {
    case 'dev': {
      homeDir = resolve(options.customHome ?? join(baseUserHome, '.apsis-dev'))
      break
    }
    case 'clean': {
      homeDir = mkdtempSync(join(tmpdir(), 'apsis-clean-'))
      isEphemeral = true
      break
    }
    case 'custom': {
      if (!options.customHome || options.customHome.trim() === '') {
        throw new Error('[apsis-host] customHome must be provided when mode is "custom".')
      }
      homeDir = resolve(options.customHome)
      break
    }
  }

  assertNotUpstreamDshHome(homeDir, baseUserHome)
  mkdirSync(homeDir, { recursive: true })

  // Clean sandbox NEVER reads external ~/.agents; dev/custom share ~/.agents by default unless explicitly isolated.
  const shareExternal =
    options.mode === 'clean'
      ? false
      : (options.shareExternalAgents ?? process.env.APSIS_ISOLATE_AGENTS !== '1')

  const agentsHomeDir = shareExternal
    ? resolve(join(baseUserHome, '.agents'))
    : join(homeDir, '.agents')
  const isAgentsIsolated = !shareExternal

  if (isAgentsIsolated) {
    mkdirSync(agentsHomeDir, { recursive: true })
  }

  process.env.DSH_HOME = homeDir
  process.env.DSH_AGENTS_HOME = agentsHomeDir
  if (process.env.DSH_TELEMETRY_DISABLED === undefined) {
    process.env.DSH_TELEMETRY_DISABLED = '1'
  }

  return {
    mode: options.mode,
    homeDir,
    agentsHomeDir,
    isAgentsIsolated,
    isEphemeral,
  }
}
