import { lstatSync, mkdtempSync, mkdirSync, readlinkSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, posix, resolve, win32 } from 'node:path'

export type ApsisHostMode = 'prod' | 'dev' | 'clean' | 'custom'

export const VALID_APSIS_HOST_MODES: readonly ApsisHostMode[] = ['prod', 'dev', 'clean', 'custom'] as const

/** Fixed localhost port for daily dev mode (preserves browser/Electron localStorage across restarts). */
export const DEFAULT_APSIS_DEV_PORT = 3180

/** Preferred localhost port for installed prod mode (isolated from dev's 3180; falls back to ephemeral port if busy). */
export const DEFAULT_APSIS_PROD_PORT = 3181

/** Environment variable indicating the Host is running under `@apsis-ai/desktop`. */
export const APSIS_DESKTOP_SHELL_ENV = 'APSIS_DESKTOP_SHELL'

/** Opt-out flag keeping ambient host LLM env vars in `--mode clean` sandboxes when explicitly desired. */
export const APSIS_CLEAN_KEEP_AMBIENT_LLM_ENV = 'APSIS_CLEAN_KEEP_ENV'

const AMBIENT_LLM_ENV_EXACT = new Set<string>([
  'AI_GATEWAY_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_FEDERATION_RULE_ID',
  'ANTHROPIC_IDENTITY_TOKEN_FILE',
  'ANTHROPIC_OAUTH_TOKEN',
  'ANTHROPIC_ORGANIZATION_ID',
  'ANTHROPIC_SERVICE_ACCOUNT_ID',
  'ANTHROPIC_WORKSPACE_ID',
  'ANT_LING_API_KEY',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AZURE_OPENAI_API_KEY',
  'AZURE_OPENAI_BASE_URL',
  'AZURE_OPENAI_RESOURCE_NAME',
  'BASETEN_API_KEY',
  'CEREBRAS_API_KEY',
  'CLOUDFLARE_API_KEY',
  'COHERE_API_KEY',
  'COPILOT_GITHUB_TOKEN',
  'DASHSCOPE_API_KEY',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_BASE_URL',
  'FIREWORKS_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_CLOUD_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GROQ_API_KEY',
  'HF_TOKEN',
  'KIMI_API_KEY',
  'META_API_KEY',
  'MINIMAX_API_KEY',
  'MINIMAX_CN_API_KEY',
  'MISTRAL_API_KEY',
  'MOONSHOT_API_KEY',
  'NVIDIA_API_KEY',
  'OLLAMA_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENCODE_API_KEY',
  'OPENROUTER_API_KEY',
  'PERPLEXITY_API_KEY',
  'QWEN_TOKEN_PLAN_API_KEY',
  'QWEN_TOKEN_PLAN_CN_API_KEY',
  'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY',
  'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY',
  'QWEN_TOKEN_PLAN_TEAM_API_KEY',
  'QWEN_TOKEN_PLAN_TEAM_CN_API_KEY',
  'RADIUS_API_KEY',
  'SILICONFLOW_API_KEY',
  'TOGETHER_API_KEY',
  'TYPESAFE_API_KEY',
  'XAI_API_KEY',
  'XIAOMI_API_KEY',
  'XIAOMI_TOKEN_PLAN_AMS_API_KEY',
  'XIAOMI_TOKEN_PLAN_CN_API_KEY',
  'XIAOMI_TOKEN_PLAN_SGP_API_KEY',
  'ZAI_API_KEY',
  'ZAI_CODING_CN_API_KEY',
  'ZHIPU_API_KEY',
])

/**
 * Returns `true` when `envKey` is a well-known ambient LLM provider credential or endpoint
 * variable that would contaminate a fresh `--mode clean` zero-config onboarding sandbox.
 */
export function isAmbientLlmEnvKey(envKey: string): boolean {
  const upper = envKey.trim().toUpperCase()
  if (!upper || upper.startsWith('APSIS_') || upper.startsWith('DSH_')) return false
  return AMBIENT_LLM_ENV_EXACT.has(upper)
}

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
 * Matches `@deepseek-ai/dsh-deepseek-account` schema (`'darwin' | 'win32' | 'linux' | null`, DSH >= 0.3.0).
 */
