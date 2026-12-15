import { lstatSync, mkdtempSync, mkdirSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

export type ApsisHostMode = 'prod' | 'dev' | 'clean' | 'custom'

export const VALID_APSIS_HOST_MODES: readonly ApsisHostMode[] = ['prod', 'dev', 'clean', 'custom'] as const

/** Fixed localhost port for daily dev mode (preserves browser/Electron localStorage across restarts). */
export const DEFAULT_APSIS_DEV_PORT = 3180

/** Preferred localhost port for installed prod mode (isolated from dev's 3180; falls back to ephemeral port if busy). */
export const DEFAULT_APSIS_PROD_PORT = 3181

/** Environment variable indicating the Host is running under `@apsis-ai/desktop`. */
export const APSIS_DESKTOP_SHELL_ENV = 'APSIS_DESKTOP_SHELL'

export function isApsisHostMode(value: unknown): value is ApsisHostMode {
  return value === 'prod' || value === 'dev' || value === 'clean' || value === 'custom'
}

/**
 * Resolve the preferred default bind port for an Apsis Host mode when no explicit `--port` is supplied.
 * - `prod`: `3181` (distinct from dev `3180`; callers may fall back to `0` if busy).
 * - `dev`: `3180` (fixed port for localStorage persistence).
 * - `clean` / `custom`: `0` (ephemeral free port to guarantee zero collision with prod/dev).
 */
export function resolveDefaultPreferredPort(mode: ApsisHostMode): number {
  switch (mode) {
    case 'prod':
      return DEFAULT_APSIS_PROD_PORT
    case 'dev':
      return DEFAULT_APSIS_DEV_PORT
    case 'clean':
    case 'custom':
      return 0
  }
}

/**
 * Resolve DeepSeek account's `desktopPlatform` identity value for the given shell/OS pair.
 * Matches `@deepseek-ai/dsh-deepseek-account` schema (`'darwin' | 'win32' | null`, rejecting `'linux'`).
 */
export function resolveDeepSeekDesktopPlatform(
  desktopShell: boolean,
  platform: NodeJS.Platform = process.platform,
): 'darwin' | 'win32' | null {
  if (!desktopShell) return null
  return platform === 'darwin' || platform === 'win32' ? platform : null
}

export interface IsolatedEnvOptions {
  readonly mode: ApsisHostMode
  /** Explicit home directory required when mode === 'custom', or optional override for 'prod'/'dev'. */
  readonly customHome?: string
  /** Optional explicit user home directory for deterministic cross-platform unit testing. */
  readonly userHomeDir?: string
  /**
   * Whether to share the external `~/.agents` directory (cross-tool shared skills & global instructions).
   * - `prod` / `dev` / `custom`: defaults to `true` (unless `APSIS_ISOLATE_AGENTS=1` is set).
   * - `clean`: always forced to `false` so clean sandboxes and automated tests stay 100% hermetic.
   */
  readonly shareExternalAgents?: boolean
}

export interface IsolatedEnvResult {
  readonly mode: ApsisHostMode
  readonly homeDir: string
  readonly canonicalHomeDir: string
  readonly agentsHomeDir: string
  readonly isAgentsIsolated: boolean
  readonly isEphemeral: boolean
}

const MAX_DANGLING_SYMLINK_HOPS = 40

function stripNativeExtendedPrefix(nativePath: string): string {
  if (/^\\\\\?\\UNC\\/i.test(nativePath)) {
    return `\\\\${nativePath.slice(8)}`
  }
  if (/^\\\\\?\\[a-zA-Z]:\\/.test(nativePath)) {
    return nativePath.slice(4)
  }
  return nativePath
}

function realpathNative(targetPath: string): string {
  const raw =
    typeof realpathSync.native === 'function' ? realpathSync.native(targetPath) : realpathSync(targetPath)
  return stripNativeExtendedPrefix(raw)
}

/**
 * Resolve a filesystem path to its canonical physical path even when leaf directories
 * do not exist yet:
 * - Walks upward to the nearest existing ancestor, resolves symlinks/junctions/8.3 short names
 *   via `realpathSync.native`, and re-attaches non-existent tail segments.
 * - Follows dangling symlinks up to a bounded hop count so symlink aliases targeting
 *   non-existent paths inside `~/.dsh` cannot bypass isolation checks.
 */
export function resolveCanonicalPath(targetPath: string): string {
  let current = resolve(targetPath)
  const tailSegments: string[] = []
  let symlinkHops = 0

  while (true) {
    try {
      const real = realpathNative(current)
      return tailSegments.length > 0 ? join(real, ...tailSegments.reverse()) : real
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return tailSegments.length > 0 ? join(current, ...tailSegments.reverse()) : current
      }

      if (symlinkHops < MAX_DANGLING_SYMLINK_HOPS) {
        try {
          if (lstatSync(current).isSymbolicLink()) {
            const linkTarget = readlinkSync(current)
            current = resolve(dirname(current), linkTarget)
            symlinkHops += 1
            continue
          }
        } catch {
          // Not a readable symlink; walk up to parent.
        }
      }

      const parent = dirname(current)
      if (parent === current) {
        return tailSegments.length > 0 ? join(current, ...tailSegments.reverse()) : current
      }
      tailSegments.push(basename(current))
      current = parent
    }
  }
}

