import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, posix, resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { ProfilePnpmInvocation } from '@deepseek-ai/dsh-app-boot'
import { isMap, isSeq, parseDocument, type YAMLMap } from 'yaml'
import {
  APSIS_CLEAN_KEEP_AMBIENT_LLM_ENV,
  APSIS_DESKTOP_SHELL_ENV,
  assertIsolatedHostTargetPath,
  commitIsolatedEnvironment,
  isAmbientLlmEnvKey,
  normalizeComparablePath,
  resolveDefaultPreferredPort,
  resolveIsolatedEnvironment,
  type ApsisHostMode,
} from './env.js'
import {
  ApsisHostHomeLockError,
  HOST_HOME_LOCK_FILENAME,
  acquireHostHomeLock,
  type HostHomeLockHandle,
} from './home-lock.js'

/** Profile name dedicated to Apsis (avoids reserved official names: web, desktop, headless, sdk, acp). */
export const APSIS_PROFILE_NAME = 'apsis' as const

/**
 * Ordered bundle stack for a fresh Apsis profile.
 * Note: `initProfile` is write-once when `<profileDir>/package.json` already exists;
 * mount new Apsis capabilities inside `@apsis-ai/bundle-app/cordis.patch.yml` so existing profiles inherit them automatically.
 */
export const APSIS_DEFAULT_BUNDLES = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@apsis-ai/bundle-app',
] as const

/** Anchor pointing to `@apsis-ai/host/package.json` so runtime BFS discovers both `@deepseek-ai/*` and `@apsis-ai/*`. */
export const HOST_INSTALL_ANCHOR = fileURLToPath(new URL('../package.json', import.meta.url))

/**
 * Thrown when a second `bootApsisHost()` call attempts to start in the same Node process while
 * another Host instance is already starting or running (prevents overlapping `process.env` mutation).
 */
export class ApsisHostProcessBusyError extends Error {
  readonly code = 'APSIS_HOST_PROCESS_BUSY' as const
  readonly activeHomeDir: string
  readonly activeMode: ApsisHostMode
  readonly requestedMode: ApsisHostMode
  readonly requestedHomeDir: string | undefined

  constructor(options: {
    readonly activeHomeDir: string
    readonly activeMode: ApsisHostMode
    readonly requestedMode: ApsisHostMode
    readonly requestedHomeDir?: string
  }) {
    const reqPart = options.requestedHomeDir ? ` (requested "${options.requestedHomeDir}")` : ''
    super(
      `[apsis-host] Refusing concurrent in-process boot [mode=${options.requestedMode}]${reqPart}: ` +
        `this process already owns an active Apsis Host instance [mode=${options.activeMode}] at "${options.activeHomeDir}". ` +
        `Stop the active Host first or launch each home in a separate process.`,
    )
    this.name = 'ApsisHostProcessBusyError'
    this.activeHomeDir = options.activeHomeDir
    this.activeMode = options.activeMode
    this.requestedMode = options.requestedMode
    this.requestedHomeDir = options.requestedHomeDir
  }
}

/**
 * Thrown when an existing profile's `pnpm-workspace.yaml` explicitly conflicts with
 * `autoInstallPeers: false` or cannot be safely parsed.
 */
export class ApsisProfileWorkspacePolicyError extends Error {
  readonly code = 'APSIS_PROFILE_WORKSPACE_POLICY_CONFLICT' as const
  readonly workspacePath: string

  constructor(workspacePath: string, detail: string) {
    super(
      `[apsis-host] Profile workspace policy conflict in "${workspacePath}": ${detail} ` +
        `Set "autoInstallPeers: false" in "${workspacePath}" to prevent dynamic plugins from installing duplicate Cordis/React instances.`,
    )
    this.name = 'ApsisProfileWorkspacePolicyError'
    this.workspacePath = workspacePath
  }
}

interface ActiveInProcessHostRecord {
  readonly token: symbol
  readonly canonicalHomeDir: string
  readonly mode: ApsisHostMode
}

/** Process-level singleton guard preventing overlapping `bootApsisHost` calls from corrupting `process.env` (H02). */
let activeInProcessHost: ActiveInProcessHostRecord | null = null

const DEFAULT_PROFILE_PNPM_WORKSPACE = `packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n`

/** Ref-counted process-wide clean-mode ambient LLM env stripping so concurrent clean hosts do not prematurely restore keys. */
let activeCleanEnvStripCount = 0
const savedCleanAmbientLlmEnv = new Map<string, string>()