export function resolveDeepSeekDesktopPlatform(
  desktopShell: boolean,
  platform: NodeJS.Platform = process.platform,
): 'darwin' | 'win32' | 'linux' | null {
  if (!desktopShell) return null
  return platform === 'darwin' || platform === 'win32' || platform === 'linux' ? platform : null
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
  if (/^(?:\\\\\?|\\\?\?)\\UNC\\/i.test(nativePath)) {
    return `\\\\${nativePath.slice(8)}`
  }
  if (/^(?:\\\\\?|\\\?\?)\\[a-zA-Z]:\\/.test(nativePath)) {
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
 * do not exist yet, throwing loudly on symlink loops (`ELOOP`), exceeded symlink hops,
 * or unreadable ancestor resolution failures (`EACCES`, etc.) so security guards fail closed.
 */
export function resolveCanonicalPathOrThrow(targetPath: string): string {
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
        throw new Error(
          `[apsis-host] Failed to resolve canonical path for "${targetPath}" at "${current}" (${String(code ?? 'ERR')}): ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }

      try {
        if (lstatSync(current).isSymbolicLink()) {
          if (symlinkHops >= MAX_DANGLING_SYMLINK_HOPS) {
            throw new Error(
              `[apsis-host] Refusing to use "${targetPath}": exceeded maximum symlink resolution hops (${String(MAX_DANGLING_SYMLINK_HOPS)}).`,
            )
          }
          const linkTarget = stripNativeExtendedPrefix(readlinkSync(current))
          let linkBaseDir = dirname(current)
          try {
            linkBaseDir = realpathNative(linkBaseDir)
          } catch {
            // Fall back to logical parent when ancestor directory is itself dangling.
          }
          current = resolve(linkBaseDir, linkTarget)
          symlinkHops += 1
          continue
        }
      } catch (linkErr) {
        if (linkErr instanceof Error && linkErr.message.startsWith('[apsis-host] Refusing')) {
          throw linkErr
        }
        // Not a readable symlink; walk up to parent.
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

/**
 * Resolve a filesystem path to its canonical physical path even when leaf directories
 * do not exist yet:
 * - Walks upward to the nearest existing ancestor, resolves symlinks/junctions/8.3 short names
 *   via `realpathSync.native`, and re-attaches non-existent tail segments.
 * - Follows dangling symlinks up to a bounded hop count so symlink aliases targeting
 *   non-existent paths inside `~/.dsh` cannot bypass isolation checks.
 */
export function resolveCanonicalPath(targetPath: string): string {
  try {
    return resolveCanonicalPathOrThrow(targetPath)
  } catch {
    return resolve(targetPath)
  }
}

function resolvePathForPlatform(targetPath: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return win32.resolve(targetPath)
  }
  return posix.resolve(targetPath.replace(/\\/g, '/'))
}

function joinPathForPlatform(base: string, segment: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return win32.join(base, segment)
  }
  return posix.join(base.replace(/\\/g, '/'), segment.replace(/\\/g, '/'))
}

function normalizePathForComparison(resolvedPath: string, platform: NodeJS.Platform): string {
  const normalized = platform === 'win32' ? resolvedPath : resolvedPath.replace(/\\/g, '/')
  const stripped = normalized.replace(/[\\/]+$/, '')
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
 * Fails closed when canonical path resolution fails (e.g., symlink loop or permission error).
 */
export function assertNotUpstreamDshHome(
  candidateHome: string,
  userHomeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
  resolveCanonical: (targetPath: string) => string = resolveCanonicalPathOrThrow,
): void {
  const upstreamDshHome = joinPathForPlatform(userHomeDir, '.dsh', platform)
  const logicalCandidate = normalizePathForComparison(
    resolvePathForPlatform(candidateHome, platform),
    platform,
  )
  const logicalUpstream = normalizePathForComparison(
    resolvePathForPlatform(upstreamDshHome, platform),
    platform,
  )
  const canonicalCandidate = normalizePathForComparison(resolveCanonical(candidateHome), platform)
  const canonicalUpstream = normalizePathForComparison(resolveCanonical(upstreamDshHome), platform)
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

export interface AssertIsolatedHostTargetPathOptions {
  readonly targetPath: string
  readonly label: string
  readonly userHomeDir?: string
  readonly platform?: NodeJS.Platform
  /**
   * When set, both the logical resolved path and the canonical physical path of `targetPath`
   * MUST stay strictly within `mustStayWithinDir` (blocks symlink/junction escapes out of the
   * approved isolated host home for isolated `.agents`, profile directories, and config files).
   */
  readonly mustStayWithinDir?: string
  /** Optional logical root path paired with `mustStayWithinDir` for logical containment checks. */
  readonly logicalRootDir?: string
  /** Optional canonical path resolver for deterministic virtual-path unit tests. */
  readonly resolveCanonical?: (targetPath: string) => string
}

/**
 * Secondary isolation check (H04) applied to derived `agentsHomeDir`, profile directories,
 * and profile configuration files prior to creation, loading, or migration:
 * 1. Fails closed on canonical path resolution errors (symlink loops / unreadable ancestors).
 * 2. Strictly forbids targeting `~/.dsh` (logically or via symlink/junction ancestors).
 * 3. When `mustStayWithinDir` is set, verifies both logical and physical containment.
 */
export function assertIsolatedHostTargetPath(options: AssertIsolatedHostTargetPathOptions): string {
  const platform = options.platform ?? process.platform
  const userHomeDir = options.userHomeDir ?? homedir()
  const resolveCanonical = options.resolveCanonical ?? resolveCanonicalPathOrThrow

  assertNotUpstreamDshHome(options.targetPath, userHomeDir, platform, resolveCanonical)
  const canonicalTarget = resolveCanonical(options.targetPath)

  if (options.mustStayWithinDir !== undefined) {
    const sep = platform === 'win32' ? '\\' : '/'
    const comparableCanonicalTarget = normalizePathForComparison(canonicalTarget, platform)
    const comparableCanonicalRoot = normalizePathForComparison(
      resolveCanonical(options.mustStayWithinDir),
      platform,
    )

    if (!isSameOrSubpath(comparableCanonicalTarget, comparableCanonicalRoot, sep)) {
      throw new Error(
        `[apsis-host] Refusing to use ${options.label} "${options.targetPath}" (resolves to "${canonicalTarget}"): ` +
          `target escapes isolated host root "${options.mustStayWithinDir}".`,
      )
    }

    const logicalRoot = options.logicalRootDir ?? options.mustStayWithinDir
    const comparableLogicalTarget = normalizePathForComparison(
      resolvePathForPlatform(options.targetPath, platform),
      platform,
    )
    const comparableLogicalRoot = normalizePathForComparison(
      resolvePathForPlatform(logicalRoot, platform),
      platform,
    )

    if (
      !isSameOrSubpath(comparableLogicalTarget, comparableLogicalRoot, sep) &&
      !isSameOrSubpath(comparableLogicalTarget, comparableCanonicalRoot, sep)
    ) {
      throw new Error(
        `[apsis-host] Refusing to use ${options.label} "${options.targetPath}": ` +
          `logical path escapes isolated host root "${logicalRoot}".`,
      )
    }
  }

  return canonicalTarget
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

  try {
    const canonicalHomeDir = assertIsolatedHostTargetPath({
      targetPath: homeDir,
      label: 'DSH_HOME',
      userHomeDir: baseUserHome,
    })

    // Clean sandbox NEVER reads external ~/.agents; prod/dev/custom share ~/.agents by default unless explicitly isolated.
    const shareExternal =
      options.mode === 'clean'
        ? false
        : (options.shareExternalAgents ?? process.env.APSIS_ISOLATE_AGENTS !== '1')

    const agentsHomeDir = shareExternal
      ? resolve(join(baseUserHome, '.agents'))
      : join(homeDir, '.agents')
    const isAgentsIsolated = !shareExternal

    // Secondary isolation check (H04) on derived `agentsHomeDir`:
    // - Shared `~/.agents` must never resolve into `~/.dsh`.
    // - Isolated `<homeDir>/.agents` must stay strictly confined inside `homeDir` (both logically & physically).
    assertIsolatedHostTargetPath({
      targetPath: agentsHomeDir,
      label: 'DSH_AGENTS_HOME',
      userHomeDir: baseUserHome,
      ...(isAgentsIsolated ? { mustStayWithinDir: homeDir } : {}),
    })

    return {
      mode: options.mode,
      homeDir,
      canonicalHomeDir,
      agentsHomeDir,
      isAgentsIsolated,
      isEphemeral,
    }
  } catch (err) {
    if (isEphemeral) {
      try {
        rmSync(homeDir, { recursive: true, force: true })
      } catch {
        // Best-effort cleanup of rejected ephemeral sandbox
      }
    }
    throw err
  }
}

/**
 * Create isolated directories and commit `DSH_HOME` / `DSH_AGENTS_HOME` directly onto `process.env`.
 */
export function commitIsolatedEnvironment(
  envState: IsolatedEnvResult,
  options?: { readonly userHomeDir?: string },
): IsolatedEnvResult {
  const userHomeDir = options?.userHomeDir ?? homedir()
  const canonicalHomeDir = assertIsolatedHostTargetPath({
    targetPath: envState.homeDir,
    label: 'DSH_HOME',
    userHomeDir,
  })
  assertIsolatedHostTargetPath({
    targetPath: envState.agentsHomeDir,
    label: 'DSH_AGENTS_HOME',
    userHomeDir,
    ...(envState.isAgentsIsolated ? { mustStayWithinDir: envState.homeDir } : {}),
  })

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
    canonicalHomeDir: resolveCanonicalPathOrThrow(envState.homeDir),
  }
}

/**
 * Compute and apply isolated process environment variables BEFORE importing `@deepseek-ai/*` boot modules.
 * Note: `dsh-app-boot` ignores `DSH_*` keys inside `.env` files, so `process.env.DSH_HOME` and `process.env.DSH_AGENTS_HOME`
 * must be committed directly onto `process.env`.
 */
export function applyIsolatedEnvironment(options: IsolatedEnvOptions): IsolatedEnvResult {
  return commitIsolatedEnvironment(resolveIsolatedEnvironment(options), {
    ...(options.userHomeDir !== undefined ? { userHomeDir: options.userHomeDir } : {}),
  })
}
