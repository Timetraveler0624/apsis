import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs'
import { open as fsOpen } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import {
  canonicalizePathWithNativeRealpath,
  isSubpathOrSameCanonical,
  isTransientFsLockError,
  isUncNetworkPath,
  isWindowsReservedDeviceName,
  readUtf8SyncWithRetry,
  renameSyncWithRetry,
  validateApsisExternalPath,
  writeJsonAtomicSync,
  writeUtf8AtomicSync,
} from '@apsis-ai/core-infra'
import { isSkillName } from '@deepseek-ai/dsh-skill'
import type {
  AgentDefaultMode,
  AgentProfileRecord,
  AgentProfileSummary,
  CreateAgentProfileInput,
  CustomBundleBackupSummary,
  PersistedAgentProfilesFile,
  PersonaReadResult,
  PersonaSourceConfig,
  PersonaStatusView,
  SkillFilterConfig,
  UpdateAgentProfileInput,
} from './types.js'

const SAFE_AGENT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/
const SAFE_BUNDLE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/

/** Maximum persona content size loaded into prompt/cache (matches upstream `agent-instructions` 64 KiB cap). */
export const MAX_PERSONA_BYTES = 64 * 1024

/** Default async refresh timeout for external persona files so remote mounts never hang the Host. */
export const DEFAULT_EXTERNAL_PERSONA_TIMEOUT_MS = 4_000

const PRIVATE_FILE_MODE = 0o600
const EXTERNAL_CACHE_REFRESH_COOLDOWN_MS = 2_000

const KNOWN_TOP_LEVEL_KEYS = new Set(['schemaVersion', 'activeAgentId', 'profiles'])
const KNOWN_PROFILE_KEYS = new Set([
  'agentId',
  'displayName',
  'avatar',
  'accentColor',
  'bio',
  'personaSource',
  'primaryModel',
  'defaultWorkspace',
  'defaultMode',
  'skillFilter',
  'createdAt',
  'updatedAt',
])

/** Curated warm low-saturation accent palette aligned with Apsis VISION.md. */
export const DEFAULT_ACCENT_PALETTE: readonly string[] = [
  '#6E8EF5',
  '#D98A6C',
  '#5BA897',
  '#9B7EDE',
  '#D4A359',
  '#C97B96',
  '#5C9EAD',
  '#7D9D74',
]

export type AgentProfileErrorCode =
  | 'APSIS_AGENT_BAD_REQUEST'
  | 'APSIS_AGENT_NOT_FOUND'
  | 'APSIS_AGENT_CONFLICT'
  | 'APSIS_AGENT_SESSION_LOCKED'
  | 'APSIS_AGENT_SESSION_BUSY'
  | 'APSIS_AGENT_NO_REGENERABLE_TURN'
  | 'APSIS_REGENERATE_TOOL_TURN_FORBIDDEN'
  | 'APSIS_AGENT_FORBIDDEN_PATH'
  | 'APSIS_AGENT_READONLY_STORAGE'

export class AgentProfileError extends Error {
  readonly code: AgentProfileErrorCode
  readonly statusCode: 400 | 403 | 404 | 409

  constructor(
    message: string,
    code: AgentProfileErrorCode,
    statusCode: 400 | 403 | 404 | 409 = 400,
  ) {
    super(message)
    this.name = 'AgentProfileError'
    this.code = code
    this.statusCode = statusCode
  }
}

export class AgentSessionLockedError extends AgentProfileError {
  constructor(sessionId: string, detail?: string) {
    super(
      detail ??
        `Session "${sessionId}" has already started; agent identity and mode preset are locked for this session.`,
      'APSIS_AGENT_SESSION_LOCKED',
      409,
    )
    this.name = 'AgentSessionLockedError'
  }
}