function acquireCleanAmbientLlmEnvStrip(): () => void {
  for (const key of Object.keys(process.env)) {
    const value = process.env[key]
    if (value !== undefined && isAmbientLlmEnvKey(key)) {
      if (!savedCleanAmbientLlmEnv.has(key)) {
        savedCleanAmbientLlmEnv.set(key, value)
      }
      delete process.env[key]
    }
  }
  activeCleanEnvStripCount += 1
  let released = false
  return () => {
    if (released) return
    released = true
    activeCleanEnvStripCount = Math.max(0, activeCleanEnvStripCount - 1)
    if (activeCleanEnvStripCount === 0 && savedCleanAmbientLlmEnv.size > 0) {
      for (const [key, previousValue] of savedCleanAmbientLlmEnv.entries()) {
        if (process.env[key] === undefined) {
          process.env[key] = previousValue
        }
      }
      savedCleanAmbientLlmEnv.clear()
    }
  }
}

export interface BootApsisHostOptions {
  readonly packageManager?: ProfilePnpmInvocation
  readonly mode?: ApsisHostMode
  readonly customHome?: string
  readonly shareExternalAgents?: boolean
  readonly host?: string
  readonly port?: number
  readonly openBrowser?: boolean
  /**
   * Explicitly mark whether this Host runs under `@apsis-ai/desktop`.
   * When omitted, inherits `process.env.APSIS_DESKTOP_SHELL`.
   */
  readonly desktopShell?: boolean
  /**
   * Keep ambient host LLM API key env vars (e.g. `OPENROUTER_API_KEY`) when running in `clean` mode.
   * Defaults to `false` in `clean` mode so clean sandboxes faithfully mirror a brand-new machine.
   */
  readonly preserveAmbientLlmEnv?: boolean
  readonly patchFiles?: readonly string[]
}

export interface BootedApsisHost {
  readonly mode: ApsisHostMode
  readonly ctx: Context
  readonly homeDir: string
  readonly agentsHomeDir: string
  readonly isAgentsIsolated: boolean
  readonly profileDir: string
  readonly host: string
  readonly port: number
  readonly url: string
  /** Authenticated entry URL carrying the launch login token issued by `authentication-token`. */
  readonly entryUrl: string
  stop(): Promise<void>
}

interface WebEntryUrlRecord {
  readonly label: string
  readonly url: string
  readonly open?: boolean
}

function isPortBindable(host: string, port: number): Promise<boolean> {
  return new Promise<boolean>((resolveBind) => {
    const probe = createNetServer()
    probe.unref()
    const finish = (ok: boolean): void => {
      probe.removeAllListeners()
      resolveBind(ok)
    }
    probe.once('error', () => {
      finish(false)
    })
    probe.once('listening', () => {
      probe.close(() => {
        finish(true)
      })
    })
    try {
      probe.listen({ host, port, exclusive: true })
    } catch {
      finish(false)
    }
  })
}

/**
 * Resolve the concrete bind port for a Host boot:
 * - Explicit `requestedPort` always wins.
 * - `prod` prefers `DEFAULT_APSIS_PROD_PORT` (3181) for durable localStorage across restarts,
 *   and falls back cleanly to ephemeral `0` if that port is already occupied.
 * - `dev` stays pinned to `DEFAULT_APSIS_DEV_PORT` (3180).
 * - `clean` and `custom` use ephemeral `0` so they never collide with `prod` or `dev`.
 */
export async function resolveHostBindPort(
  mode: ApsisHostMode,
  bindHost: string,
  requestedPort?: number,
): Promise<number> {
  if (requestedPort !== undefined) {
    return requestedPort
  }
  const preferred = resolveDefaultPreferredPort(mode)
  if (mode === 'prod' && preferred > 0) {
    const available = await isPortBindable(bindHost, preferred)
    return available ? preferred : 0
  }
  return preferred
}

const LEGACY_LLM_PI_ROW_ID = 'llm-pi-ai'
const LEGACY_LLM_PI_PACKAGE = '@deepseek-ai/dsh-llm-pi-ai'
const APSIS_LLM_PI_PACKAGE = '@apsis-ai/llm-pi'

const WIN32_RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const DEFAULT_RENAME_BACKOFF_MS = [15, 30, 60, 120, 240, 480] as const
const sharedRenameSleepBuf = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
  if (ms <= 0) return
  try {
    Atomics.wait(sharedRenameSleepBuf, 0, 0, ms)
  } catch {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      // Fallback spin only if Atomics.wait is restricted
    }
  }
}

function isTransientRenameLockError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' && WIN32_RETRYABLE_RENAME_CODES.has(code)
}

/** Profile-relative files and directories that `initProfile()` / boot / pnpm may read or create (H04). */
export const APSIS_PROFILE_ISOLATED_SUBPATHS = [
  'package.json',
  'pnpm-workspace.yaml',
  'cordis.patch.yml',
  '.npmrc',
  'compatibility.json',
  '.env',
  'node_modules',
] as const

/** Home-relative config files that boot / layered env / patch migration may read or write (H04). */
export const APSIS_HOME_ISOLATED_SUBPATHS = ['cordis.patch.yml', '.env'] as const

export interface AssertIsolatedProfileTargetsOptions {
  readonly mustStayWithinDir?: string
  readonly logicalRootDir?: string
  readonly userHomeDir?: string
  readonly platform?: NodeJS.Platform
  readonly resolveCanonical?: (targetPath: string) => string
}

