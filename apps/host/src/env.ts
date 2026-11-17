import { mkdtempSync, mkdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export type ApsisHostMode = 'dev' | 'clean' | 'custom'

export interface IsolatedEnvOptions {
  readonly mode: ApsisHostMode
  /** Explicit home directory required when mode === 'custom', or optional override for 'dev'. */
  readonly customHome?: string
  /** Optional explicit user home directory for deterministic cross-platform unit testing. */
  readonly userHomeDir?: string
}

export interface IsolatedEnvResult {
  readonly mode: ApsisHostMode
  readonly homeDir: string
  readonly isEphemeral: boolean
}

/**
 * Normalize a filesystem path for safe equality comparison across platforms
 * (case-insensitive on win32/darwin, trailing-separator stripped).
 */
export function normalizeComparablePath(targetPath: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = resolve(targetPath).replace(/[\\/]+$/, '')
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
  if (
    normalizedCandidate === normalizedUpstream ||
    normalizedCandidate.startsWith(`${normalizedUpstream}${platform === 'win32' ? '\\' : '/'}`)
  ) {
    throw new Error(
      `[apsis-host] Refusing to use "${candidateHome}": upstream personal "~/.dsh" is strictly off-limits. ` +
        `Please use "~/.apsis-dev", "--mode clean", or a separate custom directory.`,
    )
  }
}

/**
 * Compute and apply isolated process environment variables BEFORE importing `@deepseek-ai/*` boot modules.
 * Note: `dsh-app-boot` ignores `DSH_*` keys inside `.env` files, so `process.env.DSH_HOME` must be set directly.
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

  process.env.DSH_HOME = homeDir
  if (process.env.DSH_TELEMETRY_DISABLED === undefined) {
    process.env.DSH_TELEMETRY_DISABLED = '1'
  }

  return {
    mode: options.mode,
    homeDir,
    isEphemeral,
  }
}