function normalizePathForComparison(resolvedPath: string, platform: NodeJS.Platform): string {
  const stripped = resolvedPath.replace(/[\\/]+$/, '')
  return platform === 'win32' || platform === 'darwin' ? stripped.toLowerCase() : stripped
}

function isSameOrSubpath(candidate: string, base: string, sep: string): boolean {
  return candidate === base || candidate.startsWith(`${base}${sep}`)
}

/**
 * Normalize a filesystem path for safe equality comparison across platforms
 * (resolving existing ancestor symlinks/junctions, case-insensitive on win32/darwin, trailing-separator stripped).
 */
export function normalizeComparablePath(targetPath: string, platform: NodeJS.Platform = process.platform): string {
  return normalizePathForComparison(resolveCanonicalPath(targetPath), platform)
}

/**
 * Guardrail: strictly forbid Apsis from touching the user's personal upstream `~/.dsh` directory.
 * Checks BOTH logical resolved paths and ancestor-canonicalized physical paths so neither
 * symlinked `~/.dsh` nor symlink/junction ancestors pointing into `~/.dsh` can bypass the guard.
 */
export function assertNotUpstreamDshHome(
  candidateHome: string,
  userHomeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): void {
  const upstreamDshHome = join(userHomeDir, '.dsh')
  const logicalCandidate = normalizePathForComparison(resolve(candidateHome), platform)
  const logicalUpstream = normalizePathForComparison(resolve(upstreamDshHome), platform)
  const canonicalCandidate = normalizeComparablePath(candidateHome, platform)
  const canonicalUpstream = normalizeComparablePath(upstreamDshHome, platform)
  const sep = platform === 'win32' ? '\\' : '/'
  if (
    isSameOrSubpath(logicalCandidate, logicalUpstream, sep) ||
    isSameOrSubpath(canonicalCandidate, canonicalUpstream, sep) ||
    isSameOrSubpath(canonicalCandidate, logicalUpstream, sep)
  ) {
    throw new Error(
      `[apsis-host] Refusing to use "${candidateHome}": upstream personal "~/.dsh" is strictly off-limits. ` +
        `Please use "~/.apsis", "~/.apsis-dev", "--mode clean", or a separate custom directory.`,
    )
  }
}

/**
 * Resolve isolated directory paths and enforce the `~/.dsh` guardrail WITHOUT mutating `process.env`.
 */
export function resolveIsolatedEnvironment(options: IsolatedEnvOptions): IsolatedEnvResult {
  const baseUserHome = options.userHomeDir ?? homedir()
  let homeDir: string
  let isEphemeral = false

  if (options.customHome !== undefined && options.customHome.trim() === '') {
    throw new Error('[apsis-host] customHome must be a non-empty path when provided.')
  }

  switch (options.mode) {
    case 'prod': {
      homeDir = resolve(options.customHome?.trim() ?? join(baseUserHome, '.apsis'))
      break
    }
    case 'dev': {
      homeDir = resolve(options.customHome?.trim() ?? join(baseUserHome, '.apsis-dev'))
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
      homeDir = resolve(options.customHome.trim())
      break
    }
  }

  assertNotUpstreamDshHome(homeDir, baseUserHome)
  const canonicalHomeDir = resolveCanonicalPath(homeDir)

  // Clean sandbox NEVER reads external ~/.agents; prod/dev/custom share ~/.agents by default unless explicitly isolated.
  const shareExternal =
    options.mode === 'clean'
      ? false
      : (options.shareExternalAgents ?? process.env.APSIS_ISOLATE_AGENTS !== '1')

  const agentsHomeDir = shareExternal
    ? resolve(join(baseUserHome, '.agents'))
    : join(homeDir, '.agents')
  const isAgentsIsolated = !shareExternal

  return {
    mode: options.mode,
    homeDir,
    canonicalHomeDir,
    agentsHomeDir,
    isAgentsIsolated,
    isEphemeral,
  }
}

/**
 * Create isolated directories and commit `DSH_HOME` / `DSH_AGENTS_HOME` directly onto `process.env`.
 */
export function commitIsolatedEnvironment(envState: IsolatedEnvResult): IsolatedEnvResult {
  mkdirSync(envState.homeDir, { recursive: true })
  if (envState.isAgentsIsolated) {
    mkdirSync(envState.agentsHomeDir, { recursive: true })
  }

  process.env.DSH_HOME = envState.homeDir
  process.env.DSH_AGENTS_HOME = envState.agentsHomeDir
  if (process.env.DSH_TELEMETRY_DISABLED === undefined) {
    process.env.DSH_TELEMETRY_DISABLED = '1'
  }

  return {
    ...envState,
    canonicalHomeDir: resolveCanonicalPath(envState.homeDir),
  }
}

/**
 * Compute and apply isolated process environment variables BEFORE importing `@deepseek-ai/*` boot modules.
 * Note: `dsh-app-boot` ignores `DSH_*` keys inside `.env` files, so `process.env.DSH_HOME` and `process.env.DSH_AGENTS_HOME`
 * must be committed directly onto `process.env`.
 */
export function applyIsolatedEnvironment(options: IsolatedEnvOptions): IsolatedEnvResult {
  return commitIsolatedEnvironment(resolveIsolatedEnvironment(options))
}