/**
 * Validate `profileDir` AND every profile/home child file target that `initProfile()`,
 * `ensureProfileAutoInstallPeersDisabled()`, `migrateLegacyLlmPiPatch*()`, `loadLayeredEnv()`,
 * or pnpm may create, read, or mutate BEFORE calling upstream `initProfile()` (H04).
 *
 * Blocks both materialized and unmaterialized (dangling) symlink/junction escapes pointing into
 * `~/.dsh` or outside the isolated host root.
 */
export function assertIsolatedProfileTargets(
  profileDir: string,
  homeDir: string,
  options: AssertIsolatedProfileTargetsOptions = {},
): void {
  const mustStayWithinDir = options.mustStayWithinDir ?? homeDir
  const joinForPlatform =
    options.platform === undefined
      ? join
      : options.platform === 'win32'
        ? win32.join
        : posix.join
  const common = {
    mustStayWithinDir,
    ...(options.logicalRootDir !== undefined ? { logicalRootDir: options.logicalRootDir } : {}),
    ...(options.userHomeDir !== undefined ? { userHomeDir: options.userHomeDir } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.resolveCanonical !== undefined ? { resolveCanonical: options.resolveCanonical } : {}),
  }

  assertIsolatedHostTargetPath({
    targetPath: profileDir,
    label: 'profile directory',
    ...common,
  })

  for (const subpath of APSIS_PROFILE_ISOLATED_SUBPATHS) {
    assertIsolatedHostTargetPath({
      targetPath: joinForPlatform(profileDir, subpath),
      label: `profile ${subpath}`,
      ...common,
    })
  }

  for (const subpath of APSIS_HOME_ISOLATED_SUBPATHS) {
    assertIsolatedHostTargetPath({
      targetPath: joinForPlatform(homeDir, subpath),
      label: `home ${subpath}`,
      ...common,
    })
  }
}

export interface MigratePatchFileOptions {
  /** Override platform check in unit tests to simulate Windows `EBUSY`/`EPERM` rename contention on any OS. */
  readonly forceRetryOnLock?: boolean
  readonly backoffScheduleMs?: readonly number[]
  readonly renameImpl?: (src: string, dest: string) => void
  readonly mustStayWithinDir?: string
  readonly userHomeDir?: string
}

function resolvePreservedPosixMode(filePath: string): number {
  try {
    const st = statSync(filePath)
    if (typeof st.mode === 'number') {
      return st.mode & 0o777
    }
  } catch {
    // Fall back to private 0600 permissions if stat fails
  }
  return 0o600
}

function writeUtf8AtomicWithRetry(
  targetPath: string,
  content: string,
  options: MigratePatchFileOptions = {},
): void {
  const fileMode = resolvePreservedPosixMode(targetPath)
  const nonce = randomBytes(8).toString('hex')
  const tmpPath = `${targetPath}.${String(process.pid)}.${nonce}.tmp`
  const doRename = options.renameImpl ?? renameSync
  const shouldRetry = options.forceRetryOnLock ?? process.platform === 'win32'
  const schedule = options.backoffScheduleMs ?? DEFAULT_RENAME_BACKOFF_MS

  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: fileMode, flag: 'wx' })
    if (process.platform !== 'win32') {
      try {
        chmodSync(tmpPath, fileMode)
      } catch {
        // Best-effort exact POSIX permission preservation
      }
    }

    let attempt = 0
    while (true) {
      try {
        doRename(tmpPath, targetPath)
        return
      } catch (err) {
        if (!shouldRetry || !isTransientRenameLockError(err) || attempt >= schedule.length) {
          throw err
        }
        sleepSync(schedule[attempt]!)
        attempt += 1
      }
    }
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // Best-effort temp cleanup
    }
    throw err
  }
}

function rewriteLegacyLlmPiEntry(node: YAMLMap<unknown, unknown>): boolean {
  let changed = false
  if (node.get('id') === LEGACY_LLM_PI_ROW_ID && node.get('name') === LEGACY_LLM_PI_PACKAGE) {
    node.set('name', APSIS_LLM_PI_PACKAGE)
    changed = true
  }
  const inserted = node.get('insert', true)
  if (isSeq(inserted)) {
    for (const child of inserted.items) {
      if (isMap(child) && rewriteLegacyLlmPiEntry(child)) {
        changed = true
      }
    }
  }
  // Recurse into group `config` sequences (both explicit `group: true` inserts and group override rows).
  const configSeq = node.get('config', true)
  if (isSeq(configSeq)) {
    for (const child of configSeq.items) {
      if (isMap(child) && rewriteLegacyLlmPiEntry(child)) {
        changed = true
      }
    }
  }
  return changed
}