export function assertSafeAgentSlug(raw: string): string {
  const trimmed = raw.trim()
  if (!SAFE_AGENT_SLUG_RE.test(trimmed)) {
    throw new AgentProfileError(
      `Invalid agentId "${raw}": expected 1-48 lowercase ASCII letters, digits, hyphens, or underscores starting with [a-z0-9].`,
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  if (isWindowsReservedDeviceName(trimmed)) {
    throw new AgentProfileError(
      `Invalid agentId "${raw}": Windows reserved device names (con, prn, aux, nul, com1-com9, lpt1-lpt9) are not allowed.`,
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  return trimmed
}

export function assertSafeBundleId(raw: string): string {
  const trimmed = raw.trim()
  if (!SAFE_BUNDLE_ID_RE.test(trimmed)) {
    throw new AgentProfileError(
      `Invalid custom bundleId "${raw}": expected 1-64 lowercase ASCII letters, digits, hyphens, or underscores.`,
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  if (isWindowsReservedDeviceName(trimmed)) {
    throw new AgentProfileError(
      `Invalid custom bundleId "${raw}": Windows reserved device names are not allowed.`,
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  return trimmed
}

export interface ExternalPathValidationOptions {
  readonly allowUncPaths?: boolean
}

export function validateExternalPersonaFilePath(
  rawPath: string,
  dshHomeDir: string,
  userHomeDir = homedir(),
  options: ExternalPathValidationOptions = {},
): string {
  const res = validateApsisExternalPath({
    rawPath,
    requireMarkdownExtension: true,
    allowUncPaths: options.allowUncPaths ?? false,
    forbiddenRoots: [
      {
        rootDir: join(userHomeDir, '.dsh'),
        label: '~/.dsh',
        statusCode: 403,
        detail: `Path "${rawPath}" points inside personal upstream ~/.dsh, which is strictly off-limits.`,
      },
      {
        rootDir: join(dshHomeDir, 'memory'),
        label: '$DSH_HOME/memory',
        statusCode: 400,
        detail: `Path "${rawPath}" points inside $DSH_HOME/memory (already managed by @apsis-ai/memory); link a standalone persona .md file instead.`,
      },
    ],
  })

  if (!res.ok) {
    const code: AgentProfileErrorCode =
      res.reason === 'invalid_path' || res.reason === 'invalid_extension'
        ? 'APSIS_AGENT_BAD_REQUEST'
        : 'APSIS_AGENT_FORBIDDEN_PATH'
    throw new AgentProfileError(res.message, code, res.statusCode)
  }

  return res.resolvedPath
}

export function validateDefaultWorkspacePath(
  rawPath: string,
  userHomeDir = homedir(),
  options: ExternalPathValidationOptions = {},
): string {
  const res = validateApsisExternalPath({
    rawPath,
    requireMarkdownExtension: false,
    allowUncPaths: options.allowUncPaths ?? false,
    forbiddenRoots: [
      {
        rootDir: join(userHomeDir, '.dsh'),
        label: '~/.dsh',
        statusCode: 403,
        detail: `Default workspace "${rawPath}" cannot point inside upstream ~/.dsh.`,
      },
    ],
  })

  if (!res.ok) {
    const code: AgentProfileErrorCode =
      res.reason === 'invalid_path' ? 'APSIS_AGENT_BAD_REQUEST' : 'APSIS_AGENT_FORBIDDEN_PATH'
    throw new AgentProfileError(res.message, code, res.statusCode)
  }

  return res.resolvedPath
}

/**
 * Decode up to `maxBytes` of UTF-8 cleanly without splitting a trailing multi-byte code point.
 */
function decodeBoundedUtf8(buf: Buffer, bytesRead: number, maxBytes: number): {
  readonly content: string
  readonly truncated: boolean
} {
  const truncated = bytesRead > maxBytes
  let end = Math.min(bytesRead, maxBytes)
  if (truncated && end > 0) {
    // Walk back past any incomplete trailing UTF-8 continuation/leading sequence
    let lead = end - 1
    while (lead >= 0 && (buf[lead]! & 0xc0) === 0x80 && end - lead < 4) {
      lead -= 1
    }
    if (lead >= 0) {
      const first = buf[lead]!
      let expectedLen = 1
      if ((first & 0xe0) === 0xc0) expectedLen = 2
      else if ((first & 0xf0) === 0xe0) expectedLen = 3
      else if ((first & 0xf8) === 0xf0) expectedLen = 4
      if (lead + expectedLen > end) {
        end = lead
      }
    }
  }
  const content = buf.subarray(0, end).toString('utf8').replace(/^\uFEFF/, '')
  return { content, truncated }
}

function readBoundedUtf8Sync(
  filePath: string,
  maxBytes = MAX_PERSONA_BYTES,
): { readonly content: string; readonly truncated: boolean } {
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(maxBytes + 1)
    let offset = 0
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, offset)
      if (n <= 0) break
      offset += n
    }
    return decodeBoundedUtf8(buf, offset, maxBytes)
  } finally {
    closeSync(fd)
  }
}

async function readBoundedUtf8Async(
  filePath: string,
  maxBytes = MAX_PERSONA_BYTES,
  timeoutMs = DEFAULT_EXTERNAL_PERSONA_TIMEOUT_MS,
): Promise<{ readonly content: string; readonly truncated: boolean; readonly mtimeMs: number; readonly size: number }> {
  let timedOut = false
  let handle: Awaited<ReturnType<typeof fsOpen>> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const work = (async () => {
    handle = await fsOpen(filePath, 'r')
    if (timedOut) {
      await handle.close().catch(() => {})
      throw new Error(`Timed out reading external persona file "${filePath}" after ${String(timeoutMs)}ms.`)
    }
    const st = await handle.stat()
    if (!st.isFile()) {
      throw new Error(`External persona path "${filePath}" is not a regular file.`)
    }
    const buf = Buffer.allocUnsafe(maxBytes + 1)
    let offset = 0
    while (offset < buf.length) {
      if (timedOut) {
        throw new Error(`Timed out reading external persona file "${filePath}" after ${String(timeoutMs)}ms.`)
      }
      const res = await handle.read(buf, offset, buf.length - offset, offset)
      if (res.bytesRead <= 0) break
      offset += res.bytesRead
    }
    const decoded = decodeBoundedUtf8(buf, offset, maxBytes)
    const closedHandle = handle
    handle = undefined
    await closedHandle.close().catch(() => {})
    return {
      ...decoded,
      mtimeMs: st.mtimeMs,
      size: st.size,
    }
  })()

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      const pending = handle
      handle = undefined
      void pending?.close().catch(() => {})
      reject(
        new Error(
          `Timed out reading external persona file "${filePath}" after ${String(timeoutMs)}ms.`,
        ),
      )
    }, Math.max(100, timeoutMs))
    timer.unref?.()
  })

  try {
    return await Promise.race([work, timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (handle !== undefined) {
      const remaining = handle
      handle = undefined
      await remaining.close().catch(() => {})
    }
  }
}

function normalizeSkillList(list: readonly string[] | undefined): readonly string[] | undefined {
  if (!list) return undefined
  const out: string[] = []
  for (const item of list) {
    const trimmed = item.trim()
    if (!trimmed) continue
    if (!isSkillName(trimmed)) {
      throw new AgentProfileError(
        `Invalid skill name "${item}" in skillFilter (expected kebab-case skill name).`,
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }
    if (!out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

function normalizeSkillFilter(filter: SkillFilterConfig | undefined): SkillFilterConfig | undefined {
  if (!filter) return undefined
  const chatAllowedSkills = normalizeSkillList(filter.chatAllowedSkills)
  const blockedSkills = normalizeSkillList(filter.blockedSkills)
  if (chatAllowedSkills === undefined && blockedSkills === undefined) return undefined
  return {
    ...(chatAllowedSkills !== undefined ? { chatAllowedSkills } : {}),
    ...(blockedSkills !== undefined ? { blockedSkills } : {}),
  }
}

function normalizeAccentColor(raw: string | undefined, indexSeed: number): string {
  const trimmed = (raw ?? '').trim()
  if (HEX_COLOR_RE.test(trimmed)) return trimmed.toUpperCase()
  return DEFAULT_ACCENT_PALETTE[indexSeed % DEFAULT_ACCENT_PALETTE.length]!
}

function normalizeDefaultMode(raw: unknown, fallback: AgentDefaultMode = 'task'): AgentDefaultMode {
  return raw === 'chat' || raw === 'task' ? raw : fallback
}

function extractUnknownFields(
  obj: Record<string, unknown>,
  knownKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const extras: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (!knownKeys.has(k) && v !== undefined) {
      extras[k] = v
    }
  }
  return extras
}

function joinWarnings(...parts: readonly (string | undefined)[]): string | undefined {
  const clean = parts.map(p => p?.trim()).filter((p): p is string => Boolean(p))
  return clean.length > 0 ? clean.join(' ') : undefined
}

export function isSameCanonicalPath(pathA: string, pathB: string): boolean {
  if (isUncNetworkPath(pathA) || isUncNetworkPath(pathB)) {
    const a = resolve(pathA)
    const b = resolve(pathB)
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  }
  const a = canonicalizePathWithNativeRealpath(pathA).canonicalPath
  const b = canonicalizePathWithNativeRealpath(pathB).canonicalPath
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

interface ExternalPersonaCacheMeta {
  readonly sourceFilePath: string
  readonly sha256: string
  readonly mtimeMs: number
  readonly size?: number
  readonly truncated?: boolean
  readonly syncedAt: string
}

interface ExternalPersonaMemoryEntry {
  readonly filePath: string
  readonly result: PersonaReadResult
  readonly checkedAtMs: number
  readonly sourceMtimeMs?: number
  readonly sourceSize?: number
}

export interface AgentProfileStoreOptions {
  readonly dshHomeDir: string
  readonly userHomeDir?: string
  readonly defaultAgentId?: string
  /** Optional dynamic getter so volatile `defaultAgentId` changes take effect live. */
  readonly getDefaultAgentId?: () => string
  /** Optional dynamic getter for §5-③ `allowUncExternalPersona` toggle (default `false`). */
  readonly getAllowUncExternalPersona?: () => boolean
  /** Optional callback invoked when an async external persona refresh updates cached content/status. */
  readonly onExternalCacheUpdated?: (agentId: string) => void
}

export class AgentProfileStore {
  readonly dshHomeDir: string
  readonly agentsRootDir: string
  readonly profilesFilePath: string
  readonly customBundlesRootDir: string
  readonly customBundleBackupsDir: string
  private readonly userHomeDir: string
  private readonly staticDefaultAgentId: string
  private readonly defaultAgentIdGetter?: () => string
  private readonly allowUncGetter?: () => boolean
  private readonly onExternalCacheUpdated?: (agentId: string) => void

  // In-memory registry cache (`P3-P0-03`) keyed by `(mtimeMs, size)`
  private cachedState: PersistedAgentProfilesFile | null = null
  private cachedMtimeMs: number | null = null
  private cachedSize: number | null = null
  private cachedTopLevelExtras: Record<string, unknown> = {}
  private cachedProfileExtras = new Map<string, Record<string, unknown>>()
  private degradedReadOnlyReason: 'corrupt' | 'future_schema' | 'io_error' | null = null
  private lastStoreError: string | null = null

  // In-memory external persona cache & in-flight async refreshes (`A-P1-02`, `P3R2-P1-06`)
  private readonly externalMemoryCache = new Map<string, ExternalPersonaMemoryEntry>()
  private readonly inFlightExternalRefreshes = new Map<
    string,
    {
      readonly filePath: string
      readonly generation: number
      readonly promise: Promise<PersonaReadResult>
    }
  >()
  private readonly personaLinkGeneration = new Map<string, number>()

  constructor(options: AgentProfileStoreOptions) {
    this.dshHomeDir = resolve(options.dshHomeDir)
    this.userHomeDir = resolve(options.userHomeDir ?? homedir())
    this.staticDefaultAgentId = assertSafeAgentSlug(options.defaultAgentId ?? 'default')
    this.defaultAgentIdGetter = options.getDefaultAgentId
    this.allowUncGetter = options.getAllowUncExternalPersona
    this.onExternalCacheUpdated = options.onExternalCacheUpdated
    this.agentsRootDir = join(this.dshHomeDir, 'agents')
    this.profilesFilePath = join(this.agentsRootDir, 'profiles.json')
    this.customBundlesRootDir = join(this.dshHomeDir, 'profiles', 'apsis', 'custom-bundles')
    this.customBundleBackupsDir = join(
      this.dshHomeDir,
      'profiles',
      'apsis',
      '.custom-bundle-backups',
    )
    this.ensureBootstrapped()
  }

  getDefaultAgentId(): string {
    if (this.defaultAgentIdGetter) {
      try {
        const raw = this.defaultAgentIdGetter().trim()
        if (raw) return assertSafeAgentSlug(raw)
      } catch {
        // Fallback to static default if volatile value is temporarily invalid
      }
    }
    return this.staticDefaultAgentId
  }

  isUncExternalPersonaAllowed(): boolean {
    try {
      return Boolean(this.allowUncGetter?.())
    } catch {
      return false
    }
  }

  getLastStoreError(): string | null {
    return this.lastStoreError
  }

  isReadOnlyDegraded(): boolean {
    return this.degradedReadOnlyReason !== null
  }

  agentDirFor(rawAgentId: string): string {
    return join(this.agentsRootDir, assertSafeAgentSlug(rawAgentId))
  }

  managedSoulPathFor(rawAgentId: string): string {
    return join(this.agentDirFor(rawAgentId), 'SOUL.md')
  }

  private externalCacheContentPathFor(agentId: string): string {
    return join(this.agentDirFor(agentId), '.external-persona.cache.md')
  }

  private externalCacheMetaPathFor(agentId: string): string {
    return join(this.agentDirFor(agentId), '.external-persona.meta.json')
  }

  private bumpPersonaGeneration(agentId: string): number {
    const next = (this.personaLinkGeneration.get(agentId) ?? 0) + 1
    this.personaLinkGeneration.set(agentId, next)
    this.inFlightExternalRefreshes.delete(agentId)
    return next
  }

  private listCorruptQuarantineFiles(): string[] {
    try {
      return readdirSync(this.agentsRootDir).filter(name =>
        name.startsWith('profiles.json.corrupt-'),
      )
    } catch {
      return []
    }
  }

  private clearExternalCacheFilesAndMemory(agentId: string): void {
    this.bumpPersonaGeneration(agentId)
    this.externalMemoryCache.delete(agentId)
    for (const p of [
      this.externalCacheContentPathFor(agentId),
      this.externalCacheMetaPathFor(agentId),
    ]) {
      try {
        if (existsSync(p)) rmSync(p, { force: true })
      } catch {
        // Best-effort cleanup
      }
    }
  }

  invalidateExternalPersonaCache(rawAgentId: string): void {
    try {
      const slug = assertSafeAgentSlug(rawAgentId)
      this.externalMemoryCache.delete(slug)
    } catch {
      // Ignore invalid slug
    }
  }

  private assertWritable(): void {
    // Refresh disk status first in case the user manually repaired a corrupt file or replaced it
    this.ensureBootstrapped()
    if (this.degradedReadOnlyReason !== null) {
      throw new AgentProfileError(
        `Agent profile registry is currently in read-only degraded mode (${this.degradedReadOnlyReason}): ${this.lastStoreError ?? 'manual recovery required'}.`,
        'APSIS_AGENT_READONLY_STORAGE',
        409,
      )
    }
  }

  private persistState(state: PersistedAgentProfilesFile): void {
    const serializedProfiles = state.profiles.map(p => {
      const extras = this.cachedProfileExtras.get(p.agentId)
      return extras ? { ...extras, ...p } : p
    })
    const payload = {
      ...this.cachedTopLevelExtras,
      schemaVersion: 1,
      activeAgentId: state.activeAgentId,
      profiles: serializedProfiles,
    }
    writeJsonAtomicSync(this.profilesFilePath, payload, { mode: PRIVATE_FILE_MODE })
    this.cachedState = state
    this.degradedReadOnlyReason = null
    this.lastStoreError = null
    try {
      const st = statSync(this.profilesFilePath)
      this.cachedMtimeMs = st.mtimeMs
      this.cachedSize = st.size
    } catch {
      this.cachedMtimeMs = null
      this.cachedSize = null
    }
  }

  private buildFallbackReadOnlyState(): PersistedAgentProfilesFile {
    const seeded = this.buildSeededDefaultProfile()
    return {
      schemaVersion: 1,
      activeAgentId: seeded.agentId,
      profiles: [seeded],
    }
  }

  private quarantineCorruptProfilesFile(reason: string): PersistedAgentProfilesFile {
    const ts = `${String(Date.now())}-${randomBytes(2).toString('hex')}`
    const corruptName = `profiles.json.corrupt-${ts}`
    const corruptPath = join(this.agentsRootDir, corruptName)
    let movedMsg = ''
    try {
      renameSyncWithRetry(this.profilesFilePath, corruptPath)
      movedMsg = ` Original file preserved at "${corruptName}".`
    } catch (renameErr) {
      movedMsg = ` Failed to rename corrupt file (${renameErr instanceof Error ? renameErr.message : String(renameErr)}); left untouched.`
    }
    this.degradedReadOnlyReason = 'corrupt'
    this.lastStoreError = `Failed to load profiles.json (${reason}); entered read-only fallback without overwriting.${movedMsg}`
    this.cachedMtimeMs = null
    this.cachedSize = null
    this.cachedState = this.cachedState ?? this.buildFallbackReadOnlyState()
    return this.cachedState
  }

  private parseProfilesEnvelope(
    raw: Record<string, unknown>,
  ): {
    readonly state: PersistedAgentProfilesFile
    readonly topExtras: Record<string, unknown>
    readonly profileExtras: Map<string, Record<string, unknown>>
    readonly futureSchemaVersion: number | null
    readonly corruptEntryReasons: readonly string[]
  } {
    const schemaVersionRaw = raw.schemaVersion
    const futureSchemaVersion =
      typeof schemaVersionRaw === 'number' &&
      Number.isFinite(schemaVersionRaw) &&
      schemaVersionRaw > 1
        ? schemaVersionRaw
        : null

    const topExtras = extractUnknownFields(raw, KNOWN_TOP_LEVEL_KEYS)
    const profileExtras = new Map<string, Record<string, unknown>>()
    const allowUncPaths = this.isUncExternalPersonaAllowed()
    const profiles: AgentProfileRecord[] = []
    const seen = new Set<string>()
    const corruptEntryReasons: string[] = []
    const rawList = raw.profiles as readonly unknown[]

    for (let idx = 0; idx < rawList.length; idx += 1) {
      const entry = rawList[idx] as Record<string, unknown> | undefined
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        corruptEntryReasons.push(`profiles[${String(idx)}]: expected object`)
        continue
      }
      if (typeof entry.agentId !== 'string') {
        corruptEntryReasons.push(`profiles[${String(idx)}]: missing string agentId`)
        continue
      }
      let slug: string
      try {
        slug = assertSafeAgentSlug(entry.agentId)
      } catch {
        corruptEntryReasons.push(`profiles[${String(idx)}]: invalid agentId`)
        continue
      }
      if (seen.has(slug)) {
        corruptEntryReasons.push(`profiles[${String(idx)}]: duplicate agentId "${slug}"`)
        continue
      }
      seen.add(slug)

      const extras = extractUnknownFields(entry, KNOWN_PROFILE_KEYS)
      if (Object.keys(extras).length > 0) {
        profileExtras.set(slug, extras)
      }

      const rawSource = entry.personaSource as Record<string, unknown> | undefined
      let personaSource: PersonaSourceConfig = { kind: 'managed', relPath: 'SOUL.md' }
      if (rawSource?.kind === 'external' && typeof rawSource.filePath === 'string') {
        try {
          personaSource = {
            kind: 'external',
            filePath: validateExternalPersonaFilePath(
              rawSource.filePath,
              this.dshHomeDir,
              this.userHomeDir,
              { allowUncPaths },
            ),
          }
        } catch {
          personaSource = { kind: 'managed', relPath: 'SOUL.md' }
        }
      }

      const rawPrimary = entry.primaryModel as Record<string, unknown> | undefined
      const primaryModel =
        rawPrimary &&
        typeof rawPrimary.provider === 'string' &&
        rawPrimary.provider.trim() &&
        typeof rawPrimary.model === 'string' &&
        rawPrimary.model.trim()
          ? { provider: rawPrimary.provider.trim(), model: rawPrimary.model.trim() }
          : undefined

      let defaultWorkspace: string | undefined
      if (typeof entry.defaultWorkspace === 'string' && entry.defaultWorkspace.trim()) {
        try {
          defaultWorkspace = validateDefaultWorkspacePath(
            entry.defaultWorkspace,
            this.userHomeDir,
            { allowUncPaths },
          )
        } catch {
          defaultWorkspace = undefined
        }
      }

      let skillFilter: SkillFilterConfig | undefined
      if (entry.skillFilter && typeof entry.skillFilter === 'object') {
        try {
          skillFilter = normalizeSkillFilter(entry.skillFilter as SkillFilterConfig)
        } catch {
          skillFilter = undefined
        }
      }

      const now = new Date().toISOString()
      profiles.push({
        agentId: slug,
        displayName:
          typeof entry.displayName === 'string' && entry.displayName.trim()
            ? entry.displayName.trim().slice(0, 80)
            : slug,
        ...(typeof entry.avatar === 'string' && entry.avatar.trim()
          ? { avatar: entry.avatar.trim().slice(0, 512) }
          : {}),
        accentColor: normalizeAccentColor(
          typeof entry.accentColor === 'string' ? entry.accentColor : undefined,
          idx,
        ),
        bio: typeof entry.bio === 'string' ? entry.bio.trim().slice(0, 500) : '',
        personaSource,
        ...(primaryModel ? { primaryModel } : {}),
        ...(defaultWorkspace ? { defaultWorkspace } : {}),
        defaultMode: normalizeDefaultMode(entry.defaultMode, 'task'),
        ...(skillFilter ? { skillFilter } : {}),
        createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : now,
        updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : now,
      })
    }

    const defaultId = this.getDefaultAgentId()
    const activeAgentId =
      typeof raw.activeAgentId === 'string' && seen.has(raw.activeAgentId.trim())
        ? raw.activeAgentId.trim()
        : defaultId

    return {
      state: {
        schemaVersion: 1,
        activeAgentId,
        profiles,
      },
      topExtras,
      profileExtras,
      futureSchemaVersion,
      corruptEntryReasons,
    }
  }

  ensureBootstrapped(): PersistedAgentProfilesFile {
    mkdirSync(this.agentsRootDir, { recursive: true })

    let fileStat: ReturnType<typeof statSync> | null = null
    try {
      fileStat = statSync(this.profilesFilePath)
    } catch (err) {
      const code = (err as { code?: string } | undefined)?.code
      if (code === 'ENOENT') {
        // NEVER overwrite/reseed after we quarantined a corrupt file (including across restarts, `P3R2-P1-04`)!
        if (this.degradedReadOnlyReason === 'corrupt' && this.cachedState) {
          return this.cachedState
        }
        const quarantineFiles = this.listCorruptQuarantineFiles()
        if (quarantineFiles.length > 0) {
          this.degradedReadOnlyReason = 'corrupt'
          this.lastStoreError = `profiles.json is missing while quarantined backup(s) exist (${quarantineFiles.join(', ')}); remaining in read-only degraded mode until repaired or restored.`
          this.cachedMtimeMs = null
          this.cachedSize = null
          this.cachedState = this.cachedState ?? this.buildFallbackReadOnlyState()
          return this.cachedState
        }
        // Genuine brand-new installation -> seed initial `profiles.json`
        const seededProfile = this.buildSeededDefaultProfile()
        this.ensureManagedFileExists(seededProfile.agentId)
        const initial: PersistedAgentProfilesFile = {
          schemaVersion: 1,
          activeAgentId: seededProfile.agentId,
          profiles: [seededProfile],
        }
        this.cachedTopLevelExtras = {}
        this.cachedProfileExtras.clear()
        this.persistState(initial)
        return initial
      }

      // Transient Windows lock or permission error on stat: keep cached state, NEVER overwrite!
      this.lastStoreError = `Transient I/O error inspecting profiles.json: ${err instanceof Error ? err.message : String(err)}`
      if (this.cachedState) {
        return this.cachedState
      }
      this.degradedReadOnlyReason = 'io_error'
      this.cachedState = this.buildFallbackReadOnlyState()
      return this.cachedState
    }

    // Fast path: in-memory cache hit when `(mtimeMs, size)` is unchanged -> 0 `readFileSync` calls!
    if (
      this.cachedState !== null &&
      this.cachedMtimeMs === fileStat.mtimeMs &&
      this.cachedSize === fileStat.size
    ) {
      return this.cachedState
    }

    let rawText: string
    try {
      rawText = readUtf8SyncWithRetry(this.profilesFilePath)
    } catch (err) {
      // Transient Windows AV/indexer/sync lock (`EBUSY`/`EPERM`/`EACCES`) or unreadable file:
      // NEVER quarantine or overwrite the file!
      const msg = err instanceof Error ? err.message : String(err)
      this.lastStoreError = isTransientFsLockError(err)
        ? `Transient file lock reading profiles.json (${msg}); using fallback without overwriting.`
        : `Failed to read profiles.json (${msg}); using read-only fallback without overwriting.`
      if (this.cachedState) {
        return this.cachedState
      }
      this.degradedReadOnlyReason = 'io_error'
      this.cachedState = this.buildFallbackReadOnlyState()
      return this.cachedState
    }

    let rawObj: unknown
    try {
      rawObj = JSON.parse(rawText) as unknown
    } catch (err) {
      return this.quarantineCorruptProfilesFile(
        `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    if (
      !rawObj ||
      typeof rawObj !== 'object' ||
      Array.isArray(rawObj) ||
      !Array.isArray((rawObj as Record<string, unknown>).profiles)
    ) {
      return this.quarantineCorruptProfilesFile(
        'expected top-level JSON object with array "profiles"',
      )
    }

    const parsed = this.parseProfilesEnvelope(rawObj as Record<string, unknown>)
    this.cachedTopLevelExtras = parsed.topExtras
    this.cachedProfileExtras = parsed.profileExtras

    // Future schemaVersion > 1: load read-only without rewriting or stripping unknown fields!
    if (parsed.futureSchemaVersion !== null) {
      this.degradedReadOnlyReason = 'future_schema'
      this.lastStoreError = `profiles.json uses newer schemaVersion ${String(parsed.futureSchemaVersion)} (this runtime supports v1); writes are disabled to preserve unknown fields.`
      this.cachedState = parsed.state
      this.cachedMtimeMs = fileStat.mtimeMs
      this.cachedSize = fileStat.size
      return parsed.state
    }

    // Partial corruption (`P3R2-P1-05`): keep valid profiles readable in-memory, enter read-only degraded mode
    // WITHOUT rewriting profiles.json so damaged entries' recoverable metadata stays intact on disk.
    if (parsed.corruptEntryReasons.length > 0) {
      const defaultId = this.getDefaultAgentId()
      const readonlyProfiles = [...parsed.state.profiles]
      if (!readonlyProfiles.some(p => p.agentId === defaultId)) {
        readonlyProfiles.unshift(this.buildSeededDefaultProfile(defaultId))
      }
      const readonlyActive = readonlyProfiles.some(p => p.agentId === parsed.state.activeAgentId)
        ? parsed.state.activeAgentId
        : defaultId
      const readonlyState: PersistedAgentProfilesFile = {
        schemaVersion: 1,
        activeAgentId: readonlyActive,
        profiles: readonlyProfiles,
      }
      this.degradedReadOnlyReason = 'corrupt'
      this.lastStoreError = `profiles.json contains invalid profile entries (${parsed.corruptEntryReasons.join('; ')}); writes are disabled to preserve recoverable metadata.`
      this.cachedState = readonlyState
      this.cachedMtimeMs = fileStat.mtimeMs
      this.cachedSize = fileStat.size
      return readonlyState
    }

    const defaultId = this.getDefaultAgentId()
    let mutated = false
    const profiles = [...parsed.state.profiles]
    if (!profiles.some(p => p.agentId === defaultId)) {
      profiles.unshift(this.buildSeededDefaultProfile(defaultId))
      mutated = true
    }
    const activeExists = profiles.some(p => p.agentId === parsed.state.activeAgentId)
    const activeAgentId = activeExists ? parsed.state.activeAgentId : defaultId
    if (!activeExists) mutated = true

    this.ensureManagedFileExists(defaultId)
    const nextState: PersistedAgentProfilesFile = {
      schemaVersion: 1,
      activeAgentId,
      profiles,
    }

    if (mutated) {
      this.persistState(nextState)
      return nextState
    }

    this.degradedReadOnlyReason = null
    this.lastStoreError = null
    this.cachedState = nextState
    this.cachedMtimeMs = fileStat.mtimeMs
    this.cachedSize = fileStat.size
    return nextState
  }

  private buildSeededDefaultProfile(agentId = this.getDefaultAgentId()): AgentProfileRecord {
    const now = new Date().toISOString()
    return {
      agentId,
      displayName: 'Assistant',
      accentColor: DEFAULT_ACCENT_PALETTE[0]!,
      bio: '',
      personaSource: { kind: 'managed', relPath: 'SOUL.md' },
      defaultMode: 'task',
      createdAt: now,
      updatedAt: now,
    }
  }

  private ensureManagedFileExists(agentId: string, initialContent = ''): string {
    const dir = this.agentDirFor(agentId)
    mkdirSync(dir, { recursive: true })
    const soulPath = join(dir, 'SOUL.md')
    if (!existsSync(soulPath)) {
      writeUtf8AtomicSync(soulPath, initialContent, { mode: PRIVATE_FILE_MODE })
    }
    return soulPath
  }

  getActiveAgentId(): string {
    return this.ensureBootstrapped().activeAgentId
  }

  setActiveAgentId(rawAgentId: string): string {
    const agentId = assertSafeAgentSlug(rawAgentId)
    this.assertWritable()
    const state = this.ensureBootstrapped()
    if (!state.profiles.some(p => p.agentId === agentId)) {
      throw new AgentProfileError(
        `Agent profile "${agentId}" does not exist.`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }
    if (state.activeAgentId !== agentId) {
      this.persistState({
        ...state,
        activeAgentId: agentId,
      })
    }
    return agentId
  }

  listProfiles(): readonly AgentProfileRecord[] {
    return this.ensureBootstrapped().profiles
  }

  /**
   * Snapshot-safe profile summaries: reads cached registry once and reads external personas
   * non-blockingly from memory/local cache (scheduling background async refresh when stale).
   */
  listProfileSummaries(): readonly AgentProfileSummary[] {
    const state = this.ensureBootstrapped()
    return state.profiles.map(profile => ({
      ...profile,
      personaStatus: this.readPersonaForProfile(profile, { preferCache: true }).status,
    }))
  }

  getProfile(rawAgentId: string): AgentProfileRecord | undefined {
    let agentId: string
    try {
      agentId = assertSafeAgentSlug(rawAgentId)
    } catch {
      return undefined
    }
    return this.ensureBootstrapped().profiles.find(p => p.agentId === agentId)
  }

  requireProfile(rawAgentId: string): AgentProfileRecord {
    const slug = assertSafeAgentSlug(rawAgentId)
    const found = this.getProfile(slug)
    if (!found) {
      throw new AgentProfileError(
        `Agent profile "${slug}" not found.`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }
    return found
  }

  createProfile(input: CreateAgentProfileInput): AgentProfileRecord {
    const agentId = assertSafeAgentSlug(input.agentId)
    this.assertWritable()
    const state = this.ensureBootstrapped()
    if (state.profiles.some(p => p.agentId === agentId)) {
      throw new AgentProfileError(
        `Agent profile "${agentId}" already exists (agentId is immutable; use updateProfile to edit metadata).`,
        'APSIS_AGENT_CONFLICT',
        409,
      )
    }

    const displayName = input.displayName.trim().slice(0, 80)
    if (!displayName) {
      throw new AgentProfileError(
        'displayName must be a non-empty string.',
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }

    const allowUncPaths = this.isUncExternalPersonaAllowed()
    let personaSource: PersonaSourceConfig = { kind: 'managed', relPath: 'SOUL.md' }
    if (input.personaSource?.kind === 'external') {
      personaSource = {
        kind: 'external',
        filePath: validateExternalPersonaFilePath(
          input.personaSource.filePath,
          this.dshHomeDir,
          this.userHomeDir,
          { allowUncPaths },
        ),
      }
    }

    const primaryModel =
      input.primaryModel &&
      input.primaryModel.provider.trim() &&
      input.primaryModel.model.trim()
        ? {
            provider: input.primaryModel.provider.trim(),
            model: input.primaryModel.model.trim(),
          }
        : undefined

    const defaultWorkspace =
      typeof input.defaultWorkspace === 'string' && input.defaultWorkspace.trim()
        ? validateDefaultWorkspacePath(input.defaultWorkspace, this.userHomeDir, { allowUncPaths })
        : undefined

    const skillFilter = normalizeSkillFilter(input.skillFilter)
    const now = new Date().toISOString()

    const created: AgentProfileRecord = {
      agentId,
      displayName,
      ...(input.avatar?.trim() ? { avatar: input.avatar.trim().slice(0, 512) } : {}),
      accentColor: normalizeAccentColor(input.accentColor, state.profiles.length),
      bio: (input.bio ?? '').trim().slice(0, 500),
      personaSource,
      ...(primaryModel ? { primaryModel } : {}),
      ...(defaultWorkspace ? { defaultWorkspace } : {}),
      defaultMode: normalizeDefaultMode(input.defaultMode, 'chat'),
      ...(skillFilter ? { skillFilter } : {}),
      createdAt: now,
      updatedAt: now,
    }

    // `A-P2-03`: Always overwrite SOUL.md and clear stale external cache when creating (including re-creating a previously deleted id)
    this.clearExternalCacheFilesAndMemory(agentId)
    const soulDir = this.agentDirFor(agentId)
    mkdirSync(soulDir, { recursive: true })
    const initialPersona = (input.initialPersonaContent ?? '').replace(/\r\n/g, '\n')
    writeUtf8AtomicSync(join(soulDir, 'SOUL.md'), initialPersona, { mode: PRIVATE_FILE_MODE })

    this.cachedProfileExtras.delete(agentId)
    this.persistState({
      ...state,
      profiles: [...state.profiles, created],
    })

    if (personaSource.kind === 'external') {
      if (isUncNetworkPath(personaSource.filePath)) {
        void this.refreshExternalPersonaAsync(agentId)
      } else {
        this.readPersonaForProfile(created, { preferCache: false })
      }
    }

    return created
  }

  updateProfile(rawAgentId: string, patch: UpdateAgentProfileInput): AgentProfileRecord {
    const agentId = assertSafeAgentSlug(rawAgentId)
    if ('agentId' in (patch as Record<string, unknown>)) {
      const attempted = (patch as { agentId?: unknown }).agentId
      if (attempted !== undefined && attempted !== agentId) {
        throw new AgentProfileError(
          `agentId "${agentId}" is immutable and cannot be renamed to "${String(attempted)}".`,
          'APSIS_AGENT_CONFLICT',
          409,
        )
      }
    }

    this.assertWritable()
    const state = this.ensureBootstrapped()
    const index = state.profiles.findIndex(p => p.agentId === agentId)
    if (index === -1) {
      throw new AgentProfileError(
        `Agent profile "${agentId}" not found.`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }
    const current = state.profiles[index]!

    let nextDisplayName = current.displayName
    if (patch.displayName !== undefined) {
      const trimmed = patch.displayName.trim().slice(0, 80)
      if (!trimmed) {
        throw new AgentProfileError(
          'displayName cannot be empty.',
          'APSIS_AGENT_BAD_REQUEST',
          400,
        )
      }
      nextDisplayName = trimmed
    }

    const nextAvatar =
      patch.avatar === null
        ? undefined
        : patch.avatar !== undefined
          ? patch.avatar.trim().slice(0, 512) || undefined
          : current.avatar

    const nextAccent =
      patch.accentColor !== undefined
        ? normalizeAccentColor(patch.accentColor, index)
        : current.accentColor

    const nextBio = patch.bio !== undefined ? patch.bio.trim().slice(0, 500) : current.bio

    const allowUncPaths = this.isUncExternalPersonaAllowed()
    let nextPersonaSource = current.personaSource
    let switchedToExternalPath: string | null = null
    let personaCacheAction: 'none' | 'clear' | 'bump' = 'none'
    let ensureManagedAfterCommit = false
    if (patch.personaSource !== undefined) {
      if (patch.personaSource.kind === 'external') {
        const validExt = validateExternalPersonaFilePath(
          patch.personaSource.filePath,
          this.dshHomeDir,
          this.userHomeDir,
          { allowUncPaths },
        )
        const prevExtPath =
          current.personaSource.kind === 'external' ? current.personaSource.filePath : null
        nextPersonaSource = { kind: 'external', filePath: validExt }
        switchedToExternalPath = validExt
        personaCacheAction = prevExtPath !== validExt ? 'clear' : 'bump'
      } else {
        nextPersonaSource = { kind: 'managed', relPath: 'SOUL.md' }
        ensureManagedAfterCommit = true
        personaCacheAction = 'clear'
      }
    }

    const nextPrimaryModel =
      patch.primaryModel === null
        ? undefined
        : patch.primaryModel !== undefined
          ? patch.primaryModel.provider.trim() && patch.primaryModel.model.trim()
            ? {
                provider: patch.primaryModel.provider.trim(),
                model: patch.primaryModel.model.trim(),
              }
            : undefined
          : current.primaryModel

    const nextDefaultWorkspace =
      patch.defaultWorkspace === null
        ? undefined
        : patch.defaultWorkspace !== undefined
          ? patch.defaultWorkspace.trim()
            ? validateDefaultWorkspacePath(patch.defaultWorkspace, this.userHomeDir, {
                allowUncPaths,
              })
            : undefined
          : current.defaultWorkspace

    const nextDefaultMode =
      patch.defaultMode !== undefined
        ? normalizeDefaultMode(patch.defaultMode, current.defaultMode)
        : current.defaultMode

    const nextSkillFilter =
      patch.skillFilter === null
        ? undefined
        : patch.skillFilter !== undefined
          ? normalizeSkillFilter(patch.skillFilter)
          : current.skillFilter

    const updated: AgentProfileRecord = {
      agentId,
      displayName: nextDisplayName,
      ...(nextAvatar ? { avatar: nextAvatar } : {}),
      accentColor: nextAccent,
      bio: nextBio,
      personaSource: nextPersonaSource,
      ...(nextPrimaryModel ? { primaryModel: nextPrimaryModel } : {}),
      ...(nextDefaultWorkspace ? { defaultWorkspace: nextDefaultWorkspace } : {}),
      defaultMode: nextDefaultMode,
      ...(nextSkillFilter ? { skillFilter: nextSkillFilter } : {}),
      createdAt: current.createdAt,
      updatedAt: new Date().toISOString(),
    }

    const nextProfiles = [...state.profiles]
    nextProfiles[index] = updated
    this.persistState({
      ...state,
      profiles: nextProfiles,
    })

    // Apply filesystem / external-cache side effects ONLY after registry commit succeeds (`P3R4-P1-02`).
    if (ensureManagedAfterCommit) {
      this.ensureManagedFileExists(agentId)
    }
    if (personaCacheAction === 'clear') {
      this.clearExternalCacheFilesAndMemory(agentId)
    } else if (personaCacheAction === 'bump') {
      this.bumpPersonaGeneration(agentId)
      this.externalMemoryCache.delete(agentId)
    }

    if (switchedToExternalPath !== null) {
      if (isUncNetworkPath(switchedToExternalPath)) {
        void this.refreshExternalPersonaAsync(agentId)
      } else {
        this.readPersonaForProfile(updated, { preferCache: false })
      }
    }

    return updated
  }

  deleteProfile(rawAgentId: string): { readonly deletedAgentId: string; readonly activeAgentId: string } {
    const agentId = assertSafeAgentSlug(rawAgentId)
    const defaultId = this.getDefaultAgentId()
    if (agentId === defaultId) {
      throw new AgentProfileError(
        `Default agent profile "${defaultId}" cannot be deleted.`,
        'APSIS_AGENT_CONFLICT',
        409,
      )
    }
    this.assertWritable()
    const state = this.ensureBootstrapped()
    if (!state.profiles.some(p => p.agentId === agentId)) {
      throw new AgentProfileError(
        `Agent profile "${agentId}" not found.`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }

    const nextProfiles = state.profiles.filter(p => p.agentId !== agentId)
    const nextActive = state.activeAgentId === agentId ? defaultId : state.activeAgentId
    this.persistState({
      ...state,
      activeAgentId: nextActive,
      profiles: nextProfiles,
    })
    this.clearExternalCacheFilesAndMemory(agentId)
    this.cachedProfileExtras.delete(agentId)
    return { deletedAgentId: agentId, activeAgentId: nextActive }
  }

  writeManagedPersona(rawAgentId: string, content: string): PersonaReadResult {
    this.assertWritable()
    const profile = this.requireProfile(rawAgentId)
    const normalized = content.replace(/\r\n/g, '\n')
    const soulPath = this.managedSoulPathFor(profile.agentId)
    const hadPrevSoul = existsSync(soulPath)
    const prevSoulContent = hadPrevSoul ? readUtf8SyncWithRetry(soulPath) : null

    if (profile.personaSource.kind !== 'managed') {
      const targetPath = this.ensureManagedFileExists(profile.agentId, normalized)
      writeUtf8AtomicSync(targetPath, normalized, { mode: PRIVATE_FILE_MODE })
      try {
        this.updateProfile(profile.agentId, {
          personaSource: { kind: 'managed', relPath: 'SOUL.md' },
        })
      } catch (err) {
        this.restoreManagedSoulFileBestEffort(targetPath, hadPrevSoul, prevSoulContent)
        throw err
      }
      this.clearExternalCacheFilesAndMemory(profile.agentId)
    } else {
      const targetPath = this.ensureManagedFileExists(profile.agentId, normalized)
      writeUtf8AtomicSync(targetPath, normalized, { mode: PRIVATE_FILE_MODE })
    }
    return this.readPersonaPrompt(profile.agentId)
  }

  linkExternalPersona(rawAgentId: string, externalFilePath: string): PersonaReadResult {
    this.assertWritable()
    const profile = this.requireProfile(rawAgentId)
    const validPath = validateExternalPersonaFilePath(
      externalFilePath,
      this.dshHomeDir,
      this.userHomeDir,
      { allowUncPaths: this.isUncExternalPersonaAllowed() },
    )
    this.updateProfile(profile.agentId, {
      personaSource: { kind: 'external', filePath: validPath },
    })
    return this.readPersonaPrompt(profile.agentId)
  }

  unlinkExternalPersona(rawAgentId: string, copyCachedToManaged = true): PersonaReadResult {
    this.assertWritable()
    const profile = this.requireProfile(rawAgentId)
    const soulPath = this.managedSoulPathFor(profile.agentId)
    const hadPrevSoul = existsSync(soulPath)
    const prevSoulContent = hadPrevSoul ? readUtf8SyncWithRetry(soulPath) : null
    let wroteManagedSoul = false

    if (copyCachedToManaged && profile.personaSource.kind === 'external') {
      const currentRead = this.readPersonaForProfile(profile, { preferCache: true })
      if (currentRead.content.trim().length > 0) {
        const targetPath = this.ensureManagedFileExists(profile.agentId)
        writeUtf8AtomicSync(targetPath, currentRead.content, { mode: PRIVATE_FILE_MODE })
        wroteManagedSoul = true
      }
    }

    try {
      this.updateProfile(profile.agentId, {
        personaSource: { kind: 'managed', relPath: 'SOUL.md' },
      })
    } catch (err) {
      if (wroteManagedSoul) {
        this.restoreManagedSoulFileBestEffort(soulPath, hadPrevSoul, prevSoulContent)
      }
      throw err
    }

    // Remove stale external cache snapshot and meta ONLY after registry commit succeeds (`P3R3-P1-03`)
    this.clearExternalCacheFilesAndMemory(profile.agentId)
    return this.readPersonaPrompt(profile.agentId)
  }

  private restoreManagedSoulFileBestEffort(
    soulPath: string,
    hadPrevSoul: boolean,
    prevSoulContent: string | null,
  ): void {
    try {
      if (hadPrevSoul && prevSoulContent !== null) {
        writeUtf8AtomicSync(soulPath, prevSoulContent, { mode: PRIVATE_FILE_MODE })
      } else if (!hadPrevSoul && existsSync(soulPath)) {
        rmSync(soulPath, { force: true })
      }
    } catch {
      // Best-effort rollback on storage commit failure
    }
  }

  /**
   * Strict target file resolution (`A-P1-05`): throws `404 APSIS_AGENT_NOT_FOUND` for unknown or
   * deleted `agentId` so callers like `@apsis-ai/memory` growth cards NEVER fall back into `default/SOUL.md`.
   */
  resolvePersonaTargetFilePath(rawAgentId: string): string {
    const profile = this.requireProfile(rawAgentId)
    if (profile.personaSource.kind === 'external') {
      return validateExternalPersonaFilePath(
        profile.personaSource.filePath,
        this.dshHomeDir,
        this.userHomeDir,
        { allowUncPaths: this.isUncExternalPersonaAllowed() },
      )
    }
    return this.managedSoulPathFor(profile.agentId)
  }

  /**
   * Detect when an external persona file points to the exact same file as `<workspace>/AGENTS.md`,
   * which upstream `@deepseek-ai/dsh-agent-instructions` also loads in Task/Creator modes.
   */
  detectWorkspaceAgentsMdOverlap(
    profile: AgentProfileRecord,
    workspaceCwd?: string,
  ): string | undefined {
    if (profile.personaSource.kind !== 'external') return undefined
    const candidateDirs = new Set<string>()
    if (profile.defaultWorkspace) candidateDirs.add(profile.defaultWorkspace)
    if (workspaceCwd?.trim()) candidateDirs.add(workspaceCwd.trim())
    for (const dir of candidateDirs) {
      const agentsMd = join(dir, 'AGENTS.md')
      if (isSameCanonicalPath(profile.personaSource.filePath, agentsMd)) {
        return `External persona "${profile.personaSource.filePath}" overlaps workspace AGENTS.md ("${agentsMd}"); in Task/Creator mode agent-instructions may inject it a second time.`
      }
    }
    return undefined
  }

  private writeExternalCacheFiles(
    agentId: string,
    externalPath: string,
    content: string,
    mtimeMs: number,
    size: number,
    truncated: boolean,
  ): string {
    const sha256 = createHash('sha256').update(content).digest('hex')
    const cacheMetaPath = this.externalCacheMetaPathFor(agentId)
    const cacheContentPath = this.externalCacheContentPathFor(agentId)
    mkdirSync(this.agentDirFor(agentId), { recursive: true })

    let prevMeta: ExternalPersonaCacheMeta | null = null
    if (existsSync(cacheMetaPath)) {
      try {
        prevMeta = JSON.parse(readUtf8SyncWithRetry(cacheMetaPath)) as ExternalPersonaCacheMeta
      } catch {
        prevMeta = null
      }
    }

    const nowIso = new Date().toISOString()
    if (
      !prevMeta ||
      prevMeta.sha256 !== sha256 ||
      prevMeta.sourceFilePath !== externalPath ||
      !existsSync(cacheContentPath)
    ) {
      writeUtf8AtomicSync(cacheContentPath, content, { mode: PRIVATE_FILE_MODE })
      const nextMeta: ExternalPersonaCacheMeta = {
        sourceFilePath: externalPath,
        sha256,
        mtimeMs,
        size,
        ...(truncated ? { truncated: true } : {}),
        syncedAt: nowIso,
      }
      writeJsonAtomicSync(cacheMetaPath, nextMeta, { mode: PRIVATE_FILE_MODE })
      return nowIso
    }
    return prevMeta.syncedAt
  }

  private readMatchingExternalCacheMeta(agentId: string, expectedSourcePath: string): ExternalPersonaCacheMeta | null {
    const cacheMetaPath = this.externalCacheMetaPathFor(agentId)
    if (!existsSync(cacheMetaPath)) return null
    try {
      const meta = JSON.parse(readUtf8SyncWithRetry(cacheMetaPath)) as Partial<ExternalPersonaCacheMeta>
      if (
        !meta ||
        typeof meta !== 'object' ||
        typeof meta.sourceFilePath !== 'string' ||
        meta.sourceFilePath !== expectedSourcePath
      ) {
        return null
      }
      return meta as ExternalPersonaCacheMeta
    } catch {
      return null
    }
  }

  private buildExternalFallbackResult(
    profile: AgentProfileRecord,
    extPath: string,
    errorMessage: string,
    overlapWarning?: string,
  ): PersonaReadResult {
    const cacheContentPath = this.externalCacheContentPathFor(profile.agentId)
    const matchingMeta = this.readMatchingExternalCacheMeta(profile.agentId, extPath)
    if (matchingMeta && existsSync(cacheContentPath)) {
      try {
        const { content: cached, truncated } = readBoundedUtf8Sync(
          cacheContentPath,
          MAX_PERSONA_BYTES,
        )
        const lastSyncedAt = matchingMeta.syncedAt
        return {
          agentId: profile.agentId,
          content: cached,
          source: profile.personaSource,
          status: {
            state: 'cached_fallback',
            targetFilePath: extPath,
            charCount: cached.trim().length,
            warning: joinWarnings(
              `External persona file "${extPath}" is temporarily unreachable (${errorMessage}); using last cached snapshot.`,
              truncated ? 'Cached snapshot exceeded 64 KiB cap and was truncated.' : undefined,
              overlapWarning,
            ),
            ...(lastSyncedAt ? { lastSyncedAt } : {}),
          },
        }
      } catch {
        // Fall through to missing_empty
      }
    }

    return {
      agentId: profile.agentId,
      content: '',
      source: profile.personaSource,
      status: {
        state: 'missing_empty',
        targetFilePath: extPath,
        charCount: 0,
        warning: joinWarnings(
          `External persona file "${extPath}" is unreachable (${errorMessage}) and no cached snapshot exists yet.`,
          overlapWarning,
        ),
      },
    }
  }

  private syncExternalPersonaCacheSafe(
    agentId: string,
    externalPath: string,
  ): {
    readonly ok: true
    readonly content: string
    readonly truncated: boolean
    readonly mtimeMs: number
    readonly size: number
    readonly syncedAt: string
  } | {
    readonly ok: false
    readonly errorMessage: string
  } {
    try {
      validateExternalPersonaFilePath(externalPath, this.dshHomeDir, this.userHomeDir, {
        allowUncPaths: this.isUncExternalPersonaAllowed(),
      })
      if (isUncNetworkPath(externalPath)) {
        return {
          ok: false,
          errorMessage: 'UNC external persona reads are performed asynchronously in the background',
        }
      }
      const stat = statSync(externalPath)
      if (!stat.isFile()) {
        return {
          ok: false,
          errorMessage: `External persona path "${externalPath}" is not a regular file.`,
        }
      }
      const mem = this.externalMemoryCache.get(agentId)
      if (
        mem &&
        mem.filePath === externalPath &&
        mem.sourceMtimeMs === stat.mtimeMs &&
        mem.sourceSize === stat.size &&
        (mem.result.status.state === 'ready' || mem.result.status.state === 'empty')
      ) {
        return {
          ok: true,
          content: mem.result.content,
          truncated: Boolean(mem.result.status.warning?.includes('64 KiB')),
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          syncedAt: mem.result.status.lastSyncedAt ?? new Date().toISOString(),
        }
      }
      const { content, truncated } = readBoundedUtf8Sync(externalPath, MAX_PERSONA_BYTES)
      const syncedAt = this.writeExternalCacheFiles(
        agentId,
        externalPath,
        content,
        stat.mtimeMs,
        stat.size,
        truncated,
      )
      return {
        ok: true,
        content,
        truncated,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        syncedAt,
      }
    } catch (err) {
      return {
        ok: false,
        errorMessage: err instanceof Error ? err.message : String(err),
      }
    }
  }

  /**
   * Asynchronous background refresh for external persona files (`A-P1-02`):
   * bounded by `timeoutMs` and `64 KiB` max size, updates both memory cache and disk snapshot
   * without ever blocking the Host event loop.
   */
  async refreshExternalPersonaAsync(
    rawAgentId: string,
    options: { readonly timeoutMs?: number } = {},
  ): Promise<PersonaReadResult> {
    const profile = this.requireProfile(rawAgentId)
    if (profile.personaSource.kind !== 'external') {
      return this.readManagedPersonaInternal(profile)
    }

    const extPath = profile.personaSource.filePath
    const generation = this.personaLinkGeneration.get(profile.agentId) ?? 0
    const existing = this.inFlightExternalRefreshes.get(profile.agentId)
    if (existing && existing.filePath === extPath && existing.generation === generation) {
      return existing.promise
    }

    const overlapWarning = this.detectWorkspaceAgentsMdOverlap(profile)
    const timeoutMs = options.timeoutMs ?? DEFAULT_EXTERNAL_PERSONA_TIMEOUT_MS

    const isStillCurrent = (): boolean => {
      if ((this.personaLinkGeneration.get(profile.agentId) ?? 0) !== generation) {
        return false
      }
      const latest = this.getProfile(profile.agentId)
      return Boolean(
        latest &&
          latest.personaSource.kind === 'external' &&
          latest.personaSource.filePath === extPath,
      )
    }

    const task = (async (): Promise<PersonaReadResult> => {
      const prevMem = this.externalMemoryCache.get(profile.agentId)
      const prevContent = prevMem?.filePath === extPath ? prevMem.result.content : undefined
      const prevState = prevMem?.filePath === extPath ? prevMem.result.status.state : undefined
      let result: PersonaReadResult
      let sourceMtimeMs: number | undefined
      let sourceSize: number | undefined

      try {
        validateExternalPersonaFilePath(extPath, this.dshHomeDir, this.userHomeDir, {
          allowUncPaths: this.isUncExternalPersonaAllowed(),
        })
        const readRes = await readBoundedUtf8Async(extPath, MAX_PERSONA_BYTES, timeoutMs)
        // Guard against relink/unlink/delete that happened while the async read was in flight (`P3R2-P1-06`).
        if (!isStillCurrent()) {
          const latest = this.getProfile(profile.agentId)
          if (latest) {
            return latest.personaSource.kind === 'managed'
              ? this.readManagedPersonaInternal(latest)
              : (this.externalMemoryCache.get(profile.agentId)?.result ??
                  this.buildExternalFallbackResult(
                    latest,
                    latest.personaSource.filePath,
                    'superseded by newer persona link',
                  ))
          }
          return {
            agentId: profile.agentId,
            content: '',
            source: profile.personaSource,
            status: {
              state: 'missing_empty',
              targetFilePath: extPath,
              charCount: 0,
            },
          }
        }
        sourceMtimeMs = readRes.mtimeMs
        sourceSize = readRes.size
        const syncedAt = this.writeExternalCacheFiles(
          profile.agentId,
          extPath,
          readRes.content,
          readRes.mtimeMs,
          readRes.size,
          readRes.truncated,
        )
        const trimmed = readRes.content.trim()
        const warning = joinWarnings(
          readRes.truncated
            ? `External persona file "${extPath}" exceeded 64 KiB cap and was truncated.`
            : undefined,
          overlapWarning,
        )
        result = {
          agentId: profile.agentId,
          content: readRes.content,
          source: profile.personaSource,
          status: {
            state: trimmed.length > 0 ? 'ready' : 'empty',
            targetFilePath: extPath,
            charCount: trimmed.length,
            ...(warning ? { warning } : {}),
            lastSyncedAt: syncedAt,
          },
        }
      } catch (err) {
        if (!isStillCurrent()) {
          const latest = this.getProfile(profile.agentId)
          if (latest) {
            return latest.personaSource.kind === 'managed'
              ? this.readManagedPersonaInternal(latest)
              : (this.externalMemoryCache.get(profile.agentId)?.result ??
                  this.buildExternalFallbackResult(
                    latest,
                    latest.personaSource.filePath,
                    'superseded by newer persona link',
                  ))
          }
        }
        const msg = err instanceof Error ? err.message : String(err)
        result = this.buildExternalFallbackResult(profile, extPath, msg, overlapWarning)
      }

      if (!isStillCurrent()) {
        return this.externalMemoryCache.get(profile.agentId)?.result ?? result
      }

      this.externalMemoryCache.set(profile.agentId, {
        filePath: extPath,
        result,
        checkedAtMs: Date.now(),
        ...(sourceMtimeMs !== undefined ? { sourceMtimeMs } : {}),
        ...(sourceSize !== undefined ? { sourceSize } : {}),
      })

      if (prevContent !== result.content || prevState !== result.status.state) {
        try {
          this.onExternalCacheUpdated?.(profile.agentId)
        } catch {
          // Listener isolation
        }
      }
      return result
    })()

    const entry = { filePath: extPath, generation, promise: task }
    this.inFlightExternalRefreshes.set(profile.agentId, entry)
    try {
      return await task
    } finally {
      if (this.inFlightExternalRefreshes.get(profile.agentId) === entry) {
        this.inFlightExternalRefreshes.delete(profile.agentId)
      }
    }
  }

  private readManagedPersonaInternal(profile: AgentProfileRecord): PersonaReadResult {
    const soulPath = this.ensureManagedFileExists(profile.agentId)
    let content = ''
    let truncated = false
    try {
      const read = readBoundedUtf8Sync(soulPath, MAX_PERSONA_BYTES)
      content = read.content
      truncated = read.truncated
    } catch {
      content = ''
    }
    const trimmed = content.trim()
    const status: PersonaStatusView = {
      state: trimmed.length > 0 ? 'ready' : 'empty',
      targetFilePath: soulPath,
      charCount: trimmed.length,
      ...(truncated
        ? { warning: `Managed SOUL.md exceeded 64 KiB cap and was truncated to 64 KiB.` }
        : {}),
    }
    return {
      agentId: profile.agentId,
      content,
      source: profile.personaSource,
      status,
    }
  }

  private readPersonaForProfile(
    profile: AgentProfileRecord,
    options: { readonly preferCache?: boolean } = {},
  ): PersonaReadResult {
    if (profile.personaSource.kind === 'managed') {
      return this.readManagedPersonaInternal(profile)
    }

    const extPath = profile.personaSource.filePath
    const overlapWarning = this.detectWorkspaceAgentsMdOverlap(profile)
    const now = Date.now()
    const cachedMem = this.externalMemoryCache.get(profile.agentId)

    // UNC paths NEVER perform synchronous filesystem I/O on the Host event loop (`A-P1-02`)
    if (isUncNetworkPath(extPath)) {
      if (!cachedMem || cachedMem.filePath !== extPath || now - cachedMem.checkedAtMs >= EXTERNAL_CACHE_REFRESH_COOLDOWN_MS) {
        void this.refreshExternalPersonaAsync(profile.agentId)
      }
      if (cachedMem && cachedMem.filePath === extPath) {
        return cachedMem.result
      }
      const fallback = this.buildExternalFallbackResult(
        profile,
        extPath,
        'refreshing UNC persona asynchronously',
        overlapWarning,
      )
      this.externalMemoryCache.set(profile.agentId, {
        filePath: extPath,
        result: fallback,
        checkedAtMs: now,
      })
      return fallback
    }

    // Snapshot/prompt fast path: serve from in-memory cache and schedule async refresh if stale
    if (options.preferCache) {
      if (cachedMem && cachedMem.filePath === extPath) {
        if (now - cachedMem.checkedAtMs >= EXTERNAL_CACHE_REFRESH_COOLDOWN_MS) {
          void this.refreshExternalPersonaAsync(profile.agentId)
        }
        return cachedMem.result
      }
      // If a disk cache already exists AND matches the current target file path (`P3R2-P1-06`),
      // serve it immediately and refresh asynchronously in background.
      const matchingMeta = this.readMatchingExternalCacheMeta(profile.agentId, extPath)
      if (matchingMeta && existsSync(this.externalCacheContentPathFor(profile.agentId))) {
        void this.refreshExternalPersonaAsync(profile.agentId)
        try {
          const { content: diskCached, truncated } = readBoundedUtf8Sync(
            this.externalCacheContentPathFor(profile.agentId),
            MAX_PERSONA_BYTES,
          )
          const lastSyncedAt = matchingMeta.syncedAt
          const trimmed = diskCached.trim()
          const warning = joinWarnings(
            truncated ? 'Cached external persona exceeded 64 KiB cap and was truncated.' : undefined,
            overlapWarning,
          )
          const seededResult: PersonaReadResult = {
            agentId: profile.agentId,
            content: diskCached,
            source: profile.personaSource,
            status: {
              state: trimmed.length > 0 ? 'ready' : 'empty',
              targetFilePath: extPath,
              charCount: trimmed.length,
              ...(warning ? { warning } : {}),
              ...(lastSyncedAt ? { lastSyncedAt } : {}),
            },
          }
          this.externalMemoryCache.set(profile.agentId, {
            filePath: extPath,
            result: seededResult,
            checkedAtMs: now,
          })
          return seededResult
        } catch {
          // Fall through to bounded local sync read
        }
      }
    }

    const synced = this.syncExternalPersonaCacheSafe(profile.agentId, extPath)
    if (synced.ok) {
      const trimmed = synced.content.trim()
      const warning = joinWarnings(
        synced.truncated
          ? `External persona file "${extPath}" exceeded 64 KiB cap and was truncated.`
          : undefined,
        overlapWarning,
      )
      const readyResult: PersonaReadResult = {
        agentId: profile.agentId,
        content: synced.content,
        source: profile.personaSource,
        status: {
          state: trimmed.length > 0 ? 'ready' : 'empty',
          targetFilePath: extPath,
          charCount: trimmed.length,
          ...(warning ? { warning } : {}),
          lastSyncedAt: synced.syncedAt,
        },
      }
      this.externalMemoryCache.set(profile.agentId, {
        filePath: extPath,
        result: readyResult,
        checkedAtMs: now,
        sourceMtimeMs: synced.mtimeMs,
        sourceSize: synced.size,
      })
      return readyResult
    }

    const fallback = this.buildExternalFallbackResult(
      profile,
      extPath,
      synced.errorMessage,
      overlapWarning,
    )
    this.externalMemoryCache.set(profile.agentId, {
      filePath: extPath,
      result: fallback,
      checkedAtMs: now,
    })
    return fallback
  }

  /**
   * Strict persona reader (`A-P1-05`):
   * - When `rawAgentId` is explicitly supplied, requires that exact profile and throws `404 APSIS_AGENT_NOT_FOUND`
   *   if unknown or deleted (NEVER falls back to `default`).
   * - When `rawAgentId` is omitted, reads the current default profile.
   */
  readPersonaPrompt(rawAgentId?: string): PersonaReadResult {
    const profile =
      rawAgentId !== undefined
        ? this.requireProfile(rawAgentId)
        : (this.getProfile(this.getDefaultAgentId()) ?? this.buildSeededDefaultProfile())
    return this.readPersonaForProfile(profile, { preferCache: false })
  }

  /**
   * Exact non-throwing persona reader (`A-P1-05`): returns `undefined` when `rawAgentId` does not exist,
   * never substituting `default`'s persona for another or deleted agent.
   */
  readPersonaPromptExact(
    rawAgentId: string,
    options: { readonly preferCache?: boolean } = {},
  ): PersonaReadResult | undefined {
    const profile = this.getProfile(rawAgentId)
    if (!profile) return undefined
    return this.readPersonaForProfile(profile, options)
  }

  /**
   * Session-rendering fallback reader (`A-P1-05`): used solely when rendering an active session's system prompt
   * so deleting a profile cannot crash an existing session.
   */
  readPersonaPromptForSession(
    rawAgentId?: string,
    options: { readonly preferCache?: boolean } = {},
  ): PersonaReadResult {
    const profile =
      (rawAgentId ? this.getProfile(rawAgentId) : undefined) ??
      this.getProfile(this.getDefaultAgentId()) ??
      this.buildSeededDefaultProfile()
    return this.readPersonaForProfile(profile, options)
  }

  // --- Custom Bundle Snapshot Backup & Rollback (`Step 3A` AI-guided customization safety net) ---

  private customBundleBackupIndexFile(): string {
    return join(this.customBundleBackupsDir, 'index.json')
  }

  listCustomBundleBackups(): readonly CustomBundleBackupSummary[] {
    const idxFile = this.customBundleBackupIndexFile()
    if (!existsSync(idxFile)) return []
    try {
      const raw = JSON.parse(readUtf8SyncWithRetry(idxFile)) as unknown
      if (!Array.isArray(raw)) return []
      return raw as CustomBundleBackupSummary[]
    } catch {
      return []
    }
  }

  createCustomBundleBackup(rawBundleId: string, note?: string): CustomBundleBackupSummary {
    const bundleId = assertSafeBundleId(rawBundleId)
    mkdirSync(this.customBundlesRootDir, { recursive: true })
    mkdirSync(this.customBundleBackupsDir, { recursive: true })

    const bundleDir = join(this.customBundlesRootDir, bundleId)
    const existedBefore = existsSync(bundleDir)
    const ts = new Date().toISOString().replace(/[:.]/g, '-')
    const backupId = `${ts}-${bundleId}`
    const snapshotDir = join(this.customBundleBackupsDir, backupId, 'bundle')

    if (existedBefore) {
      mkdirSync(dirname(snapshotDir), { recursive: true })
      cpSync(bundleDir, snapshotDir, { recursive: true })
    } else {
      mkdirSync(join(this.customBundleBackupsDir, backupId), { recursive: true })
    }

    const entry: CustomBundleBackupSummary = {
      backupId,
      bundleId,
      bundleDir,
      existedBefore,
      createdAt: new Date().toISOString(),
      ...(note?.trim() ? { note: note.trim().slice(0, 240) } : {}),
    }

    const next = [entry, ...this.listCustomBundleBackups()].slice(0, 50)
    writeJsonAtomicSync(this.customBundleBackupIndexFile(), next)
    return entry
  }

  rollbackCustomBundleBackup(backupId: string): CustomBundleBackupSummary {
    const cleanId = backupId.trim()
    if (
      !cleanId ||
      cleanId.includes('..') ||
      cleanId.includes('/') ||
      cleanId.includes('\\') ||
      cleanId.includes(sep)
    ) {
      throw new AgentProfileError(
        `Invalid backupId "${backupId}".`,
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }

    const all = this.listCustomBundleBackups()
    const target = all.find(b => b.backupId === cleanId)
    if (!target) {
      throw new AgentProfileError(
        `Custom bundle backup "${cleanId}" not found.`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }

    const bundleDir = join(this.customBundlesRootDir, assertSafeBundleId(target.bundleId))
    const snapshotDir = join(this.customBundleBackupsDir, cleanId, 'bundle')

    if (!target.existedBefore) {
      rmSync(bundleDir, { recursive: true, force: true })
      return target
    }

    if (!existsSync(snapshotDir)) {
      throw new AgentProfileError(
        `Backup directory for "${cleanId}" is missing on disk.`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }

    rmSync(bundleDir, { recursive: true, force: true })
    mkdirSync(dirname(bundleDir), { recursive: true })
    cpSync(snapshotDir, bundleDir, { recursive: true })
    return target
  }
}

export { isSubpathOrSameCanonical }