function anchorInsertedRelativePluginEntry(
  node: YAMLMap<unknown, unknown>,
  anchorBaseDir: string,
): boolean {
  let changed = false
  const name = node.get('name')
  if (
    typeof name === 'string' &&
    (name.startsWith('./') || name.startsWith('../') || name.startsWith('.\\') || name.startsWith('..\\'))
  ) {
    node.set('name', resolve(anchorBaseDir, name))
    changed = true
  }
  if (node.get('group') === true) {
    const groupConfig = node.get('config', true)
    if (isSeq(groupConfig)) {
      for (const child of groupConfig.items) {
        if (isMap(child) && anchorInsertedRelativePluginEntry(child, anchorBaseDir)) {
          changed = true
        }
      }
    }
  }
  return changed
}

/**
 * Pure YAML transform rewriting legacy `id: llm-pi-ai` entries from `@deepseek-ai/dsh-llm-pi-ai`
 * to `@apsis-ai/llm-pi` across top-level rows, `insert` lists, and nested `group: true` / sequence
 * `config` blocks while preserving comments, unrelated rows, and `!!js` tags.
 *
 * When `options.anchorBaseDir` is supplied and the patch is rewritten for staging in a separate
 * directory, any relative inserted plugin paths (`./...`, `../...`, including inside nested groups)
 * are resolved against `anchorBaseDir` so local overlay plugins continue to resolve identically.
 */
export function transformLegacyLlmPiPatchYaml(
  raw: string,
  options?: { readonly anchorBaseDir?: string },
): {
  readonly content: string
  readonly changed: boolean
} {
  if (!raw.includes(LEGACY_LLM_PI_PACKAGE)) {
    return { content: raw, changed: false }
  }

  const document = parseDocument(raw, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
  })
  if (document.errors.length > 0 || !isSeq(document.contents)) {
    return { content: raw, changed: false }
  }

  let changed = false
  for (const item of document.contents.items) {
    if (isMap(item) && rewriteLegacyLlmPiEntry(item)) {
      changed = true
    }
  }
  if (!changed) {
    return { content: raw, changed: false }
  }

  if (options?.anchorBaseDir) {
    for (const item of document.contents.items) {
      if (!isMap(item)) continue
      const inserted = item.get('insert', true)
      if (!isSeq(inserted)) continue
      for (const child of inserted.items) {
        if (isMap(child)) {
          anchorInsertedRelativePluginEntry(child, options.anchorBaseDir)
        }
      }
    }
  }

  return { content: String(document), changed: true }
}

/**
 * Idempotently migrate a specific `cordis.patch.yml` file in place using an atomic `wx` temp write,
 * preserved POSIX permissions (fallback `0o600`), and Windows `EBUSY`/`EPERM` rename retries.
 *
 * Returns `true` when the file was updated, `false` when already migrated or absent.
 */
export function migrateLegacyLlmPiPatchFile(
  patchPath: string,
  options: MigratePatchFileOptions = {},
): boolean {
  if (options.mustStayWithinDir !== undefined || options.userHomeDir !== undefined) {
    assertIsolatedHostTargetPath({
      targetPath: patchPath,
      label: 'cordis.patch.yml',
      ...(options.userHomeDir !== undefined ? { userHomeDir: options.userHomeDir } : {}),
      ...(options.mustStayWithinDir !== undefined
        ? { mustStayWithinDir: options.mustStayWithinDir }
        : {}),
    })
  }
  if (!existsSync(patchPath)) return false

  let raw: string
  try {
    raw = readFileSync(patchPath, 'utf8')
  } catch {
    return false
  }

  const transformed = transformLegacyLlmPiPatchYaml(raw)
  if (!transformed.changed) return false

  writeUtf8AtomicWithRetry(patchPath, transformed.content, options)
  return true
}

/**
 * Idempotently migrate an existing user profile's `<profileDir>/cordis.patch.yml`
 * from `@deepseek-ai/dsh-llm-pi-ai` to `@apsis-ai/llm-pi` for row `id: llm-pi-ai`,
 * preserving all user provider settings, comments, other rows, and `!!js` tags.
 *
 * Returns `true` when the file was updated, `false` when already migrated or absent.
 */
export function migrateLegacyLlmPiPatch(
  profileDir: string,
  options: MigratePatchFileOptions = {},
): boolean {
  return migrateLegacyLlmPiPatchFile(join(profileDir, 'cordis.patch.yml'), options)
}

/**
 * Prepare launch-time `--patch` overlays so any legacy `llm-pi-ai` row targeting
 * `@deepseek-ai/dsh-llm-pi-ai` is rewritten into an isolated ephemeral staging file
 * before entering `runProfile()` without mutating caller-owned external overlay files on disk.
 */
function prepareMigratedOverlayPatchFiles(patchFiles: readonly string[]): {
  readonly resolvedPatchFiles: string[]
  readonly stagingDir: string | undefined
} {
  if (patchFiles.length === 0) {
    return { resolvedPatchFiles: [], stagingDir: undefined }
  }

  const resolvedPatchFiles: string[] = []
  let stagingDir: string | undefined

  try {
    for (let idx = 0; idx < patchFiles.length; idx += 1) {
      const filePath = patchFiles[idx]!
      let raw: string
      try {
        raw = readFileSync(filePath, 'utf8')
      } catch {
        // Preserve original path so downstream loader reports the exact file error.
        resolvedPatchFiles.push(filePath)
        continue
      }

      const transformed = transformLegacyLlmPiPatchYaml(raw, {
        anchorBaseDir: dirname(resolve(filePath)),
      })
      if (!transformed.changed) {
        resolvedPatchFiles.push(filePath)
        continue
      }

      if (stagingDir === undefined) {
        stagingDir = mkdtempSync(join(tmpdir(), 'apsis-overlay-patch-'))
        if (process.platform !== 'win32') {
          try {
            chmodSync(stagingDir, 0o700)
          } catch {
            // Best-effort private staging directory permissions
          }
        }
      }

      const stagedPath = join(
        stagingDir,
        `overlay-${String(idx)}-${randomBytes(6).toString('hex')}.patch.yml`,
      )
      writeFileSync(stagedPath, transformed.content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      resolvedPatchFiles.push(stagedPath)
    }
  } catch (err) {
    if (stagingDir !== undefined) {
      try {
        rmSync(stagingDir, { recursive: true, force: true })
      } catch {
        // Best-effort cleanup
      }
    }
    throw err
  }

  return { resolvedPatchFiles, stagingDir }
}

/**
 * Await loader readiness and extract live HTTP origin & authenticated launch entry URL
 * from a booted Cordis Context.
 */
export async function resolveBootedHostEndpoints(
  ctx: Context,
  bindHost: string,
): Promise<{ readonly port: number; readonly url: string; readonly entryUrl: string }> {
  await (ctx as unknown as {
    get(name: 'loader'): { await(): Promise<void> } | undefined
  }).get('loader')?.await()

  const webServer = (ctx as unknown as {
    get(name: 'webServer'): { protocol: string; port: number; getOrigin(): string } | undefined
  }).get('webServer')

  if (!webServer) {
    throw new Error('[apsis-host] webServer service failed to mount on Host Context.')
  }

  const actualPort = webServer.port
  const origin =
    typeof webServer.getOrigin === 'function'
      ? webServer.getOrigin()
      : `${webServer.protocol}//${bindHost}:${String(actualPort)}`
  const url = `${origin}/`

  // Resolve the authenticated launch URL via `connection.authenticatedUrl()` (DSH 0.2.2-rc.3),
  // with forward-compatible fallback to the `webserver/entry-url` event (upstream post-rc.3).
  const webApp = (ctx as unknown as {
    get(name: 'webApp'): { getAdvertisedUrl(): string } | undefined
  }).get('webApp')
  const advertisedBaseUrl = typeof webApp?.getAdvertisedUrl === 'function' ? webApp.getAdvertisedUrl() : origin

  const connection = (ctx as unknown as {
    get(name: 'connection'): { authenticatedUrl?(baseUrl: string): string } | undefined
  }).get('connection')

  let entryUrl: string | undefined
  if (typeof connection?.authenticatedUrl === 'function') {
    entryUrl = connection.authenticatedUrl(advertisedBaseUrl)
  } else {
    const entries: WebEntryUrlRecord[] = []
    ;(ctx as unknown as {
      emit(target: unknown, event: 'webserver/entry-url', baseUrl: string, list: WebEntryUrlRecord[]): void
    }).emit(webServer, 'webserver/entry-url', advertisedBaseUrl, entries)
    entryUrl = entries.find(item => item.open)?.url ?? entries[0]?.url
  }

  return {
    port: actualPort,
    url,
    entryUrl: entryUrl ?? url,
  }
}

/**
 * Audit and enforce `autoInstallPeers: false` in `<profileDir>/pnpm-workspace.yaml` before
 * profile boot or dynamic plugin installation (H03):
 * - Missing file: creates a clean workspace file with `autoInstallPeers: false`.
 * - Missing `autoInstallPeers` key: safely migrates in-place (preserving comments and unrelated fields).
 * - Explicit `autoInstallPeers: false`: passes with zero disk writes.
 * - Explicit conflict (`true` / non-boolean) or invalid YAML: throws `ApsisProfileWorkspacePolicyError`.
 */
export function ensureProfileAutoInstallPeersDisabled(
  profileDir: string,
  options: MigratePatchFileOptions & {
    readonly mustStayWithinDir?: string
    readonly userHomeDir?: string
  } = {},
): { readonly status: 'ok' | 'migrated'; readonly workspacePath: string } {
  const workspacePath = join(profileDir, 'pnpm-workspace.yaml')
  assertIsolatedHostTargetPath({
    targetPath: workspacePath,
    label: 'profile pnpm-workspace.yaml',
    ...(options.userHomeDir !== undefined ? { userHomeDir: options.userHomeDir } : {}),
    ...(options.mustStayWithinDir !== undefined ? { mustStayWithinDir: options.mustStayWithinDir } : {}),
  })

  if (!existsSync(workspacePath)) {
    writeUtf8AtomicWithRetry(workspacePath, DEFAULT_PROFILE_PNPM_WORKSPACE, options)
    return { status: 'migrated', workspacePath }
  }

  let raw: string
  try {
    raw = readFileSync(workspacePath, 'utf8')
  } catch (err) {
    throw new ApsisProfileWorkspacePolicyError(
      workspacePath,
      `unable to read workspace file (${err instanceof Error ? err.message : String(err)}).`,
    )
  }

  const document = parseDocument(raw)
  if (document.errors.length > 0) {
    throw new ApsisProfileWorkspacePolicyError(
      workspacePath,
      `YAML syntax error (${document.errors[0]?.message ?? 'invalid YAML'}).`,
    )
  }

  if (document.contents === null || document.contents === undefined) {
    writeUtf8AtomicWithRetry(workspacePath, DEFAULT_PROFILE_PNPM_WORKSPACE, options)
    return { status: 'migrated', workspacePath }
  }

  if (!isMap(document.contents)) {
    throw new ApsisProfileWorkspacePolicyError(
      workspacePath,
      'expected a YAML mapping at the root of pnpm-workspace.yaml.',
    )
  }

  if (!document.has('autoInstallPeers')) {
    document.set('autoInstallPeers', false)
    const rendered = String(document)
    const nextContent = rendered.endsWith('\n') ? rendered : `${rendered}\n`
    writeUtf8AtomicWithRetry(workspacePath, nextContent, options)
    return { status: 'migrated', workspacePath }
  }

  const currentValue: unknown = document.get('autoInstallPeers')
  if (currentValue === false) {
    return { status: 'ok', workspacePath }
  }
  if (currentValue === undefined || currentValue === null) {
    document.set('autoInstallPeers', false)
    const rendered = String(document)
    const nextContent = rendered.endsWith('\n') ? rendered : `${rendered}\n`
    writeUtf8AtomicWithRetry(workspacePath, nextContent, options)
    return { status: 'migrated', workspacePath }
  }

  throw new ApsisProfileWorkspacePolicyError(
    workspacePath,
    `"autoInstallPeers" is set to ${JSON.stringify(currentValue)} instead of false.`,
  )
}

/**
 * Programmatically boot an isolated Apsis Host instance.
 */
export async function bootApsisHost(options: BootApsisHostOptions = {}): Promise<BootedApsisHost> {
  const mode = options.mode ?? 'dev'

  // Process-level singleton mutex (H02) enforced synchronously BEFORE any temp dir creation,
  // `process.env` write, or `await` so overlapping boots can never corrupt global environment.
  if (activeInProcessHost !== null) {
    let requestedCanonicalHome: string | undefined
    if (mode !== 'clean') {
      try {
        const preview = resolveIsolatedEnvironment({
          mode,
          customHome: options.customHome,
          shareExternalAgents: options.shareExternalAgents,
        })
        requestedCanonicalHome = preview.canonicalHomeDir
      } catch {
        // Fall through to report the active host busy error (or let explicit validation error surface if same-home check N/A).
      }
      if (
        requestedCanonicalHome !== undefined &&
        normalizeComparablePath(requestedCanonicalHome) ===
          normalizeComparablePath(activeInProcessHost.canonicalHomeDir)
      ) {
        throw new ApsisHostHomeLockError({
          lockPath: join(activeInProcessHost.canonicalHomeDir, HOST_HOME_LOCK_FILENAME),
          homeDir: activeInProcessHost.canonicalHomeDir,
          holderPid: process.pid,
          holderMode: activeInProcessHost.mode,
        })
      }
    }
    throw new ApsisHostProcessBusyError({
      activeHomeDir: activeInProcessHost.canonicalHomeDir,
      activeMode: activeInProcessHost.mode,
      requestedMode: mode,
      ...(requestedCanonicalHome !== undefined
        ? { requestedHomeDir: requestedCanonicalHome }
        : options.customHome !== undefined
          ? { requestedHomeDir: options.customHome }
          : {}),
    })
  }

  const resolvedEnv = resolveIsolatedEnvironment({
    mode,
    customHome: options.customHome,
    shareExternalAgents: options.shareExternalAgents,
  })

  const inProcessToken = Symbol('apsis-host-instance')
  activeInProcessHost = {
    token: inProcessToken,
    canonicalHomeDir: resolvedEnv.canonicalHomeDir,
    mode,
  }

  const hadDesktopShellOverride = options.desktopShell !== undefined
  const previousDesktopShellEnv = process.env[APSIS_DESKTOP_SHELL_ENV]
  const previousDshHome = process.env.DSH_HOME
  const previousDshAgentsHome = process.env.DSH_AGENTS_HOME
  const previousTelemetryDisabled = process.env.DSH_TELEMETRY_DISABLED
  let envCommitted = false
  let desktopShellApplied = false
  let layeredEnvAdditions: Array<readonly [string, string]> = []
  let releaseCleanAmbientEnvStrip: (() => void) | null = null

  const restoreLauncherEnv = (): void => {
    if (layeredEnvAdditions.length > 0) {
      const additions = layeredEnvAdditions
      layeredEnvAdditions = []
      for (const [key, expectedValue] of additions) {
        if (process.env[key] === expectedValue) {
          delete process.env[key]
        }
      }
    }
    if (releaseCleanAmbientEnvStrip !== null) {
      const release = releaseCleanAmbientEnvStrip
      releaseCleanAmbientEnvStrip = null
      release()
    }
    if (desktopShellApplied && hadDesktopShellOverride) {
      desktopShellApplied = false
      if (previousDesktopShellEnv === undefined) {
        delete process.env[APSIS_DESKTOP_SHELL_ENV]
      } else {
        process.env[APSIS_DESKTOP_SHELL_ENV] = previousDesktopShellEnv
      }
    }
    if (envCommitted) {
      envCommitted = false
      if (previousDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousDshHome
      if (previousDshAgentsHome === undefined) delete process.env.DSH_AGENTS_HOME
      else process.env.DSH_AGENTS_HOME = previousDshAgentsHome
      if (previousTelemetryDisabled === undefined) delete process.env.DSH_TELEMETRY_DISABLED
      else process.env.DSH_TELEMETRY_DISABLED = previousTelemetryDisabled
    }
  }

  let envState = resolvedEnv
  let homeLock: HostHomeLockHandle | undefined
  let bootedCtx: Context | undefined
  let overlayStagingDir: string | undefined

  const removeOverlayStagingDir = (): void => {
    if (overlayStagingDir === undefined) return
    const dirToRemove = overlayStagingDir
    overlayStagingDir = undefined
    try {
      rmSync(dirToRemove, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup of staged overlay temp dir
    }
  }

  let cleanupPromise: Promise<void> | undefined
  const cleanupBootResources = (): Promise<void> => {
    cleanupPromise ??= (async () => {
      let disposeError: unknown
      const ctxToDispose = bootedCtx
      bootedCtx = undefined
      try {
        if (ctxToDispose) {
          // Drain any in-flight HMR operation (e.g. initial `watchConfig` scan) BEFORE
          // `ctx.fiber.dispose()` transitions `Include` into disposing state, avoiding an
          // upstream AB-BA deadlock between `hmr` disposal and `reconcileProfile`.
          const hmr = (ctxToDispose as unknown as {
            get(name: 'hmr'): { operations?: Promise<unknown> } | undefined
          }).get('hmr')
          if (hmr?.operations) {
            for (let pass = 0; pass < 3; pass += 1) {
              const currentOp: Promise<unknown> | undefined = hmr.operations
              if (!currentOp) break
              let timer: ReturnType<typeof setTimeout> | undefined
              await Promise.race([
                Promise.resolve(currentOp).catch(() => undefined),
                new Promise<void>((resolveWait) => {
                  timer = setTimeout(resolveWait, 2_000)
                  timer.unref?.()
                }),
              ])
              if (timer !== undefined) clearTimeout(timer)
              if (hmr.operations === currentOp) break
            }
          }
          await ctxToDispose.fiber.dispose()
        }
      } catch (err) {
        disposeError = err
      } finally {
        removeOverlayStagingDir()
        homeLock?.release()
        homeLock = undefined
        restoreLauncherEnv()
        if (envState.isEphemeral) {
          try {
            rmSync(envState.homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
          } catch {
            // Best-effort cleanup on Windows when OS handles release asynchronously.
          }
        }
        if (activeInProcessHost?.token === inProcessToken) {
          activeInProcessHost = null
        }
      }
      if (disposeError !== undefined) {
        throw disposeError
      }
    })()
    return cleanupPromise
  }

  try {
    // Acquire exclusive physical `$DSH_HOME` lock BEFORE committing process.env, initializing profiles, or running migrations.
    homeLock = acquireHostHomeLock(envState.homeDir, { mode })
    envState = commitIsolatedEnvironment(envState)
    envCommitted = true
    if (options.desktopShell === true) {
      process.env[APSIS_DESKTOP_SHELL_ENV] = '1'
      desktopShellApplied = true
    } else if (options.desktopShell === false) {
      delete process.env[APSIS_DESKTOP_SHELL_ENV]
      desktopShellApplied = true
    }

    // In `clean` sandbox mode, strip ambient host LLM API keys (e.g. user-level OPENROUTER_API_KEY)
    // unless explicitly preserved, so clean runs faithfully reproduce a brand-new unconfigured machine.
    const shouldStripAmbientLlmEnv =
      mode === 'clean' &&
      options.preserveAmbientLlmEnv !== true &&
      process.env[APSIS_CLEAN_KEEP_AMBIENT_LLM_ENV] !== '1'
    if (shouldStripAmbientLlmEnv) {
      releaseCleanAmbientEnvStrip = acquireCleanAmbientLlmEnvStrip()
    }

    // Dynamic imports guarantee `process.env.DSH_HOME` and `process.env.DSH_AGENTS_HOME` are committed prior to module initialization.
    const { initProfile, loadLayeredEnv, loadProfileDirectory, reportSkippedBundles, resolveProfileDir } =
      await import('@deepseek-ai/dsh-app-boot')
    const { runProfile } = await import('@deepseek-ai/dsh/profile-boot')

    const profileDir = resolveProfileDir(APSIS_PROFILE_NAME, envState.homeDir)
    // Secondary isolation checks (H04) on `profileDir` AND all profile/home child targets
    // (`package.json`, `pnpm-workspace.yaml`, `cordis.patch.yml`, `.npmrc`, `compatibility.json`,
    // `.env`, `node_modules`) BEFORE upstream `initProfile()` can touch disk.
    assertIsolatedProfileTargets(profileDir, envState.homeDir, {
      mustStayWithinDir: envState.homeDir,
    })

    initProfile(profileDir, APSIS_DEFAULT_BUNDLES)
    // Post-init pre-write re-check & migration for profile `pnpm-workspace.yaml` `autoInstallPeers: false` (H03 + H04).
    ensureProfileAutoInstallPeersDisabled(profileDir, {
      mustStayWithinDir: envState.homeDir,
    })

    // Migrate both per-profile and home-level Apsis patches on disk (with pre-write isolation re-check).
    migrateLegacyLlmPiPatch(profileDir, {
      mustStayWithinDir: envState.homeDir,
    })
    migrateLegacyLlmPiPatchFile(join(envState.homeDir, 'cordis.patch.yml'), {
      mustStayWithinDir: envState.homeDir,
    })

    const profile = loadProfileDirectory('apsis', profileDir, HOST_INSTALL_ANCHOR)
    reportSkippedBundles('apsis', profile)
    if (profile.skippedBundles.length > 0) {
      const reasons = profile.skippedBundles.map(item => `${item.packageName} (${item.reason})`).join('; ')
      throw new Error(`[apsis-host] Required bundle(s) skipped during boot: ${reasons}`)
    }

    const bindHost = options.host ?? '127.0.0.1'
    const bindPort = await resolveHostBindPort(mode, bindHost, options.port)
    const innerArgs: string[] = ['--host', bindHost, '--port', String(bindPort)]
    if (options.openBrowser === false) {
      innerArgs.unshift('--no-open')
    }

    const preparedOverlays = prepareMigratedOverlayPatchFiles(options.patchFiles ?? [])
    overlayStagingDir = preparedOverlays.stagingDir

    const envKeysBeforeLayered = new Set(Object.keys(process.env))
    // In clean sandbox mode, anchor `.env` discovery to the fresh sandbox dir so a developer's
    // working-directory `.env` cannot re-inject LLM API keys into the clean profile.
    const launchEnvironment = loadLayeredEnv('apsis', shouldStripAmbientLlmEnv ? envState.homeDir : undefined)
    layeredEnvAdditions = Object.entries(process.env)
      .filter((entry): entry is [string, string] => !envKeysBeforeLayered.has(entry[0]) && entry[1] !== undefined)

    const booted = await runProfile({
      ...(options.packageManager && { packageManager: options.packageManager }),
      environment: launchEnvironment,
      profile: APSIS_PROFILE_NAME,
      resolvedProfile: {
        profile,
        installAnchor: HOST_INSTALL_ANCHOR,
      },
      patchFiles: preparedOverlays.resolvedPatchFiles,
      args: innerArgs,
    })

    // Keep the staged overlay files alive for the whole Host lifetime: DSH >= 0.2.2-rc.3 exposes
    // `profileContext.overlayPaths` and re-reads them from disk on every `readProfilePatches()`
    // (HMR reconcile, ui-mode switch, Plugin Manager writes). `cleanupBootResources()` removes them.

    bootedCtx = booted.ctx

    const endpoints = await resolveBootedHostEndpoints(booted.ctx, bindHost)

    return {
      mode,
      ctx: booted.ctx,
      homeDir: envState.homeDir,
      agentsHomeDir: envState.agentsHomeDir,
      isAgentsIsolated: envState.isAgentsIsolated,
      profileDir,
      host: bindHost,
      port: endpoints.port,
      url: endpoints.url,
      entryUrl: endpoints.entryUrl,
      stop: cleanupBootResources,
    }
  } catch (error) {
    try {
      await cleanupBootResources()
    } catch {
      // Preserve the primary startup error while ensuring ctx disposal, lock release, env restore, and temp cleanup ran.
    }
    throw error
  }
}
