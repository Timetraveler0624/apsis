import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { open as fsOpen } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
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
import { pinyin } from 'pinyin-pro'
import type {
  AgentDefaultMode,
  AgentProfileRecord,
  AgentProfileSummary,
  AllowedAvatarMimeType,
  ArchivedAgentProfileSnapshot,
  CreateAgentProfileInput,
  CreateUserPersonaInput,
  CustomBundleBackupSummary,
  ManagedPersonaVersionDetail,
  ManagedPersonaVersionReason,
  ManagedPersonaVersionSummary,
  PersistedAgentProfilesFile,
  PersistedUserPersonasFile,
  PersonaReadResult,
  PersonaSourceConfig,
  PersonaStatusView,
  RestoreOrphanAgentResult,
  RollbackManagedPersonaVersionResult,
  SkillFilterConfig,
  UpdateAgentProfileInput,
  UpdateUserPersonaInput,
  UploadAgentAvatarInput,
  UploadAgentAvatarResult,
  UploadUserPersonaAvatarInput,
  UploadUserPersonaAvatarResult,
  UserPersonaRecord,
} from './types.js'

const SAFE_AGENT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/
const SAFE_BUNDLE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/

/** Public HTTP path prefix for local avatar uploads (`POST`) and static serving (`GET /:agentId/:filename`). */
export const AGENT_PROFILE_AVATARS_PATH = '/api/apsis/agents/avatars'

/** Public HTTP path prefix for user persona avatar uploads (`POST`) and static serving (`GET /:personaId/:filename`). */
export const AGENT_PROFILE_USER_AVATARS_PATH = '/api/apsis/agents/user-avatars'

/** Reserved subdirectory under `$DSH_HOME/agents/` for user persona avatars (cannot collide with safe agent slugs). */
export const USER_PERSONAS_DIR_NAME = '_user-personas'

/** Maximum allowed length of a User Persona `displayName`. */
export const MAX_USER_PERSONA_DISPLAY_NAME_LENGTH = 80

/** Maximum allowed length of a User Persona `bio`. */
export const MAX_USER_PERSONA_BIO_LENGTH = 1000

/** Strict local avatar filename regex (`avatar-<timestamp>-<rand4..8>.<png|jpg|webp>`). */
export const SAFE_AVATAR_FILENAME_RE = /^avatar-\d+-[a-z0-9]{4,8}\.(png|jpg|webp)$/

/** Strict managed `SOUL.md` snapshot version identifier regex. */
export const SAFE_PERSONA_VERSION_ID_RE = /^v-\d+-[a-z0-9]{4,12}$/

/** Maximum allowed length of `homeGreeting` after whitespace/newline normalization. */
export const MAX_HOME_GREETING_LENGTH = 160

/** Maximum decoded binary size for an uploaded local avatar (300 KiB). */
export const MAX_AVATAR_DECODED_BYTES = 300 * 1024

/** Maximum number of managed `SOUL.md` snapshots retained per agent. */
export const MAX_MANAGED_PERSONA_VERSIONS = 20
/**
 * UX-7.9: consecutive `manual_edit` SOUL.md writes within this window of the newest `manual_edit`
 * snapshot reuse it as the rollback baseline (no redundant snapshot; protects the 20-entry cap).
 */
export const SOUL_MANUAL_EDIT_MERGE_WINDOW_MS = 180_000

/** Maximum persona content size loaded into prompt/cache (matches upstream `agent-instructions` 64 KiB cap). */
export const MAX_PERSONA_BYTES = 64 * 1024

/** Default async refresh timeout for external persona files so remote mounts never hang the Host. */
export const DEFAULT_EXTERNAL_PERSONA_TIMEOUT_MS = 4_000

const PRIVATE_FILE_MODE = 0o600
const EXTERNAL_CACHE_REFRESH_COOLDOWN_MS = 2_000
const ARCHIVED_PROFILE_FILENAME = '.archived-profile.json'

const AVATAR_MIME_TO_EXT: Readonly<Record<AllowedAvatarMimeType, 'png' | 'jpg' | 'webp'>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
}

const AVATAR_EXT_TO_MIME: Readonly<Record<string, AllowedAvatarMimeType>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
}

const KNOWN_TOP_LEVEL_KEYS = new Set(['schemaVersion', 'activeAgentId', 'profiles'])
const KNOWN_PROFILE_KEYS = new Set([
  'agentId',
  'displayName',
  'avatar',
  'accentColor',
  'bio',
  'homeGreeting',
  'personaSource',
  'primaryModel',
  'defaultWorkspace',
  'defaultMode',
  'skillFilter',
  'createdAt',
  'updatedAt',
])
const KNOWN_USER_PERSONAS_TOP_LEVEL_KEYS = new Set([
  'schemaVersion',
  'activeUserPersonaId',
  'userPersonas',
])
const KNOWN_USER_PERSONA_KEYS = new Set([
  'personaId',
  'displayName',
  'bio',
  'avatar',
  'createdAt',
  'updatedAt',
])

/** Curated calm low-saturation accent palette aligned 1:1 with ui-shell AGENT_ACCENT_PRESETS. */
export const DEFAULT_ACCENT_PALETTE: readonly string[] = [
  '#88C0D0',
  '#97B38B',
  '#D2C5AC',
  '#A393CC',
  '#6FA8A6',
  '#C98899',
  '#D4A96A',
  '#99A9BC',
]

export type AgentProfileErrorCode =
  | 'APSIS_AGENT_BAD_REQUEST'
  | 'APSIS_AGENT_NOT_FOUND'
  | 'APSIS_AGENT_CONFLICT'
  | 'APSIS_AGENT_ARCHIVED_CONFLICT'
  | 'APSIS_AGENT_SESSION_LOCKED'
  | 'APSIS_AGENT_SESSION_BUSY'
  | 'APSIS_AGENT_NO_REGENERABLE_TURN'
  | 'APSIS_AGENT_NO_EDITABLE_TURN'
  | 'APSIS_AGENT_USER_MESSAGE_NOT_FOUND'
  | 'APSIS_REGENERATE_TOOL_TURN_FORBIDDEN'
  | 'APSIS_AGENT_FORBIDDEN_PATH'
  | 'APSIS_AGENT_READONLY_STORAGE'
  | 'APSIS_AGENT_PAYLOAD_TOO_LARGE'
  | 'APSIS_AGENT_SERVICE_UNAVAILABLE'

export class AgentProfileError extends Error {
  readonly code: AgentProfileErrorCode
  readonly statusCode: 400 | 403 | 404 | 409 | 413 | 503

  constructor(
    message: string,
    code: AgentProfileErrorCode,
    statusCode: 400 | 403 | 404 | 409 | 413 | 503 = 400,
  ) {
    super(message)
    this.name = 'AgentProfileError'
    this.code = code
    this.statusCode = statusCode
  }
}

export interface ReadLocalAvatarResult {
  readonly bytes: Buffer
  readonly mimeType: AllowedAvatarMimeType
  readonly filename: string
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

export function isSafeAgentSlug(raw: string): boolean {
  const trimmed = raw.trim()
  return SAFE_AGENT_SLUG_RE.test(trimmed) && !isWindowsReservedDeviceName(trimmed)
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

export function assertSafeUserPersonaSlug(raw: string): string {
  if (typeof raw !== 'string') {
    throw new AgentProfileError(
      `Invalid personaId "${String(raw)}": expected a safe slug string.`,
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  const trimmed = raw.trim()
  if (!SAFE_AGENT_SLUG_RE.test(trimmed)) {
    throw new AgentProfileError(
      `Invalid personaId "${raw}": expected 1-48 lowercase ASCII letters, digits, hyphens, or underscores starting with [a-z0-9].`,
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  if (isWindowsReservedDeviceName(trimmed)) {
    throw new AgentProfileError(
      `Invalid personaId "${raw}": Windows reserved device names (con, prn, aux, nul, com1-com9, lpt1-lpt9) are not allowed.`,
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  return trimmed
}

/**
 * Convert a human display name (Chinese, Latin, or mixed) into a clean ASCII slug stem:
 * - Contiguous Chinese characters become compact pinyin (`沈墨` -> `shenmo`, `绿茶` -> `lvcha`)
 * - Mixed segments join cleanly with hyphens (`洛洛 Liora` -> `luoluo-liora`)
 * - Pure symbols/emoji return `''` so callers fall back to `agent-<hex>` / `persona-<hex>`.
 */
function romanizeDisplayNameToStem(displayName: string): string {
  const parts = pinyin(displayName, {
    toneType: 'none',
    type: 'array',
    nonZh: 'consecutive',
    v: true,
  })
  const groups: string[] = []
  let zhRun = ''
  for (const rawPart of parts) {
    if (/^[a-z]+$/i.test(rawPart)) {
      zhRun += rawPart.toLowerCase()
    } else {
      if (zhRun) {
        groups.push(zhRun)
        zhRun = ''
      }
      const cleaned = rawPart
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
      if (cleaned) {
        groups.push(cleaned)
      }
    }
  }
  if (zhRun) {
    groups.push(zhRun)
  }
  return groups
    .join('-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '')
}

function generateSafeAgentSlug(displayName: string, existingIds: ReadonlySet<string>): string {
  const stem = romanizeDisplayNameToStem(displayName)
  const reserved = new Set(['default', 'shared'])
  const baseIsValid =
    stem.length > 0 &&
    SAFE_AGENT_SLUG_RE.test(stem) &&
    !isWindowsReservedDeviceName(stem) &&
    !reserved.has(stem)
  if (baseIsValid && !existingIds.has(stem)) {
    return assertSafeAgentSlug(stem)
  }
  const prefix = baseIsValid ? stem : 'agent'
  for (let i = 0; i < 32; i += 1) {
    const candidate = `${prefix}-${randomBytes(3).toString('hex')}`
    if (!existingIds.has(candidate) && SAFE_AGENT_SLUG_RE.test(candidate)) {
      return assertSafeAgentSlug(candidate)
    }
  }
  return assertSafeAgentSlug(`agent-${String(Date.now())}-${randomBytes(2).toString('hex')}`)
}

function generateSafeUserPersonaSlug(displayName: string, existingIds: ReadonlySet<string>): string {
  const stem = romanizeDisplayNameToStem(displayName)
  const baseIsValid =
    stem.length > 0 && SAFE_AGENT_SLUG_RE.test(stem) && !isWindowsReservedDeviceName(stem)
  if (baseIsValid && !existingIds.has(stem)) {
    return assertSafeUserPersonaSlug(stem)
  }
  const prefix = baseIsValid ? stem : 'persona'
  for (let i = 0; i < 32; i += 1) {
    const candidate = `${prefix}-${randomBytes(3).toString('hex')}`
    if (!existingIds.has(candidate) && SAFE_AGENT_SLUG_RE.test(candidate)) {
      return assertSafeUserPersonaSlug(candidate)
    }
  }
  return assertSafeUserPersonaSlug(`persona-${String(Date.now())}-${randomBytes(2).toString('hex')}`)
}

function normalizeUserPersonaDisplayNameInput(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new AgentProfileError(
      'displayName must be a non-empty string.',
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new AgentProfileError(
      'displayName must be a non-empty string.',
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  if (trimmed.length > MAX_USER_PERSONA_DISPLAY_NAME_LENGTH) {
    throw new AgentProfileError(
      `displayName must be at most ${String(MAX_USER_PERSONA_DISPLAY_NAME_LENGTH)} characters (got ${String(trimmed.length)}).`,
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  return trimmed
}

function normalizeUserPersonaBioInput(raw: unknown): string {
  if (raw === undefined) return ''
  if (typeof raw !== 'string') {
    throw new AgentProfileError('bio must be a string.', 'APSIS_AGENT_BAD_REQUEST', 400)
  }
  const trimmed = raw.trim()
  if (trimmed.length > MAX_USER_PERSONA_BIO_LENGTH) {
    throw new AgentProfileError(
      `bio must be at most ${String(MAX_USER_PERSONA_BIO_LENGTH)} characters (got ${String(trimmed.length)}).`,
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

function normalizeManagedPersonaForHash(raw: string): string {
  return raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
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

function normalizeHomeGreetingInput(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') {
    throw new AgentProfileError('homeGreeting must be a string.', 'APSIS_AGENT_BAD_REQUEST', 400)
  }
  const normalized = raw.replace(/\s*[\r\n]+\s*/g, ' ').trim()
  if (!normalized) return undefined
  if (normalized.length > MAX_HOME_GREETING_LENGTH) {
    throw new AgentProfileError(
      `homeGreeting must be at most ${String(MAX_HOME_GREETING_LENGTH)} characters (got ${String(normalized.length)}).`,
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  return normalized
}

function normalizeHomeGreetingFromDisk(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = raw.replace(/\s*[\r\n]+\s*/g, ' ').trim().slice(0, MAX_HOME_GREETING_LENGTH)
  return normalized || undefined
}

function assertAllowedAvatarMimeType(raw: unknown): AllowedAvatarMimeType {
  if (raw === 'image/png' || raw === 'image/jpeg' || raw === 'image/webp') {
    return raw
  }
  throw new AgentProfileError(
    `Unsupported avatar mimeType "${String(raw)}": only image/png, image/jpeg, and image/webp are allowed.`,
    'APSIS_AGENT_BAD_REQUEST',
    400,
  )
}

function decodeStrictBase64Avatar(rawBase64: unknown): Buffer {
  if (typeof rawBase64 !== 'string') {
    throw new AgentProfileError(
      'Avatar dataBase64 must be a non-empty base64 string.',
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  const compact = rawBase64.replace(/[\r\n\t ]+/g, '')
  if (!compact) {
    throw new AgentProfileError(
      'Avatar dataBase64 cannot be empty.',
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new AgentProfileError(
      'Avatar dataBase64 is not valid base64.',
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0
  const estimatedBytes = (compact.length / 4) * 3 - padding
  if (estimatedBytes <= 0) {
    throw new AgentProfileError('Avatar image payload is empty.', 'APSIS_AGENT_BAD_REQUEST', 400)
  }
  if (estimatedBytes > MAX_AVATAR_DECODED_BYTES) {
    throw new AgentProfileError(
      `Avatar image exceeds the maximum allowed size of ${String(MAX_AVATAR_DECODED_BYTES)} bytes (300 KiB).`,
      'APSIS_AGENT_PAYLOAD_TOO_LARGE',
      413,
    )
  }
  const buf = Buffer.from(compact, 'base64')
  if (buf.byteLength === 0) {
    throw new AgentProfileError('Avatar image payload is empty.', 'APSIS_AGENT_BAD_REQUEST', 400)
  }
  if (buf.byteLength > MAX_AVATAR_DECODED_BYTES) {
    throw new AgentProfileError(
      `Avatar image exceeds the maximum allowed size of ${String(MAX_AVATAR_DECODED_BYTES)} bytes (300 KiB).`,
      'APSIS_AGENT_PAYLOAD_TOO_LARGE',
      413,
    )
  }
  return buf
}

function matchesAvatarMagicBytes(buf: Buffer, mimeType: AllowedAvatarMimeType): boolean {
  if (mimeType === 'image/png') {
    return (
      buf.byteLength >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    )
  }
  if (mimeType === 'image/jpeg') {
    return buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
  }
  // image/webp: RIFF....WEBP
  return (
    buf.byteLength >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  )
}

function writeBufferAtomicSync(filePath: string, data: Buffer, mode = PRIVATE_FILE_MODE): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const nonce = randomBytes(4).toString('hex')
  const tmpPath = `${filePath}.${process.pid}.${nonce}.tmp`
  try {
    writeFileSync(tmpPath, data, { mode })
    renameSyncWithRetry(tmpPath, filePath)
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // Never allow temporary file cleanup lock errors to shadow the primary failure
    }
    throw err
  }
}

export function assertSafePersonaVersionId(rawVersionId: string): string {
  if (typeof rawVersionId !== 'string' || !SAFE_PERSONA_VERSION_ID_RE.test(rawVersionId)) {
    throw new AgentProfileError(
      `Invalid persona versionId "${String(rawVersionId)}".`,
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  return rawVersionId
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

function stripNativeExtendedPathPrefix(nativePath: string): string {
  if (/^\\\\\?\\UNC\\/i.test(nativePath)) {
    return `\\\\${nativePath.slice(8)}`
  }
  if (/^\\\\\?\\[a-zA-Z]:\\/.test(nativePath)) {
    return nativePath.slice(4)
  }
  return nativePath
}

function resolveNativeRealpath(targetPath: string): string {
  const raw =
    typeof realpathSync.native === 'function'
      ? realpathSync.native(targetPath)
      : realpathSync(targetPath)
  return stripNativeExtendedPathPrefix(raw)
}

function isStrictCanonicalSubpath(
  canonicalRoot: string,
  canonicalTarget: string,
  allowSame = false,
): boolean {
  const isWin = process.platform === 'win32'
  const rootNorm = isWin ? resolve(canonicalRoot).toLowerCase() : resolve(canonicalRoot)
  const targetNorm = isWin ? resolve(canonicalTarget).toLowerCase() : resolve(canonicalTarget)
  if (rootNorm === targetNorm) return allowSame
  const rel = relative(rootNorm, targetNorm)
  return (
    rel.length > 0 &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith('../') &&
    !isAbsolute(rel)
  )
}

function isSameNormalizedFilesystemPath(pathA: string, pathB: string): boolean {
  const a = resolve(pathA)
  const b = resolve(pathB)
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return a.toLowerCase() === b.toLowerCase()
  }
  return a === b
}

function assertSafeAgentSubpathSegment(segment: string): string {
  if (
    typeof segment !== 'string' ||
    segment.length === 0 ||
    segment === '.' ||
    segment === '..' ||
    segment.includes('/') ||
    segment.includes('\\') ||
    segment.includes('\0') ||
    segment.includes(':') ||
    /[.\s]$/.test(segment)
  ) {
    throw new AgentProfileError(
      `Invalid agent subpath segment "${String(segment)}".`,
      'APSIS_AGENT_FORBIDDEN_PATH',
      403,
    )
  }
  return segment
}

export interface ContainedAgentSubpathResult {
  readonly exists: boolean
  readonly canonicalRoot: string
  readonly canonicalPath: string
  readonly stat: ReturnType<typeof lstatSync> | null
}

export interface AssertContainedAgentSubpathOptions {
  readonly expectLeafKind?: 'file' | 'dir' | 'any'
}

function assertContainedStorageSubpath(
  agentsRootDir: string,
  allSegments: readonly string[],
  options: AssertContainedAgentSubpathOptions = {},
): ContainedAgentSubpathResult {
  const expectLeafKind = options.expectLeafKind ?? 'any'

  let rootStat: ReturnType<typeof statSync>
  try {
    rootStat = statSync(agentsRootDir)
  } catch (err) {
    if ((err as { code?: string } | undefined)?.code === 'ENOENT') {
      const lexicalRoot = resolve(agentsRootDir)
      return {
        exists: false,
        canonicalRoot: lexicalRoot,
        canonicalPath: join(lexicalRoot, ...allSegments),
        stat: null,
      }
    }
    throw err
  }
  if (!rootStat.isDirectory()) {
    throw new AgentProfileError(
      `Agents storage root "${agentsRootDir}" is not a directory.`,
      'APSIS_AGENT_FORBIDDEN_PATH',
      403,
    )
  }

  const canonicalRoot = resolveNativeRealpath(agentsRootDir)
  let currentExpectedPath = canonicalRoot

  for (let i = 0; i < allSegments.length; i += 1) {
    const seg = allSegments[i]!
    const isLast = i === allSegments.length - 1
    currentExpectedPath = join(currentExpectedPath, seg)

    let st: ReturnType<typeof lstatSync>
    try {
      st = lstatSync(currentExpectedPath)
    } catch (err) {
      const code = (err as { code?: string } | undefined)?.code
      if (code === 'ENOENT') {
        return {
          exists: false,
          canonicalRoot,
          canonicalPath: join(canonicalRoot, ...allSegments),
          stat: null,
        }
      }
      if (code === 'ENOTDIR') {
        throw new AgentProfileError(
          `Expected directory along agent path "${allSegments.slice(0, i + 1).join('/')}".`,
          'APSIS_AGENT_FORBIDDEN_PATH',
          403,
        )
      }
      throw err
    }

    if (st.isSymbolicLink()) {
      throw new AgentProfileError(
        `Refusing symlinked or redirected agent path component "${allSegments.slice(0, i + 1).join('/')}".`,
        'APSIS_AGENT_FORBIDDEN_PATH',
        403,
      )
    }

    if (!isLast) {
      if (!st.isDirectory()) {
        throw new AgentProfileError(
          `Expected directory at agent path component "${allSegments.slice(0, i + 1).join('/')}".`,
          'APSIS_AGENT_FORBIDDEN_PATH',
          403,
        )
      }
    } else if (expectLeafKind === 'dir') {
      if (!st.isDirectory()) {
        throw new AgentProfileError(
          `Expected directory at agent path "${allSegments.join('/')}".`,
          'APSIS_AGENT_FORBIDDEN_PATH',
          403,
        )
      }
    } else if (expectLeafKind === 'file') {
      if (!st.isFile()) {
        throw new AgentProfileError(
          `Expected regular file at agent path "${allSegments.join('/')}".`,
          'APSIS_AGENT_FORBIDDEN_PATH',
          403,
        )
      }
    } else if (!st.isFile() && !st.isDirectory()) {
      throw new AgentProfileError(
        `Refusing non-regular agent path "${allSegments.join('/')}".`,
        'APSIS_AGENT_FORBIDDEN_PATH',
        403,
      )
    }

    let realCurrent: string
    try {
      realCurrent = resolveNativeRealpath(currentExpectedPath)
    } catch (err) {
      throw new AgentProfileError(
        `Failed to resolve canonical path for "${allSegments.slice(0, i + 1).join('/')}": ${err instanceof Error ? err.message : String(err)}`,
        'APSIS_AGENT_FORBIDDEN_PATH',
        403,
      )
    }

    if (
      !isStrictCanonicalSubpath(canonicalRoot, realCurrent, false) ||
      !isSameNormalizedFilesystemPath(realCurrent, currentExpectedPath)
    ) {
      throw new AgentProfileError(
        `Agent path "${allSegments.slice(0, i + 1).join('/')}" escapes agents storage root.`,
        'APSIS_AGENT_FORBIDDEN_PATH',
        403,
      )
    }

    if (isLast) {
      return {
        exists: true,
        canonicalRoot,
        canonicalPath: realCurrent,
        stat: st,
      }
    }
  }

  return {
    exists: false,
    canonicalRoot,
    canonicalPath: join(canonicalRoot, ...allSegments),
    stat: null,
  }
}

function ensureContainedStorageSubdir(agentsRootDir: string, allSegments: readonly string[]): string {
  mkdirSync(agentsRootDir, { recursive: true })
  const rootStat = statSync(agentsRootDir)
  if (!rootStat.isDirectory()) {
    throw new AgentProfileError(
      `Agents storage root "${agentsRootDir}" is not a directory.`,
      'APSIS_AGENT_FORBIDDEN_PATH',
      403,
    )
  }

  const canonicalRoot = resolveNativeRealpath(agentsRootDir)
  let currentPath = canonicalRoot

  for (let i = 0; i < allSegments.length; i += 1) {
    currentPath = join(currentPath, allSegments[i]!)
    let st: ReturnType<typeof lstatSync>
    try {
      st = lstatSync(currentPath)
    } catch (err) {
      if ((err as { code?: string } | undefined)?.code !== 'ENOENT') throw err
      try {
        mkdirSync(currentPath)
      } catch (mkdirErr) {
        if ((mkdirErr as { code?: string } | undefined)?.code !== 'EEXIST') throw mkdirErr
      }
      st = lstatSync(currentPath)
    }

    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new AgentProfileError(
        `Refusing symlinked or non-directory agent path component "${allSegments.slice(0, i + 1).join('/')}".`,
        'APSIS_AGENT_FORBIDDEN_PATH',
        403,
      )
    }

    let realCurrent: string
    try {
      realCurrent = resolveNativeRealpath(currentPath)
    } catch (err) {
      throw new AgentProfileError(
        `Failed to resolve canonical path for "${allSegments.slice(0, i + 1).join('/')}": ${err instanceof Error ? err.message : String(err)}`,
        'APSIS_AGENT_FORBIDDEN_PATH',
        403,
      )
    }

    if (
      !isStrictCanonicalSubpath(canonicalRoot, realCurrent, false) ||
      !isSameNormalizedFilesystemPath(realCurrent, currentPath)
    ) {
      throw new AgentProfileError(
        `Agent directory "${allSegments.slice(0, i + 1).join('/')}" escapes agents storage root.`,
        'APSIS_AGENT_FORBIDDEN_PATH',
        403,
      )
    }
    currentPath = realCurrent
  }

  return currentPath
}

/**
 * Strictly validate an agent storage subpath (`<agentsRootDir>/<agentId>/<...segments>`)
 * without trusting lexical `join` or leaf-only `lstat`:
 * 1. Resolves `realpath` of `agentsRootDir` (when present);
 * 2. Walks EVERY existing component (`<agentId>`, `.soul-history`, leaf files) via `lstat`
 *    (rejecting any symlink/junction or unexpected entry type);
 * 3. Verifies `realpath` of EVERY existing component remains strictly contained inside
 *    `agentsRootDir` and matches the expected canonical path (defeating both outside escapes
 *    and cross-agent internal redirections).
 */
export function assertContainedAgentSubpath(
  agentsRootDir: string,
  rawAgentId: string,
  segments: readonly string[] = [],
  options: AssertContainedAgentSubpathOptions = {},
): ContainedAgentSubpathResult {
  const safeAgentId = assertSafeAgentSlug(rawAgentId)
  const safeSegments = segments.map(assertSafeAgentSubpathSegment)
  return assertContainedStorageSubpath(agentsRootDir, [safeAgentId, ...safeSegments], options)
}

function ensureContainedAgentSubdir(
  agentsRootDir: string,
  rawAgentId: string,
  segments: readonly string[] = [],
): string {
  const safeAgentId = assertSafeAgentSlug(rawAgentId)
  const safeSegments = segments.map(assertSafeAgentSubpathSegment)
  return ensureContainedStorageSubdir(agentsRootDir, [safeAgentId, ...safeSegments])
}

/**
 * Strictly validate a user-persona storage subpath (`<agentsRootDir>/_user-personas/<personaId>/<...segments>`)
 * walking every segment from `agentsRootDir` via `lstatSync` + `realpathSync.native`.
 */
export function assertContainedUserPersonaSubpath(
  agentsRootDir: string,
  rawPersonaId: string,
  segments: readonly string[] = [],
  options: AssertContainedAgentSubpathOptions = {},
): ContainedAgentSubpathResult {
  const safePersonaId = assertSafeUserPersonaSlug(rawPersonaId)
  const safeSegments = segments.map(assertSafeAgentSubpathSegment)
  return assertContainedStorageSubpath(
    agentsRootDir,
    [USER_PERSONAS_DIR_NAME, safePersonaId, ...safeSegments],
    options,
  )
}

function ensureContainedUserPersonaSubdir(
  agentsRootDir: string,
  rawPersonaId: string,
  segments: readonly string[] = [],
): string {
  const safePersonaId = assertSafeUserPersonaSlug(rawPersonaId)
  const safeSegments = segments.map(assertSafeAgentSubpathSegment)
  return ensureContainedStorageSubdir(agentsRootDir, [
    USER_PERSONAS_DIR_NAME,
    safePersonaId,
    ...safeSegments,
  ])
}

function directoryContainsSymlink(dirPath: string, maxDepth = 4): boolean {
  if (maxDepth < 0) return true
  for (const entry of readdirSync(dirPath)) {
    const childPath = join(dirPath, entry)
    const st = lstatSync(childPath)
    if (st.isSymbolicLink()) return true
    if (st.isDirectory() && directoryContainsSymlink(childPath, maxDepth - 1)) return true
  }
  return false
}

interface StoredManagedPersonaVersionEntry extends ManagedPersonaVersionSummary {
  /** SHA-256 of the normalized SOUL.md content written when opening/extending a manual_edit merge window. */
  readonly mergedTargetSha256?: string
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/

function sha256Utf8Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

interface StagedManagedPersonaVersion {
  readonly agentId: string
  readonly versionFilePath: string
  readonly summary: StoredManagedPersonaVersionEntry
  readonly existingEntries: readonly StoredManagedPersonaVersionEntry[]
}

interface PendingStaleAvatarEntry {
  readonly agentId: string
  readonly filename: string
  timerAttempts: number
}

const MAX_PENDING_STALE_AVATARS = 256
const MAX_STALE_AVATAR_TIMER_ATTEMPTS = 3
const STALE_AVATAR_RETRY_DELAY_MS = 250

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
  readonly userPersonasFilePath: string
  readonly userPersonasRootDir: string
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
  private lastBootstrappedStale = false
  private lastStoreError: string | null = null

  // In-memory user-personas registry cache keyed by `(mtimeMs, size)` (sibling file `$DSH_HOME/agents/user-personas.json`)
  private cachedUserPersonasState: PersistedUserPersonasFile | null = null
  private cachedUserPersonasMtimeMs: number | null = null
  private cachedUserPersonasSize: number | null = null
  private cachedUserPersonasTopExtras: Record<string, unknown> = {}
  private cachedUserPersonaExtras = new Map<string, Record<string, unknown>>()
  private userPersonasDegradedReason: 'corrupt' | 'future_schema' | 'io_error' | null = null
  private lastUserPersonasStoreError: string | null = null

  // In-memory external persona cache & in-flight async refreshes (`A-P1-02`, `P3R2-P1-06`)
  private readonly externalMemoryCache = new Map<string, ExternalPersonaMemoryEntry>()
  // Cached `(path, mtimeMs, size) -> contentSha256` for managed SOUL.md status reads (`R3-P2-07`)
  private readonly managedShaCache = new Map<
    string,
    { readonly path: string; readonly mtimeMs: number; readonly size: number; readonly sha256: string }
  >()
  private readonly inFlightExternalRefreshes = new Map<
    string,
    {
      readonly filePath: string
      readonly generation: number
      readonly promise: Promise<PersonaReadResult>
    }
  >()
  private readonly personaLinkGeneration = new Map<string, number>()

  // Pending stale local avatar files (e.g. transiently locked on Windows) retried on timer & subsequent mutations (`P2-11`)
  private readonly pendingStaleAvatars = new Map<string, PendingStaleAvatarEntry>()
  private staleAvatarCleanupTimer: ReturnType<typeof setTimeout> | null = null
  private readonly pendingStaleUserAvatars = new Map<
    string,
    { readonly personaId: string; readonly filename: string; timerAttempts: number }
  >()
  private staleUserAvatarCleanupTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: AgentProfileStoreOptions) {
    this.dshHomeDir = resolve(options.dshHomeDir)
    this.userHomeDir = resolve(options.userHomeDir ?? homedir())
    this.staticDefaultAgentId = assertSafeAgentSlug(options.defaultAgentId ?? 'default')
    this.defaultAgentIdGetter = options.getDefaultAgentId
    this.allowUncGetter = options.getAllowUncExternalPersona
    this.onExternalCacheUpdated = options.onExternalCacheUpdated
    this.agentsRootDir = join(this.dshHomeDir, 'agents')
    this.profilesFilePath = join(this.agentsRootDir, 'profiles.json')
    this.userPersonasFilePath = join(this.agentsRootDir, 'user-personas.json')
    this.userPersonasRootDir = join(this.agentsRootDir, USER_PERSONAS_DIR_NAME)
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
    return (
      joinWarnings(this.lastStoreError ?? undefined, this.lastUserPersonasStoreError ?? undefined) ??
      null
    )
  }

  isReadOnlyDegraded(): boolean {
    return this.degradedReadOnlyReason !== null
  }

  isUserPersonasReadOnlyDegraded(): boolean {
    return this.userPersonasDegradedReason !== null
  }

  agentDirFor(rawAgentId: string): string {
    return join(this.agentsRootDir, assertSafeAgentSlug(rawAgentId))
  }

  userPersonaDirFor(rawPersonaId: string): string {
    return join(this.userPersonasRootDir, assertSafeUserPersonaSlug(rawPersonaId))
  }

  managedSoulPathFor(rawAgentId: string): string {
    return join(this.agentDirFor(rawAgentId), 'SOUL.md')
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

  private listCorruptUserPersonasQuarantineFiles(): string[] {
    try {
      return readdirSync(this.agentsRootDir).filter(name =>
        name.startsWith('user-personas.json.corrupt-'),
      )
    } catch {
      return []
    }
  }

  dispose(): void {
    if (this.staleAvatarCleanupTimer !== null) {
      clearTimeout(this.staleAvatarCleanupTimer)
      this.staleAvatarCleanupTimer = null
    }
    if (this.staleUserAvatarCleanupTimer !== null) {
      clearTimeout(this.staleUserAvatarCleanupTimer)
      this.staleUserAvatarCleanupTimer = null
    }
  }

  private assertContainedAgentSubpath(
    rawAgentId: string,
    segments: readonly string[] = [],
    options: AssertContainedAgentSubpathOptions = {},
  ): ContainedAgentSubpathResult {
    return assertContainedAgentSubpath(this.agentsRootDir, rawAgentId, segments, options)
  }

  private ensureContainedAgentSubdir(
    rawAgentId: string,
    segments: readonly string[] = [],
  ): string {
    return ensureContainedAgentSubdir(this.agentsRootDir, rawAgentId, segments)
  }

  private unlinkFileSync(filePath: string): void {
    rmSync(filePath, { force: true })
  }

  private writeManagedSoulFileSync(filePath: string, content: string): void {
    writeUtf8AtomicSync(filePath, content, { mode: PRIVATE_FILE_MODE })
  }

  private clearExternalCacheFilesAndMemory(agentId: string): void {
    this.bumpPersonaGeneration(agentId)
    this.externalMemoryCache.delete(agentId)
    for (const filename of ['.external-persona.cache.md', '.external-persona.meta.json']) {
      try {
        const info = this.assertContainedAgentSubpath(agentId, [filename], {
          expectLeafKind: 'file',
        })
        if (info.exists) this.unlinkFileSync(info.canonicalPath)
      } catch {
        // Best-effort cleanup (never follows symlinks/junctions or deletes outside agentsRootDir)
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

      const homeGreeting = normalizeHomeGreetingFromDisk(entry.homeGreeting)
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
        ...(homeGreeting ? { homeGreeting } : {}),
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
        this.lastBootstrappedStale = true
        return this.cachedState
      }
      this.degradedReadOnlyReason = 'io_error'
      this.lastBootstrappedStale = true
      this.cachedState = this.buildFallbackReadOnlyState()
      return this.cachedState
    }

    // Fast path: in-memory cache hit when `(mtimeMs, size)` is unchanged -> 0 `readFileSync` calls!
    if (
      this.cachedState !== null &&
      this.cachedMtimeMs === fileStat.mtimeMs &&
      this.cachedSize === fileStat.size
    ) {
      this.lastBootstrappedStale = false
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
        this.lastBootstrappedStale = true
        return this.cachedState
      }
      this.degradedReadOnlyReason = 'io_error'
      this.lastBootstrappedStale = true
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
    this.lastBootstrappedStale = false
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
    this.ensureContainedAgentSubdir(agentId)
    const soulInfo = this.assertContainedAgentSubpath(agentId, ['SOUL.md'], {
      expectLeafKind: 'file',
    })
    if (!soulInfo.exists) {
      this.writeManagedSoulFileSync(soulInfo.canonicalPath, initialContent)
    }
    return soulInfo.canonicalPath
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

  reorderProfiles(
    rawAgentIds: readonly string[],
    options?: { readonly expectedOrder?: readonly string[] },
  ): {
    readonly agentIds: readonly string[]
    readonly changed: boolean
    readonly profiles: readonly AgentProfileRecord[]
  } {
    if (!Array.isArray(rawAgentIds) || rawAgentIds.length === 0) {
      throw new AgentProfileError(
        'agentIds must be a non-empty array of valid agent slugs.',
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }

    const normalizedIds: string[] = []
    const seen = new Set<string>()
    for (const rawId of rawAgentIds) {
      if (typeof rawId !== 'string') {
        throw new AgentProfileError(
          'agentIds must contain only string agent slugs.',
          'APSIS_AGENT_BAD_REQUEST',
          400,
        )
      }
      const slug = assertSafeAgentSlug(rawId)
      if (seen.has(slug)) {
        throw new AgentProfileError(
          `Duplicate agentId "${slug}" in reorder request.`,
          'APSIS_AGENT_BAD_REQUEST',
          400,
        )
      }
      seen.add(slug)
      normalizedIds.push(slug)
    }

    let expectedOrder: string[] | undefined
    if (options?.expectedOrder !== undefined) {
      if (!Array.isArray(options.expectedOrder) || options.expectedOrder.length === 0) {
        throw new AgentProfileError(
          'expectedOrder must be a non-empty array of valid agent slugs when provided.',
          'APSIS_AGENT_BAD_REQUEST',
          400,
        )
      }
      const expSeen = new Set<string>()
      expectedOrder = []
      for (const rawExp of options.expectedOrder) {
        if (typeof rawExp !== 'string') {
          throw new AgentProfileError(
            'expectedOrder must contain only string agent slugs.',
            'APSIS_AGENT_BAD_REQUEST',
            400,
          )
        }
        const slug = assertSafeAgentSlug(rawExp)
        if (expSeen.has(slug)) {
          throw new AgentProfileError(
            `Duplicate agentId "${slug}" in expectedOrder.`,
            'APSIS_AGENT_BAD_REQUEST',
            400,
          )
        }
        expSeen.add(slug)
        expectedOrder.push(slug)
      }
    }

    this.assertWritable()
    const state = this.ensureBootstrapped()
    if (this.lastBootstrappedStale) {
      throw new AgentProfileError(
        this.lastStoreError ??
          'Failed to verify latest profiles.json on disk due to transient I/O error; refusing to overwrite with stale cache.',
        'APSIS_AGENT_READONLY_STORAGE',
        409,
      )
    }
    this.assertWritable()

    if (expectedOrder !== undefined) {
      const matchesExpected =
        expectedOrder.length === state.profiles.length &&
        expectedOrder.every((id, idx) => state.profiles[idx]?.agentId === id)
      if (!matchesExpected) {
        throw new AgentProfileError(
          'Partner order changed concurrently; refresh and retry reordering.',
          'APSIS_AGENT_CONFLICT',
          409,
        )
      }
    }

    const currentById = new Map(state.profiles.map(p => [p.agentId, p]))

    if (normalizedIds.length !== state.profiles.length) {
      throw new AgentProfileError(
        'Profile list changed concurrently; refresh and retry reordering.',
        'APSIS_AGENT_CONFLICT',
        409,
      )
    }

    const nextProfiles: AgentProfileRecord[] = []
    let changed = false
    for (let i = 0; i < normalizedIds.length; i += 1) {
      const slug = normalizedIds[i]!
      const profile = currentById.get(slug)
      if (!profile) {
        throw new AgentProfileError(
          `Profile list changed concurrently (unknown agent "${slug}"); refresh and retry reordering.`,
          'APSIS_AGENT_CONFLICT',
          409,
        )
      }
      if (state.profiles[i]?.agentId !== slug) {
        changed = true
      }
      nextProfiles.push(profile)
    }

    if (changed) {
      this.persistState({
        ...state,
        profiles: nextProfiles,
      })
    }

    return {
      agentIds: normalizedIds,
      changed,
      profiles: nextProfiles,
    }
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

  private collectOccupiedAutoSlugIds(state: PersistedAgentProfilesFile): Set<string> {
    const occupied = new Set<string>(state.profiles.map(p => p.agentId.toLowerCase()))
    const scanDirs = [this.agentsRootDir, join(this.dshHomeDir, 'memory', 'agents')]
    for (const dir of scanDirs) {
      try {
        if (!existsSync(dir)) continue
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            occupied.add(entry.name.toLowerCase())
          }
        }
      } catch {
        // Best-effort directory scan; never block creation on unreadable sibling dirs
      }
    }
    return occupied
  }

  createProfile(input: CreateAgentProfileInput): AgentProfileRecord {
    const displayName = input.displayName.trim().slice(0, 80)
    if (!displayName) {
      throw new AgentProfileError(
        'displayName must be a non-empty string.',
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }

    this.assertWritable()
    const state = this.ensureBootstrapped()
    const existingIds = new Set(state.profiles.map(p => p.agentId))
    const rawAgentId = typeof input.agentId === 'string' ? input.agentId.trim() : ''
    const agentId = rawAgentId
      ? assertSafeAgentSlug(rawAgentId)
      : generateSafeAgentSlug(displayName, this.collectOccupiedAutoSlugIds(state))
    if (existingIds.has(agentId)) {
      throw new AgentProfileError(
        `Agent profile "${agentId}" already exists (agentId is immutable; use updateProfile to edit metadata).`,
        'APSIS_AGENT_CONFLICT',
        409,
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
    const homeGreeting =
      input.homeGreeting !== undefined && input.homeGreeting !== null
        ? normalizeHomeGreetingInput(input.homeGreeting)
        : undefined
    const now = new Date().toISOString()

    const created: AgentProfileRecord = {
      agentId,
      displayName,
      ...(input.avatar?.trim() ? { avatar: input.avatar.trim().slice(0, 512) } : {}),
      accentColor: normalizeAccentColor(input.accentColor, state.profiles.length),
      bio: (input.bio ?? '').trim().slice(0, 500),
      ...(homeGreeting ? { homeGreeting } : {}),
      personaSource,
      ...(primaryModel ? { primaryModel } : {}),
      ...(defaultWorkspace ? { defaultWorkspace } : {}),
      defaultMode: normalizeDefaultMode(input.defaultMode, 'chat'),
      ...(skillFilter ? { skillFilter } : {}),
      createdAt: now,
      updatedAt: now,
    }

    // Validate containment of agent directory / .soul-history / SOUL.md BEFORE any conflict check, cleanup, or writes (`P1-02`)
    this.assertContainedAgentSubpath(agentId, [], { expectLeafKind: 'dir' })
    this.assertContainedAgentSubpath(agentId, ['.soul-history'], { expectLeafKind: 'dir' })
    this.assertContainedAgentSubpath(agentId, ['SOUL.md'], { expectLeafKind: 'file' })

    // P2-01: Protect explicitly retained partners (`.archived-profile.json` written by `deleteProfileAsync(..., { purgeMemory: false })`)
    // from silent overwrite / private memory cross-inheritance when creating a new partner with the same ID.
    if (this.readArchivedProfileSnapshot(agentId) !== null) {
      throw new AgentProfileError(
        `Agent id "${agentId}" has retained idle memory on disk; restore it from "Idle Memories" or purge it first before reusing this id.`,
        'APSIS_AGENT_ARCHIVED_CONFLICT',
        409,
      )
    }

    // `A-P2-03`: Always overwrite SOUL.md and clear stale external cache / history / avatars when creating (including re-creating a previously deleted id)
    this.clearExternalCacheFilesAndMemory(agentId)
    this.clearArchivedProfileSnapshotBestEffort(agentId)
    this.clearSoulHistoryDirBestEffort(agentId)
    this.cleanupLocalAvatarFilesBestEffort(
      agentId,
      this.parseLocalAvatarFilename(agentId, created.avatar),
    )
    this.ensureContainedAgentSubdir(agentId)
    const soulTarget = this.assertContainedAgentSubpath(agentId, ['SOUL.md'], {
      expectLeafKind: 'file',
    }).canonicalPath
    const initialPersona = (input.initialPersonaContent ?? '').replace(/\r\n/g, '\n')
    this.writeManagedSoulFileSync(soulTarget, initialPersona)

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

    const nextHomeGreeting =
      patch.homeGreeting === null
        ? undefined
        : patch.homeGreeting !== undefined
          ? normalizeHomeGreetingInput(patch.homeGreeting)
          : current.homeGreeting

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
      ...(nextHomeGreeting ? { homeGreeting: nextHomeGreeting } : {}),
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

    // Apply filesystem / external-cache / local-avatar side effects ONLY after registry commit succeeds (`P3R4-P1-02`).
    if (patch.avatar !== undefined && current.avatar !== updated.avatar) {
      this.cleanupLocalAvatarFilesBestEffort(
        agentId,
        this.parseLocalAvatarFilename(agentId, updated.avatar),
      )
    } else if (this.pendingStaleAvatars.size > 0) {
      this.retryPendingStaleAvatarCleanup()
    }
    if (ensureManagedAfterCommit) {
      this.ensureManagedFileExists(agentId)
    }
    if (personaCacheAction === 'clear') {
      this.clearExternalCacheFilesAndMemory(agentId)
    } else if (personaCacheAction === 'bump') {
      this.bumpPersonaGeneration(agentId)
      this.externalMemoryCache.delete(agentId)
    }
    // R3-P2-04: Any personaSource transition committed via updateProfile closes any open
    // managed manual_edit merge window so subsequent managed writes snapshot cleanly.
    const personaSourceChanged =
      patch.personaSource !== undefined &&
      (current.personaSource.kind !== updated.personaSource.kind ||
        (current.personaSource.kind === 'external' &&
          updated.personaSource.kind === 'external' &&
          current.personaSource.filePath !== updated.personaSource.filePath))
    if (personaSourceChanged) {
      this.clearManualEditMergeWindowBestEffort(agentId)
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

  /**
   * Verify `$DSH_HOME/agents` itself is not a symlink, Windows junction, or redirected reparse point (`P1-02`).
   * Checks every path component from canonical `dshHomeDir` down to `agentsRootDir`.
   */
  assertAgentsRootUnredirected(): void {
    let realHome: string
    try {
      realHome = resolveNativeRealpath(this.dshHomeDir)
    } catch (err) {
      if ((err as { code?: string } | undefined)?.code === 'ENOENT') {
        return
      }
      throw err
    }
    const rel = relative(resolve(this.dshHomeDir), resolve(this.agentsRootDir))
    const segments = rel.split(/[\\/]+/).filter(Boolean)
    let cur = realHome
    for (const seg of segments) {
      cur = join(cur, seg)
      let lst: ReturnType<typeof lstatSync>
      try {
        lst = lstatSync(cur)
      } catch (err) {
        if ((err as { code?: string } | undefined)?.code === 'ENOENT') {
          return
        }
        throw err
      }
      if (lst.isSymbolicLink()) {
        throw new AgentProfileError(
          `Refusing symlink or junction at agents storage root "${cur}".`,
          'APSIS_AGENT_FORBIDDEN_PATH',
          403,
        )
      }
      if (!lst.isDirectory()) {
        throw new AgentProfileError(
          `Agents storage root "${cur}" is not a directory.`,
          'APSIS_AGENT_FORBIDDEN_PATH',
          403,
        )
      }
      const realCur = resolveNativeRealpath(cur)
      if (
        !isSameNormalizedFilesystemPath(realCur, cur) ||
        !isStrictCanonicalSubpath(realHome, realCur, false)
      ) {
        throw new AgentProfileError(
          `Refusing redirected or escaped agents storage root "${cur}".`,
          'APSIS_AGENT_FORBIDDEN_PATH',
          403,
        )
      }
    }
  }

  /** Pre-flight check that retaining `.archived-profile.json` under `$DSH_HOME/agents/<agentId>/` is strictly safe (`P1-03`/`P1-08`). */
  assertArchivedSnapshotWritable(rawAgentId: string): void {
    const agentId = assertSafeAgentSlug(rawAgentId)
    this.assertWritable()
    this.assertAgentsRootUnredirected()
    this.assertContainedAgentSubpath(agentId, [], { expectLeafKind: 'dir' })
    this.assertContainedAgentSubpath(agentId, [ARCHIVED_PROFILE_FILENAME], {
      expectLeafKind: 'file',
    })
  }

  deleteProfile(
    rawAgentId: string,
    options?: {
      readonly preserveArchivedSnapshot?: boolean
      /** When `true`, `.archived-profile.json` MUST succeed BEFORE `profiles.json` is mutated (`P1-08`). */
      readonly requireArchivedSnapshot?: boolean
      readonly purgeAgentDir?: boolean
      readonly expectedUpdatedAt?: string
    },
  ): {
    readonly deletedAgentId: string
    readonly activeAgentId: string
    readonly agentDirRemoved: boolean
    readonly agentDirPurgeError?: string
  } {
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
    const targetProfile = state.profiles.find(p => p.agentId === agentId)
    if (!targetProfile) {
      throw new AgentProfileError(
        `Agent profile "${agentId}" not found.`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }
    if (
      options?.expectedUpdatedAt !== undefined &&
      targetProfile.updatedAt !== options.expectedUpdatedAt
    ) {
      throw new AgentProfileError(
        `Agent profile "${agentId}" changed concurrently while deleting; refresh and retry.`,
        'APSIS_AGENT_CONFLICT',
        409,
      )
    }

    const preserveArchivedSnapshot = options?.preserveArchivedSnapshot === true
    const requireArchivedSnapshot = options?.requireArchivedSnapshot === true
    const purgeAgentDir = options?.purgeAgentDir === true

    if (purgeAgentDir) {
      // Fail closed on root & subtree symlink/junction containment BEFORE committing registry removal.
      this.assertAgentDirStrictlyContainedForPurge(agentId)
    }

    let wroteSnapshot = false
    if (preserveArchivedSnapshot) {
      if (requireArchivedSnapshot) {
        // P1-08: Explicit retain-memory delete MUST persist a readable snapshot before removing the profile!
        this.assertAgentsRootUnredirected()
        this.writeArchivedProfileSnapshotSync(targetProfile)
        wroteSnapshot = true
      } else {
        // Legacy synchronous best-effort snapshot (preserves `batch5` redirected-agent test contract).
        try {
          this.writeArchivedProfileSnapshotSync(targetProfile)
          wroteSnapshot = true
        } catch {
          // Ignore symlink/containment or transient IO error on optional archive metadata
        }
      }
    }

    const nextProfiles = state.profiles.filter(p => p.agentId !== agentId)
    const nextActive = state.activeAgentId === agentId ? defaultId : state.activeAgentId
    try {
      this.persistState({
        ...state,
        activeAgentId: nextActive,
        profiles: nextProfiles,
      })
    } catch (err) {
      if (wroteSnapshot) {
        this.clearArchivedProfileSnapshotBestEffort(agentId)
      }
      throw err
    }
    this.clearExternalCacheFilesAndMemory(agentId)
    this.cachedProfileExtras.delete(agentId)

    let agentDirRemoved = false
    let agentDirPurgeError: string | undefined
    if (purgeAgentDir) {
      try {
        agentDirRemoved = this.removeAgentDirectoryStrictly(agentId)
      } catch (err) {
        agentDirPurgeError = err instanceof Error ? err.message : String(err)
      }
    } else {
      this.cleanupLocalAvatarFilesBestEffort(agentId, null)
    }

    return {
      deletedAgentId: agentId,
      activeAgentId: nextActive,
      agentDirRemoved,
      ...(agentDirPurgeError ? { agentDirPurgeError } : {}),
    }
  }

  /** Pure read-only list of safe agent slug directories currently on disk under `$DSH_HOME/agents/`. */
  listDiskAgentDirs(): string[] {
    if (!existsSync(this.agentsRootDir)) return []
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(this.agentsRootDir, { withFileTypes: true })
    } catch {
      return []
    }
    const ids: string[] = []
    for (const entry of entries) {
      if (
        entry.isDirectory() &&
        !entry.isSymbolicLink() &&
        entry.name !== USER_PERSONAS_DIR_NAME &&
        SAFE_AGENT_SLUG_RE.test(entry.name) &&
        !isWindowsReservedDeviceName(entry.name)
      ) {
        ids.push(entry.name)
      }
    }
    return ids.sort()
  }

  /** Pure read-only check whether `$DSH_HOME/agents/<agentId>/SOUL.md` exists and contains non-whitespace content. */
  hasManagedSoulFile(rawAgentId: string): boolean {
    try {
      const info = this.assertContainedAgentSubpath(rawAgentId, ['SOUL.md'], {
        expectLeafKind: 'file',
      })
      if (!info.exists) return false
      const text = readUtf8SyncWithRetry(info.canonicalPath)
      return text.trim().length > 0
    } catch {
      return false
    }
  }

  /** Pure read-only load of `$DSH_HOME/agents/<agentId>/.archived-profile.json`, returning `null` if absent or malformed. */
  readArchivedProfileSnapshot(rawAgentId: string): ArchivedAgentProfileSnapshot | null {
    try {
      const agentId = assertSafeAgentSlug(rawAgentId)
      const info = this.assertContainedAgentSubpath(agentId, [ARCHIVED_PROFILE_FILENAME], {
        expectLeafKind: 'file',
      })
      if (!info.exists) return null
      const raw = JSON.parse(readUtf8SyncWithRetry(info.canonicalPath)) as Record<string, unknown>
      if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1) return null
      const displayName =
        typeof raw.displayName === 'string' && raw.displayName.trim()
          ? raw.displayName.trim().slice(0, 80)
          : agentId
      const accentColor =
        typeof raw.accentColor === 'string' && HEX_COLOR_RE.test(raw.accentColor.trim())
          ? raw.accentColor.trim().toUpperCase()
          : DEFAULT_ACCENT_PALETTE[0]!
      const bio = typeof raw.bio === 'string' ? raw.bio.trim().slice(0, 500) : ''
      const avatar =
        typeof raw.avatar === 'string' && raw.avatar.trim()
          ? raw.avatar.trim().slice(0, 512)
          : undefined
      const homeGreeting = normalizeHomeGreetingFromDisk(raw.homeGreeting)
      const defaultMode = normalizeDefaultMode(raw.defaultMode, 'chat')
      const createdAt =
        typeof raw.createdAt === 'string' && raw.createdAt.trim()
          ? raw.createdAt
          : new Date().toISOString()
      const archivedAt =
        typeof raw.archivedAt === 'string' && raw.archivedAt.trim()
          ? raw.archivedAt
          : new Date().toISOString()
      let personaSource: PersonaSourceConfig = { kind: 'managed', relPath: 'SOUL.md' }
      if (raw.personaSource && typeof raw.personaSource === 'object') {
        const ps = raw.personaSource as Record<string, unknown>
        if (ps.kind === 'external' && typeof ps.filePath === 'string' && ps.filePath.trim()) {
          personaSource = { kind: 'external', filePath: ps.filePath.trim() }
        }
      }
      let primaryModel: AgentProfileRecord['primaryModel']
      if (raw.primaryModel && typeof raw.primaryModel === 'object') {
        const pm = raw.primaryModel as Record<string, unknown>
        if (
          typeof pm.provider === 'string' &&
          pm.provider.trim() &&
          typeof pm.model === 'string' &&
          pm.model.trim()
        ) {
          primaryModel = { provider: pm.provider.trim(), model: pm.model.trim() }
        }
      }
      const defaultWorkspace =
        typeof raw.defaultWorkspace === 'string' && raw.defaultWorkspace.trim()
          ? raw.defaultWorkspace.trim()
          : undefined
      let skillFilter: SkillFilterConfig | undefined
      if (raw.skillFilter && typeof raw.skillFilter === 'object') {
        try {
          const sf = raw.skillFilter as Record<string, unknown>
          skillFilter = normalizeSkillFilter({
            ...(Array.isArray(sf.chatAllowedSkills)
              ? {
                  chatAllowedSkills: sf.chatAllowedSkills.filter(
                    (x): x is string => typeof x === 'string',
                  ),
                }
              : {}),
            ...(Array.isArray(sf.blockedSkills)
              ? {
                  blockedSkills: sf.blockedSkills.filter(
                    (x): x is string => typeof x === 'string',
                  ),
                }
              : {}),
          })
        } catch {
          skillFilter = undefined
        }
      }
      return {
        schemaVersion: 1,
        agentId,
        displayName,
        ...(avatar ? { avatar } : {}),
        accentColor,
        bio,
        ...(homeGreeting ? { homeGreeting } : {}),
        personaSource,
        ...(primaryModel ? { primaryModel } : {}),
        ...(defaultWorkspace ? { defaultWorkspace } : {}),
        defaultMode,
        ...(skillFilter ? { skillFilter } : {}),
        createdAt,
        archivedAt,
      }
    } catch {
      return null
    }
  }

  private writeArchivedProfileSnapshotSync(profile: AgentProfileRecord): void {
    this.ensureContainedAgentSubdir(profile.agentId)
    const target = this.assertContainedAgentSubpath(
      profile.agentId,
      [ARCHIVED_PROFILE_FILENAME],
      { expectLeafKind: 'file' },
    ).canonicalPath
    // Local uploaded avatar files are cleaned up on partner deletion; preserve non-local avatars only.
    const isLocalAvatar = Boolean(this.parseLocalAvatarFilename(profile.agentId, profile.avatar))
    const preservedAvatar = !isLocalAvatar && profile.avatar ? profile.avatar : undefined
    const snapshot: ArchivedAgentProfileSnapshot = {
      schemaVersion: 1,
      agentId: profile.agentId,
      displayName: profile.displayName,
      ...(preservedAvatar ? { avatar: preservedAvatar } : {}),
      accentColor: profile.accentColor,
      bio: profile.bio,
      ...(profile.homeGreeting ? { homeGreeting: profile.homeGreeting } : {}),
      personaSource: profile.personaSource,
      ...(profile.primaryModel ? { primaryModel: profile.primaryModel } : {}),
      ...(profile.defaultWorkspace ? { defaultWorkspace: profile.defaultWorkspace } : {}),
      defaultMode: profile.defaultMode,
      ...(profile.skillFilter ? { skillFilter: profile.skillFilter } : {}),
      createdAt: profile.createdAt,
      archivedAt: new Date().toISOString(),
    }
    writeJsonAtomicSync(target, snapshot)
  }

  private clearArchivedProfileSnapshotBestEffort(agentId: string): void {
    try {
      const info = this.assertContainedAgentSubpath(agentId, [ARCHIVED_PROFILE_FILENAME], {
        expectLeafKind: 'file',
      })
      if (info.exists) {
        rmSync(info.canonicalPath, { force: true })
      }
    } catch {
      // Best-effort cleanup
    }
  }

  /**
   * Verify `$DSH_HOME/agents/<agentId>/` and every descendant inside it stays strictly within
   * `agentsRootDir` with zero symlinks, Windows junctions, or reparse points.
   */
  assertAgentDirStrictlyContainedForPurge(
    rawAgentId: string,
  ): { readonly exists: boolean; readonly canonicalPath: string } {
    const agentId = assertSafeAgentSlug(rawAgentId)
    this.assertAgentsRootUnredirected()
    const checked = this.assertContainedAgentSubpath(agentId, [], { expectLeafKind: 'dir' })
    if (!checked.exists) {
      return { exists: false, canonicalPath: checked.canonicalPath }
    }
    const stack: string[] = [checked.canonicalPath]
    while (stack.length > 0) {
      const dir = stack.pop()!
      const entries = readdirSync(dir, { withFileTypes: true })
      for (const entry of entries) {
        const child = join(dir, entry.name)
        const lst = lstatSync(child)
        if (lst.isSymbolicLink()) {
          throw new AgentProfileError(
            `Refusing symlink or junction inside agent directory "${agentId}/${entry.name}".`,
            'APSIS_AGENT_FORBIDDEN_PATH',
            403,
          )
        }
        const realChild = resolveNativeRealpath(child)
        if (
          !isSameNormalizedFilesystemPath(realChild, child) ||
          !isStrictCanonicalSubpath(checked.canonicalPath, realChild, false)
        ) {
          throw new AgentProfileError(
            `Refusing escaped or redirected path inside agent directory "${agentId}/${entry.name}".`,
            'APSIS_AGENT_FORBIDDEN_PATH',
            403,
          )
        }
        if (lst.isDirectory()) {
          stack.push(realChild)
        }
      }
    }
    return { exists: true, canonicalPath: checked.canonicalPath }
  }

  /** Public write-readiness guard used by service-level destructive operations before touching disk. */
  assertStoreWritable(): void {
    this.assertWritable()
  }

  /**
   * Strictly validate and permanently remove `$DSH_HOME/agents/<agentId>/` (never touching external linked `.md` files).
   */
  removeAgentDirectoryStrictly(rawAgentId: string): boolean {
    const agentId = assertSafeAgentSlug(rawAgentId)
    const verified = this.assertAgentDirStrictlyContainedForPurge(agentId)
    // Clear any pending stale-avatar retries for this agent.
    for (const [key, entry] of [...this.pendingStaleAvatars.entries()]) {
      if (entry.agentId === agentId) {
        this.pendingStaleAvatars.delete(key)
      }
    }
    this.clearExternalCacheFilesAndMemory(agentId)
    if (!verified.exists) return false
    rmSync(verified.canonicalPath, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 60,
    })
    return true
  }

  /**
   * Restore an idle/orphan partner directory back into active `profiles.json` WITHOUT wiping
   * its preserved `SOUL.md`, `.soul-history/`, or local avatar files.
   */
  restoreOrphanProfile(
    rawAgentId: string,
    options?: { readonly hasMemoryDir?: boolean },
  ): RestoreOrphanAgentResult {
    const agentId = assertSafeAgentSlug(rawAgentId)
    this.assertWritable()
    const state = this.ensureBootstrapped()
    if (state.profiles.some(p => p.agentId === agentId)) {
      throw new AgentProfileError(
        `Agent profile "${agentId}" already exists.`,
        'APSIS_AGENT_CONFLICT',
        409,
      )
    }

    const snapshot = this.readArchivedProfileSnapshot(agentId)
    const soulInfo = this.assertContainedAgentSubpath(agentId, ['SOUL.md'], {
      expectLeafKind: 'file',
    })
    const hasExistingSoul = soulInfo.exists
    const hasMemoryDir = options?.hasMemoryDir === true
    if (!snapshot && !hasExistingSoul && !hasMemoryDir) {
      throw new AgentProfileError(
        `No idle memory or archived profile found for "${agentId}".`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }

    const allowUncPaths = this.isUncExternalPersonaAllowed()
    let personaSource: PersonaSourceConfig = { kind: 'managed', relPath: 'SOUL.md' }
    if (snapshot?.personaSource.kind === 'external') {
      try {
        personaSource = {
          kind: 'external',
          filePath: validateExternalPersonaFilePath(
            snapshot.personaSource.filePath,
            this.dshHomeDir,
            this.userHomeDir,
            { allowUncPaths },
          ),
        }
      } catch {
        personaSource = { kind: 'managed', relPath: 'SOUL.md' }
      }
    }

    let defaultWorkspace: string | undefined
    if (snapshot?.defaultWorkspace) {
      try {
        defaultWorkspace = validateDefaultWorkspacePath(
          snapshot.defaultWorkspace,
          this.userHomeDir,
          { allowUncPaths },
        )
      } catch {
        defaultWorkspace = undefined
      }
    }

    let restoredAvatar: string | undefined
    if (snapshot?.avatar) {
      const localFilename = this.parseLocalAvatarFilename(agentId, snapshot.avatar)
      if (localFilename) {
        try {
          const avInfo = this.assertContainedAgentSubpath(agentId, [localFilename], {
            expectLeafKind: 'file',
          })
          if (avInfo.exists) {
            restoredAvatar = snapshot.avatar
          }
        } catch {
          restoredAvatar = undefined
        }
      } else {
        restoredAvatar = snapshot.avatar
      }
    }

    const now = new Date().toISOString()
    const restored: AgentProfileRecord = {
      agentId,
      displayName: snapshot?.displayName ?? agentId,
      ...(restoredAvatar ? { avatar: restoredAvatar } : {}),
      accentColor: normalizeAccentColor(snapshot?.accentColor, state.profiles.length),
      bio: snapshot?.bio ?? '',
      ...(snapshot?.homeGreeting ? { homeGreeting: snapshot.homeGreeting } : {}),
      personaSource,
      ...(snapshot?.primaryModel ? { primaryModel: snapshot.primaryModel } : {}),
      ...(defaultWorkspace ? { defaultWorkspace } : {}),
      defaultMode: normalizeDefaultMode(snapshot?.defaultMode, 'chat'),
      ...(snapshot?.skillFilter ? { skillFilter: snapshot.skillFilter } : {}),
      createdAt: snapshot?.createdAt ?? now,
      updatedAt: now,
    }

    this.ensureContainedAgentSubdir(agentId)
    const soulTarget = this.assertContainedAgentSubpath(agentId, ['SOUL.md'], {
      expectLeafKind: 'file',
    })
    let preservedSoul = false
    if (soulTarget.exists) {
      try {
        preservedSoul = readUtf8SyncWithRetry(soulTarget.canonicalPath).trim().length > 0
      } catch {
        preservedSoul = false
      }
    } else {
      this.writeManagedSoulFileSync(soulTarget.canonicalPath, '')
    }

    this.cachedProfileExtras.delete(agentId)
    this.persistState({
      ...state,
      profiles: [...state.profiles, restored],
    })
    this.clearArchivedProfileSnapshotBestEffort(agentId)
    this.clearManualEditMergeWindowBestEffort(agentId)

    if (personaSource.kind === 'external') {
      if (isUncNetworkPath(personaSource.filePath)) {
        void this.refreshExternalPersonaAsync(agentId)
      } else {
        this.readPersonaForProfile(restored, { preferCache: false })
      }
    }

    return {
      profile: restored,
      restoredFromSnapshot: snapshot !== null,
      preservedSoul,
    }
  }

  writeManagedPersona(
    rawAgentId: string,
    content: string,
    options?: { readonly expectedBaseSha256?: string },
  ): PersonaReadResult {
    this.assertWritable()
    const profile = this.requireProfile(rawAgentId)
    const normalized = content.replace(/\r\n/g, '\n')
    const soulInfo = this.assertContainedAgentSubpath(profile.agentId, ['SOUL.md'], {
      expectLeafKind: 'file',
    })
    const hadPrevSoul = soulInfo.exists
    const prevSoulContent = hadPrevSoul ? readUtf8SyncWithRetry(soulInfo.canonicalPath) : null
    const prevNormalized =
      prevSoulContent !== null ? normalizeManagedPersonaForHash(prevSoulContent) : null
    const prevSha256 = sha256Utf8Hex(prevNormalized ?? '')
    const shouldSnapshotPrev =
      prevSoulContent !== null &&
      prevSoulContent.trim().length > 0 &&
      prevNormalized !== normalizeManagedPersonaForHash(normalized)
    const nextSha256 = sha256Utf8Hex(normalizeManagedPersonaForHash(normalized))

    // UX-7.9 (`R3-P1-06`, `R4-P2-03`): When `expectedBaseSha256` is explicitly provided (even `""`),
    // validate format and enforce strict CAS against external switches and concurrent edits.
    if (options?.expectedBaseSha256 !== undefined) {
      const expected = options.expectedBaseSha256.trim().toLowerCase()
      if (!SHA256_HEX_RE.test(expected)) {
        throw new AgentProfileError(
          'Invalid expectedBaseSha256: must be a 64-character SHA-256 hex digest.',
          'APSIS_AGENT_BAD_REQUEST',
          400,
        )
      }
      if (profile.personaSource.kind !== 'managed') {
        throw new AgentProfileError(
          'Managed persona conflict: partner is currently linked to an external persona file.',
          'APSIS_AGENT_CONFLICT',
          409,
        )
      }
      if (prevSha256 !== expected) {
        throw new AgentProfileError(
          'Managed persona conflict: SOUL.md was modified concurrently.',
          'APSIS_AGENT_CONFLICT',
          409,
        )
      }
    }

    // UX-7.9 (`P1-02`, `R2-P1-05`): `.soul-history/` stores the PRE-edit content. Consecutive
    // same-source `manual_edit` writes within `SOUL_MANUAL_EDIT_MERGE_WINDOW_MS` reuse that
    // window-start snapshot ONLY when the current SOUL.md content still matches the SHA-256
    // written by the previous manual_edit in this burst.
    const mergeIntoOpenWindow =
      shouldSnapshotPrev &&
      profile.personaSource.kind === 'managed' &&
      prevNormalized !== null &&
      this.hasOpenManualEditMergeWindow(profile.agentId, prevSha256)

    // Phase 1 (`P1-11`): Stage new snapshot file ONLY (do NOT mutate index.json or prune prior versions yet)
    const staged =
      shouldSnapshotPrev && !mergeIntoOpenWindow
        ? this.stageManagedPersonaVersion(
            profile.agentId,
            prevSoulContent,
            'manual_edit',
            nextSha256,
          )
        : null

    // Phase 2: Write SOUL.md and commit profiles.json (if switching from external -> managed)
    this.ensureContainedAgentSubdir(profile.agentId)
    const targetPath = this.assertContainedAgentSubpath(profile.agentId, ['SOUL.md'], {
      expectLeafKind: 'file',
    }).canonicalPath
    let wroteSoul = false
    try {
      this.writeManagedSoulFileSync(targetPath, normalized)
      wroteSoul = true
      if (profile.personaSource.kind !== 'managed') {
        this.updateProfile(profile.agentId, {
          personaSource: { kind: 'managed', relPath: 'SOUL.md' },
        })
      }
    } catch (err) {
      if (wroteSoul) {
        this.restoreManagedSoulFileBestEffort(targetPath, hadPrevSoul, prevSoulContent)
      }
      this.abortStagedManagedPersonaVersionBestEffort(staged)
      throw err
    }

    // Phase 3: ONLY AFTER both SOUL.md and profiles.json succeed, commit index.json and prune >20 snapshots
    if (staged) {
      this.commitStagedManagedPersonaVersion(staged)
    } else if (mergeIntoOpenWindow) {
      this.updateOpenManualEditMergeTargetShaBestEffort(profile.agentId, nextSha256)
    }
    if (profile.personaSource.kind !== 'managed') {
      this.clearExternalCacheFilesAndMemory(profile.agentId)
    }
    return this.readPersonaForEditor(profile.agentId)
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
    // R2-P1-08: Source transitions must close any open pre-link manual_edit merge window.
    this.clearManualEditMergeWindowBestEffort(profile.agentId)
    return this.readPersonaPrompt(profile.agentId)
  }

  unlinkExternalPersona(rawAgentId: string, copyCachedToManaged = true): PersonaReadResult {
    this.assertWritable()
    const profile = this.requireProfile(rawAgentId)
    const soulInfo = this.assertContainedAgentSubpath(profile.agentId, ['SOUL.md'], {
      expectLeafKind: 'file',
    })
    const hadPrevSoul = soulInfo.exists
    const prevSoulContent = hadPrevSoul ? readUtf8SyncWithRetry(soulInfo.canonicalPath) : null

    let contentToCopy: string | null = null
    let staged: StagedManagedPersonaVersion | null = null
    if (copyCachedToManaged && profile.personaSource.kind === 'external') {
      const currentRead = this.readPersonaForProfile(profile, { preferCache: true })
      if (currentRead.content.trim().length > 0) {
        contentToCopy = currentRead.content
        if (
          prevSoulContent !== null &&
          prevSoulContent.trim().length > 0 &&
          prevSoulContent.replace(/\r\n/g, '\n') !== contentToCopy.replace(/\r\n/g, '\n')
        ) {
          staged = this.stageManagedPersonaVersion(profile.agentId, prevSoulContent, 'unlink_copy')
        }
      }
    }

    let wroteManagedSoul = false
    let targetPath = soulInfo.canonicalPath
    try {
      if (contentToCopy !== null) {
        this.ensureContainedAgentSubdir(profile.agentId)
        targetPath = this.assertContainedAgentSubpath(profile.agentId, ['SOUL.md'], {
          expectLeafKind: 'file',
        }).canonicalPath
        this.writeManagedSoulFileSync(targetPath, contentToCopy)
        wroteManagedSoul = true
      }
      this.updateProfile(profile.agentId, {
        personaSource: { kind: 'managed', relPath: 'SOUL.md' },
      })
    } catch (err) {
      if (wroteManagedSoul) {
        this.restoreManagedSoulFileBestEffort(targetPath, hadPrevSoul, prevSoulContent)
      }
      this.abortStagedManagedPersonaVersionBestEffort(staged)
      throw err
    }

    // Commit staged history & remove stale external cache ONLY after SOUL.md + registry commit succeed (`P1-11`, `P3R3-P1-03`)
    this.commitStagedManagedPersonaVersion(staged)
    // R2-P1-08: Even when `copyCachedToManaged` is false (no `unlink_copy` snapshot staged),
    // leaving external mode closes any prior manual_edit merge window so the next edit snapshots B.
    this.clearManualEditMergeWindowBestEffort(profile.agentId)
    this.clearExternalCacheFilesAndMemory(profile.agentId)
    return this.readPersonaForEditor(profile.agentId)
  }

  // --- Local Avatar Upload, Static Read & Best-Effort Cleanup (Batch 5) ---

  private parseLocalAvatarFilename(agentId: string, avatarUrl: string | undefined): string | null {
    if (!avatarUrl) return null
    const prefix = `${AGENT_PROFILE_AVATARS_PATH}/${agentId}/`
    if (!avatarUrl.startsWith(prefix)) return null
    const candidate = avatarUrl.slice(prefix.length)
    return SAFE_AVATAR_FILENAME_RE.test(candidate) ? candidate : null
  }

  /**
   * Returns true iff `rawAgentId` exists in the current registry AND its active `avatar` field
   * points to `/api/apsis/agents/avatars/<agentId>/<filename>` (`P2-11`).
   */
  isActiveLocalAvatar(rawAgentId: string, rawFilename: string): boolean {
    if (
      typeof rawAgentId !== 'string' ||
      !SAFE_AGENT_SLUG_RE.test(rawAgentId) ||
      isWindowsReservedDeviceName(rawAgentId) ||
      typeof rawFilename !== 'string' ||
      !SAFE_AVATAR_FILENAME_RE.test(rawFilename)
    ) {
      return false
    }
    const profile = this.getProfile(rawAgentId)
    if (!profile) return false
    const expectedUrl = `${AGENT_PROFILE_AVATARS_PATH}/${profile.agentId}/${rawFilename}`
    return profile.avatar === expectedUrl
  }

  getPendingStaleAvatarCount(): number {
    return this.pendingStaleAvatars.size
  }

  private tryUnlinkStaleAvatarFile(
    agentId: string,
    filename: string,
    options: { readonly fromTimer?: boolean } = {},
  ): boolean {
    const key = `${agentId}/${filename}`
    if (this.isActiveLocalAvatar(agentId, filename)) {
      this.pendingStaleAvatars.delete(key)
      return true
    }

    let fileInfo: ContainedAgentSubpathResult
    try {
      fileInfo = this.assertContainedAgentSubpath(agentId, [filename], {
        expectLeafKind: 'file',
      })
    } catch {
      // Never unlink symlinked, junctioned, non-regular, or escaped paths
      this.pendingStaleAvatars.delete(key)
      return false
    }

    if (!fileInfo.exists) {
      this.pendingStaleAvatars.delete(key)
      return true
    }

    try {
      this.unlinkFileSync(fileInfo.canonicalPath)
      this.pendingStaleAvatars.delete(key)
      return true
    } catch {
      const existing = this.pendingStaleAvatars.get(key)
      if (existing) {
        existing.timerAttempts = options.fromTimer ? existing.timerAttempts + 1 : 0
      } else {
        if (this.pendingStaleAvatars.size >= MAX_PENDING_STALE_AVATARS) {
          const oldestKey = this.pendingStaleAvatars.keys().next().value
          if (oldestKey !== undefined) this.pendingStaleAvatars.delete(oldestKey)
        }
        this.pendingStaleAvatars.set(key, {
          agentId,
          filename,
          timerAttempts: options.fromTimer ? 1 : 0,
        })
      }
      this.schedulePendingStaleAvatarRetry()
      return false
    }
  }

  private schedulePendingStaleAvatarRetry(): void {
    if (this.staleAvatarCleanupTimer !== null) return
    let hasTimerEligible = false
    for (const entry of this.pendingStaleAvatars.values()) {
      if (entry.timerAttempts < MAX_STALE_AVATAR_TIMER_ATTEMPTS) {
        hasTimerEligible = true
        break
      }
    }
    if (!hasTimerEligible) return
    this.staleAvatarCleanupTimer = setTimeout(() => {
      this.staleAvatarCleanupTimer = null
      this.retryPendingStaleAvatarCleanup(true)
    }, STALE_AVATAR_RETRY_DELAY_MS)
    this.staleAvatarCleanupTimer.unref?.()
  }

  retryPendingStaleAvatarCleanup(fromTimer = false): void {
    if (this.pendingStaleAvatars.size === 0) return
    const snapshot = [...this.pendingStaleAvatars.values()]
    for (const entry of snapshot) {
      if (fromTimer && entry.timerAttempts >= MAX_STALE_AVATAR_TIMER_ATTEMPTS) continue
      this.tryUnlinkStaleAvatarFile(entry.agentId, entry.filename, { fromTimer })
    }
  }

  private cleanupLocalAvatarFilesBestEffort(agentId: string, keepFilename: string | null): void {
    this.retryPendingStaleAvatarCleanup(false)
    try {
      const dirInfo = this.assertContainedAgentSubpath(agentId, [], { expectLeafKind: 'dir' })
      if (!dirInfo.exists) return
      for (const entry of readdirSync(dirInfo.canonicalPath)) {
        if (!SAFE_AVATAR_FILENAME_RE.test(entry)) continue
        if (keepFilename && entry === keepFilename) continue
        this.tryUnlinkStaleAvatarFile(agentId, entry)
      }
    } catch {
      // Best-effort cleanup (never follows symlinks/junctions or deletes outside agentsRootDir)
    }
  }

  uploadAvatar(input: UploadAgentAvatarInput): UploadAgentAvatarResult {
    const agentId = assertSafeAgentSlug(input.agentId)
    this.assertWritable()
    this.requireProfile(agentId)

    const mimeType = assertAllowedAvatarMimeType(input.mimeType)
    const bytes = decodeStrictBase64Avatar(input.dataBase64)
    if (!matchesAvatarMagicBytes(bytes, mimeType)) {
      throw new AgentProfileError(
        `Avatar payload magic bytes do not match declared mimeType "${mimeType}".`,
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }

    const agentDir = this.ensureContainedAgentSubdir(agentId)

    const ext = AVATAR_MIME_TO_EXT[mimeType]
    const ts = Date.now()
    let filename = `avatar-${String(ts)}-${randomBytes(2).toString('hex')}.${ext}`
    let targetPath = join(agentDir, filename)
    while (existsSync(targetPath)) {
      filename = `avatar-${String(ts)}-${randomBytes(2).toString('hex')}.${ext}`
      targetPath = join(agentDir, filename)
    }
    const targetInfo = this.assertContainedAgentSubpath(agentId, [filename], {
      expectLeafKind: 'file',
    })

    writeBufferAtomicSync(targetInfo.canonicalPath, bytes, PRIVATE_FILE_MODE)
    const avatarUrl = `${AGENT_PROFILE_AVATARS_PATH}/${agentId}/${filename}`

    try {
      const profile = this.updateProfile(agentId, { avatar: avatarUrl })
      return { avatar: avatarUrl, profile }
    } catch (err) {
      this.tryUnlinkStaleAvatarFile(agentId, filename)
      throw err
    }
  }

  readLocalAvatar(rawAgentId: string, rawFilename: string): ReadLocalAvatarResult | null {
    if (
      typeof rawAgentId !== 'string' ||
      !SAFE_AGENT_SLUG_RE.test(rawAgentId) ||
      isWindowsReservedDeviceName(rawAgentId)
    ) {
      throw new AgentProfileError(
        `Invalid agentId "${String(rawAgentId)}" in avatar path.`,
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }
    if (typeof rawFilename !== 'string' || !SAFE_AVATAR_FILENAME_RE.test(rawFilename)) {
      throw new AgentProfileError(
        `Invalid avatar filename "${String(rawFilename)}".`,
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }

    // Strict multi-level realpath & lstat containment check (`P1-02`) before any read or cleanup
    const fileInfo = this.assertContainedAgentSubpath(rawAgentId, [rawFilename], {
      expectLeafKind: 'file',
    })

    // Verify active profile reference (`P2-11`): if profile was deleted or avatar was replaced/cleared,
    // immediately return 404 (null) and attempt/schedule best-effort stale file cleanup.
    if (!this.isActiveLocalAvatar(rawAgentId, rawFilename)) {
      if (fileInfo.exists) {
        this.tryUnlinkStaleAvatarFile(rawAgentId, rawFilename)
      }
      return null
    }

    if (!fileInfo.exists || !fileInfo.stat) return null
    if (fileInfo.stat.size <= 0 || fileInfo.stat.size > MAX_AVATAR_DECODED_BYTES) {
      return null
    }

    const ext = rawFilename.slice(rawFilename.lastIndexOf('.') + 1)
    const mimeType = AVATAR_EXT_TO_MIME[ext]
    if (!mimeType) return null

    const bytes = readFileSync(fileInfo.canonicalPath)
    return { bytes, mimeType, filename: rawFilename }
  }

  // --- Managed `SOUL.md` Version Snapshots & Rollback (Batch 5) ---

  soulHistoryDirFor(rawAgentId: string): string {
    return join(this.agentDirFor(rawAgentId), '.soul-history')
  }

  private clearSoulHistoryDirBestEffort(agentId: string): void {
    try {
      const dirInfo = this.assertContainedAgentSubpath(agentId, ['.soul-history'], {
        expectLeafKind: 'dir',
      })
      if (!dirInfo.exists) return
      if (directoryContainsSymlink(dirInfo.canonicalPath)) {
        return
      }
      rmSync(dirInfo.canonicalPath, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup (never follows symlinks/junctions or deletes outside agentsRootDir)
    }
  }

  private readManagedPersonaVersionIndex(agentId: string): StoredManagedPersonaVersionEntry[] {
    const indexInfo = this.assertContainedAgentSubpath(agentId, ['.soul-history', 'index.json'], {
      expectLeafKind: 'file',
    })
    if (!indexInfo.exists) return []

    let rawText: string
    try {
      rawText = readUtf8SyncWithRetry(indexInfo.canonicalPath)
    } catch (err) {
      if ((err as { code?: string } | undefined)?.code === 'ENOENT') return []
      throw new AgentProfileError(
        `Failed to read persona history index for "${agentId}": ${err instanceof Error ? err.message : String(err)}; preserving existing history.`,
        'APSIS_AGENT_READONLY_STORAGE',
        409,
      )
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawText) as unknown
    } catch (err) {
      throw new AgentProfileError(
        `Persona history index for "${agentId}" is corrupt (invalid JSON: ${err instanceof Error ? err.message : String(err)}); preserving file without overwriting.`,
        'APSIS_AGENT_READONLY_STORAGE',
        409,
      )
    }

    if (!Array.isArray(parsed)) {
      throw new AgentProfileError(
        `Persona history index for "${agentId}" is corrupt (expected JSON array); preserving file without overwriting.`,
        'APSIS_AGENT_READONLY_STORAGE',
        409,
      )
    }

    const out: StoredManagedPersonaVersionEntry[] = []
    const seenIds = new Set<string>()
    for (let idx = 0; idx < parsed.length; idx += 1) {
      const raw = parsed[idx]
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new AgentProfileError(
          `Persona history index for "${agentId}" is corrupt (entry ${String(idx)} is not an object); preserving file without overwriting.`,
          'APSIS_AGENT_READONLY_STORAGE',
          409,
        )
      }
      const rec = raw as Record<string, unknown>
      if (
        typeof rec.versionId !== 'string' ||
        !SAFE_PERSONA_VERSION_ID_RE.test(rec.versionId) ||
        (rec.agentId !== undefined && (typeof rec.agentId !== 'string' || rec.agentId !== agentId)) ||
        typeof rec.createdAt !== 'number' ||
        !Number.isFinite(rec.createdAt) ||
        (rec.reason !== 'manual_edit' &&
          rec.reason !== 'unlink_copy' &&
          rec.reason !== 'rollback_before') ||
        typeof rec.charCount !== 'number' ||
        !Number.isFinite(rec.charCount) ||
        rec.charCount < 0 ||
        typeof rec.preview !== 'string'
      ) {
        throw new AgentProfileError(
          `Persona history index for "${agentId}" is corrupt (entry ${String(idx)} has invalid schema); preserving file without overwriting.`,
          'APSIS_AGENT_READONLY_STORAGE',
          409,
        )
      }
      if (seenIds.has(rec.versionId)) {
        throw new AgentProfileError(
          `Persona history index for "${agentId}" is corrupt (duplicate versionId "${rec.versionId}"); preserving file without overwriting.`,
          'APSIS_AGENT_READONLY_STORAGE',
          409,
        )
      }
      seenIds.add(rec.versionId)
      const mergedTargetSha256 =
        typeof rec.mergedTargetSha256 === 'string' && SHA256_HEX_RE.test(rec.mergedTargetSha256)
          ? rec.mergedTargetSha256
          : undefined
      out.push({
        versionId: rec.versionId,
        agentId,
        createdAt: rec.createdAt,
        reason: rec.reason,
        charCount: rec.charCount,
        preview: rec.preview,
        ...(mergedTargetSha256 ? { mergedTargetSha256 } : {}),
      })
    }
    return out
  }

  /**
   * UX-7.9 (`P1-02`): `true` ONLY when the newest `.soul-history` entry is a `manual_edit`
   * snapshot created less than `SOUL_MANUAL_EDIT_MERGE_WINDOW_MS` ago, its snapshot file is still
   * on disk, AND the current SOUL.md SHA-256 matches `head.mergedTargetSha256` from the last
   * manual write in this burst. Out-of-band growth writes, disk edits, or partner restores break
   * the fingerprint match and force a fresh snapshot.
   */
  private hasOpenManualEditMergeWindow(agentId: string, currentSoulSha256: string): boolean {
    const head = this.readManagedPersonaVersionIndex(agentId)[0]
    if (!head || head.reason !== 'manual_edit') return false
    const age = Date.now() - head.createdAt
    if (age < 0 || age >= SOUL_MANUAL_EDIT_MERGE_WINDOW_MS) return false
    if (!head.mergedTargetSha256 || head.mergedTargetSha256 !== currentSoulSha256) return false
    if (!SAFE_PERSONA_VERSION_ID_RE.test(head.versionId)) return false
    const headFile = this.assertContainedAgentSubpath(
      agentId,
      ['.soul-history', `${head.versionId}.md`],
      { expectLeafKind: 'file' },
    )
    return headFile.exists
  }

  private updateOpenManualEditMergeTargetShaBestEffort(
    agentId: string,
    nextTargetSha256: string,
  ): void {
    try {
      const entries = this.readManagedPersonaVersionIndex(agentId)
      const head = entries[0]
      if (!head || head.reason !== 'manual_edit') return
      const indexInfo = this.assertContainedAgentSubpath(agentId, ['.soul-history', 'index.json'], {
        expectLeafKind: 'file',
      })
      const nextEntries: StoredManagedPersonaVersionEntry[] = [
        { ...head, mergedTargetSha256: nextTargetSha256 },
        ...entries.slice(1),
      ]
      writeJsonAtomicSync(indexInfo.canonicalPath, nextEntries, { mode: PRIVATE_FILE_MODE })
    } catch {
      // Best-effort: failing to update the fingerprint conservatively forces a fresh snapshot next time.
    }
  }

  private clearManualEditMergeWindowBestEffort(agentId: string): void {
    try {
      const entries = this.readManagedPersonaVersionIndex(agentId)
      const head = entries[0]
      if (!head || !head.mergedTargetSha256) return
      const indexInfo = this.assertContainedAgentSubpath(agentId, ['.soul-history', 'index.json'], {
        expectLeafKind: 'file',
      })
      const { mergedTargetSha256: _cleared, ...restHead } = head
      writeJsonAtomicSync(indexInfo.canonicalPath, [restHead, ...entries.slice(1)], {
        mode: PRIVATE_FILE_MODE,
      })
    } catch {
      // Best-effort
    }
  }

  private stageManagedPersonaVersion(
    agentId: string,
    content: string,
    reason: ManagedPersonaVersionReason,
    mergedTargetSha256?: string,
  ): StagedManagedPersonaVersion {
    // Validate existing index & directory containment BEFORE staging anything (`P1-02`, `P1-11`)
    const existingEntries = this.readManagedPersonaVersionIndex(agentId)
    const historyDir = this.ensureContainedAgentSubdir(agentId, ['.soul-history'])

    const existingIdSet = new Set(existingEntries.map(e => e.versionId))
    const createdAt = Date.now()
    let versionId = `v-${String(createdAt)}-${randomBytes(3).toString('hex')}`
    let versionFilePath = join(historyDir, `${versionId}.md`)
    while (existingIdSet.has(versionId) || existsSync(versionFilePath)) {
      versionId = `v-${String(createdAt)}-${randomBytes(3).toString('hex')}`
      versionFilePath = join(historyDir, `${versionId}.md`)
    }

    const fileInfo = this.assertContainedAgentSubpath(agentId, ['.soul-history', `${versionId}.md`], {
      expectLeafKind: 'file',
    })

    const trimmed = content.trim()
    const collapsed = trimmed.replace(/\s+/g, ' ')
    const preview = collapsed.length > 120 ? `${collapsed.slice(0, 120)}…` : collapsed
    const summary: StoredManagedPersonaVersionEntry = {
      versionId,
      agentId,
      createdAt,
      reason,
      charCount: trimmed.length,
      preview,
      ...(mergedTargetSha256 ? { mergedTargetSha256 } : {}),
    }

    writeUtf8AtomicSync(fileInfo.canonicalPath, content, { mode: PRIVATE_FILE_MODE })

    return {
      agentId,
      versionFilePath: fileInfo.canonicalPath,
      summary,
      existingEntries,
    }
  }

  private abortStagedManagedPersonaVersionBestEffort(
    staged: StagedManagedPersonaVersion | null,
  ): void {
    if (!staged) return
    try {
      const info = this.assertContainedAgentSubpath(
        staged.agentId,
        ['.soul-history', `${staged.summary.versionId}.md`],
        { expectLeafKind: 'file' },
      )
      if (info.exists) {
        this.unlinkFileSync(info.canonicalPath)
      }
    } catch {
      // Best-effort cleanup of ONLY the staged new snapshot file; never shadows primary error
    }
  }

  private commitStagedManagedPersonaVersion(
    staged: StagedManagedPersonaVersion | null,
  ): ManagedPersonaVersionSummary | null {
    if (!staged) return null

    const indexInfo = this.assertContainedAgentSubpath(
      staged.agentId,
      ['.soul-history', 'index.json'],
      { expectLeafKind: 'file' },
    )
    const nextAll = [staged.summary, ...staged.existingEntries]
    const kept = nextAll.slice(0, MAX_MANAGED_PERSONA_VERSIONS)
    const pruned = nextAll.slice(MAX_MANAGED_PERSONA_VERSIONS)

    try {
      writeJsonAtomicSync(indexInfo.canonicalPath, kept, { mode: PRIVATE_FILE_MODE })
    } catch (err) {
      this.abortStagedManagedPersonaVersionBestEffort(staged)
      throw err
    }

    const keptIds = new Set(kept.map(e => e.versionId))
    for (const old of pruned) {
      if (!SAFE_PERSONA_VERSION_ID_RE.test(old.versionId)) continue
      if (keptIds.has(old.versionId)) continue
      try {
        const oldInfo = this.assertContainedAgentSubpath(
          staged.agentId,
          ['.soul-history', `${old.versionId}.md`],
          { expectLeafKind: 'file' },
        )
        if (oldInfo.exists) {
          this.unlinkFileSync(oldInfo.canonicalPath)
        }
      } catch {
        // Best-effort pruning (never follows symlinks/junctions or deletes outside agentsRootDir)
      }
    }

    return staged.summary
  }

  listManagedPersonaVersions(rawAgentId: string): readonly ManagedPersonaVersionSummary[] {
    const profile = this.requireProfile(rawAgentId)
    return this.readManagedPersonaVersionIndex(profile.agentId).map(
      ({ mergedTargetSha256: _internal, ...summary }) => summary,
    )
  }

  getManagedPersonaVersion(rawAgentId: string, rawVersionId: string): ManagedPersonaVersionDetail {
    const profile = this.requireProfile(rawAgentId)
    const versionId = assertSafePersonaVersionId(rawVersionId)
    const entries = this.readManagedPersonaVersionIndex(profile.agentId)
    const version = entries.find(e => e.versionId === versionId)
    if (!version) {
      throw new AgentProfileError(
        `Persona version "${versionId}" not found for agent "${profile.agentId}".`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }

    const fileInfo = this.assertContainedAgentSubpath(
      profile.agentId,
      ['.soul-history', `${versionId}.md`],
      { expectLeafKind: 'file' },
    )
    if (!fileInfo.exists) {
      throw new AgentProfileError(
        `Persona snapshot file for version "${versionId}" is missing on disk.`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }

    const content = readUtf8SyncWithRetry(fileInfo.canonicalPath)
    const { mergedTargetSha256: _internal, ...publicVersion } = version
    return { version: publicVersion, content }
  }

  rollbackManagedPersonaVersion(
    rawAgentId: string,
    rawVersionId: string,
  ): RollbackManagedPersonaVersionResult {
    this.assertWritable()
    const profile = this.requireProfile(rawAgentId)
    // Read target version summary & content BEFORE staging `rollback_before` snapshot (`P1-02`, `P1-11`)
    const { version, content: targetContent } = this.getManagedPersonaVersion(
      profile.agentId,
      rawVersionId,
    )

    const soulInfo = this.assertContainedAgentSubpath(profile.agentId, ['SOUL.md'], {
      expectLeafKind: 'file',
    })
    const hadPrevSoul = soulInfo.exists
    const prevSoulContent = hadPrevSoul ? readUtf8SyncWithRetry(soulInfo.canonicalPath) : null
    const shouldSnapshotPrev =
      prevSoulContent !== null &&
      prevSoulContent.trim().length > 0 &&
      prevSoulContent.replace(/\r\n/g, '\n') !== targetContent.replace(/\r\n/g, '\n')

    // Phase 1 (`P1-11`): Stage undo snapshot WITHOUT touching index.json or pruning prior versions
    const staged = shouldSnapshotPrev
      ? this.stageManagedPersonaVersion(profile.agentId, prevSoulContent, 'rollback_before')
      : null

    // Phase 2: Write SOUL.md and commit profiles.json (if external -> managed)
    this.ensureContainedAgentSubdir(profile.agentId)
    const targetPath = this.assertContainedAgentSubpath(profile.agentId, ['SOUL.md'], {
      expectLeafKind: 'file',
    }).canonicalPath
    let wroteSoul = false
    try {
      this.writeManagedSoulFileSync(targetPath, targetContent)
      wroteSoul = true
      if (profile.personaSource.kind !== 'managed') {
        this.updateProfile(profile.agentId, {
          personaSource: { kind: 'managed', relPath: 'SOUL.md' },
        })
      }
    } catch (err) {
      if (wroteSoul) {
        this.restoreManagedSoulFileBestEffort(targetPath, hadPrevSoul, prevSoulContent)
      }
      this.abortStagedManagedPersonaVersionBestEffort(staged)
      throw err
    }

    // Phase 3: ONLY AFTER both SOUL.md and profiles.json succeed, commit index.json and prune >20 snapshots
    this.commitStagedManagedPersonaVersion(staged)
    if (profile.personaSource.kind !== 'managed') {
      this.clearExternalCacheFilesAndMemory(profile.agentId)
    }

    return {
      version,
      persona: this.readPersonaForEditor(profile.agentId),
    }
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
        this.unlinkFileSync(soulPath)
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
    return this.assertContainedAgentSubpath(profile.agentId, ['SOUL.md'], {
      expectLeafKind: 'file',
    }).canonicalPath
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
    this.ensureContainedAgentSubdir(agentId)
    const cacheMetaInfo = this.assertContainedAgentSubpath(agentId, ['.external-persona.meta.json'], {
      expectLeafKind: 'file',
    })
    const cacheContentInfo = this.assertContainedAgentSubpath(
      agentId,
      ['.external-persona.cache.md'],
      { expectLeafKind: 'file' },
    )

    let prevMeta: ExternalPersonaCacheMeta | null = null
    if (cacheMetaInfo.exists) {
      try {
        prevMeta = JSON.parse(
          readUtf8SyncWithRetry(cacheMetaInfo.canonicalPath),
        ) as ExternalPersonaCacheMeta
      } catch {
        prevMeta = null
      }
    }

    const nowIso = new Date().toISOString()
    if (
      !prevMeta ||
      prevMeta.sha256 !== sha256 ||
      prevMeta.sourceFilePath !== externalPath ||
      !cacheContentInfo.exists
    ) {
      writeUtf8AtomicSync(cacheContentInfo.canonicalPath, content, { mode: PRIVATE_FILE_MODE })
      const nextMeta: ExternalPersonaCacheMeta = {
        sourceFilePath: externalPath,
        sha256,
        mtimeMs,
        size,
        ...(truncated ? { truncated: true } : {}),
        syncedAt: nowIso,
      }
      writeJsonAtomicSync(cacheMetaInfo.canonicalPath, nextMeta, { mode: PRIVATE_FILE_MODE })
      return nowIso
    }
    return prevMeta.syncedAt
  }

  private readMatchingExternalCacheMeta(agentId: string, expectedSourcePath: string): ExternalPersonaCacheMeta | null {
    try {
      const cacheMetaInfo = this.assertContainedAgentSubpath(
        agentId,
        ['.external-persona.meta.json'],
        { expectLeafKind: 'file' },
      )
      if (!cacheMetaInfo.exists) return null
      const meta = JSON.parse(
        readUtf8SyncWithRetry(cacheMetaInfo.canonicalPath),
      ) as Partial<ExternalPersonaCacheMeta>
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
    const matchingMeta = this.readMatchingExternalCacheMeta(profile.agentId, extPath)
    let cacheContentInfo: ContainedAgentSubpathResult | null = null
    if (matchingMeta) {
      try {
        cacheContentInfo = this.assertContainedAgentSubpath(
          profile.agentId,
          ['.external-persona.cache.md'],
          { expectLeafKind: 'file' },
        )
      } catch {
        cacheContentInfo = null
      }
    }
    if (matchingMeta && cacheContentInfo?.exists) {
      try {
        const { content: cached, truncated } = readBoundedUtf8Sync(
          cacheContentInfo.canonicalPath,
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

  private readManagedPersonaInternal(
    profile: AgentProfileRecord,
    options: { readonly unboundedForEditor?: boolean } = {},
  ): PersonaReadResult {
    const soulPath = this.ensureManagedFileExists(profile.agentId)
    let content = ''
    let truncated = false
    let contentSha256: string | undefined
    try {
      const st = statSync(soulPath)
      const cached = this.managedShaCache.get(profile.agentId)
      const cacheHit =
        cached !== undefined &&
        cached.path === soulPath &&
        cached.mtimeMs === st.mtimeMs &&
        cached.size === st.size

      if (options.unboundedForEditor) {
        // R4-P2-02: Always hash the exact full text read for the editor using unified BOM/CRLF normalization.
        const full = readUtf8SyncWithRetry(soulPath)
        content = full
        truncated = Buffer.byteLength(full, 'utf8') > MAX_PERSONA_BYTES
        contentSha256 = sha256Utf8Hex(normalizeManagedPersonaForHash(full))
      } else {
        const read = readBoundedUtf8Sync(soulPath, MAX_PERSONA_BYTES)
        content = read.content
        truncated = read.truncated
        if (cacheHit) {
          contentSha256 = cached.sha256
        } else if (!truncated) {
          contentSha256 = sha256Utf8Hex(normalizeManagedPersonaForHash(content))
        } else {
          // Only read full file on cold/changed >64 KiB managed SOUL.md so steady-state snapshot reads stay bounded (`R3-P2-07`).
          const full = readUtf8SyncWithRetry(soulPath)
          contentSha256 = sha256Utf8Hex(normalizeManagedPersonaForHash(full))
        }
      }
      if (contentSha256) {
        this.managedShaCache.set(profile.agentId, {
          path: soulPath,
          mtimeMs: st.mtimeMs,
          size: st.size,
          sha256: contentSha256,
        })
      }
    } catch (err) {
      // R4-P1-02: Editor reads must NEVER silently degrade an unreadable SOUL.md into empty text without CAS!
      if (options.unboundedForEditor) {
        throw new AgentProfileError(
          `Failed to read managed SOUL.md for editor: ${err instanceof Error ? err.message : String(err)}`,
          'APSIS_AGENT_SERVICE_UNAVAILABLE',
          503,
        )
      }
      content = ''
    }
    const trimmed = content.trim()
    const status: PersonaStatusView = {
      state: trimmed.length > 0 ? 'ready' : 'empty',
      targetFilePath: soulPath,
      charCount: trimmed.length,
      ...(contentSha256 ? { contentSha256 } : {}),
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

  /**
   * UX-7.9 (`P1-03`): Editor-facing read returns the FULL untruncated managed SOUL.md content
   * so autosave never silently truncates documents > 64 KiB, while keeping the 64 KiB warning in
   * `status.warning` and preserving the bounded 64 KiB cap in `readPersonaPrompt*` for LLM prompts.
   */
  readPersonaForEditor(rawAgentId?: string): PersonaReadResult {
    const profile = this.requireProfile(rawAgentId ?? this.getActiveAgentId())
    if (profile.personaSource.kind === 'managed') {
      return this.readManagedPersonaInternal(profile, { unboundedForEditor: true })
    }
    return this.readPersonaForProfile(profile, { preferCache: false })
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
      let cacheContentInfo: ContainedAgentSubpathResult | null = null
      if (matchingMeta) {
        try {
          cacheContentInfo = this.assertContainedAgentSubpath(
            profile.agentId,
            ['.external-persona.cache.md'],
            { expectLeafKind: 'file' },
          )
        } catch {
          cacheContentInfo = null
        }
      }
      if (matchingMeta && cacheContentInfo?.exists) {
        void this.refreshExternalPersonaAsync(profile.agentId)
        try {
          const { content: diskCached, truncated } = readBoundedUtf8Sync(
            cacheContentInfo.canonicalPath,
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

  // --- Multi-Set User Personas (`$DSH_HOME/agents/user-personas.json` & `_user-personas/`) ---

  private assertContainedUserPersonaSubpath(
    rawPersonaId: string,
    segments: readonly string[] = [],
    options: AssertContainedAgentSubpathOptions = {},
  ): ContainedAgentSubpathResult {
    return assertContainedUserPersonaSubpath(this.agentsRootDir, rawPersonaId, segments, options)
  }

  private ensureContainedUserPersonaSubdir(
    rawPersonaId: string,
    segments: readonly string[] = [],
  ): string {
    return ensureContainedUserPersonaSubdir(this.agentsRootDir, rawPersonaId, segments)
  }

  private buildEmptyUserPersonasState(): PersistedUserPersonasFile {
    return {
      schemaVersion: 1,
      activeUserPersonaId: null,
      userPersonas: [],
    }
  }

  private assertUserPersonasWritable(): void {
    this.loadUserPersonasState()
    if (this.userPersonasDegradedReason !== null) {
      throw new AgentProfileError(
        `User personas registry is currently in read-only degraded mode (${this.userPersonasDegradedReason}): ${this.lastUserPersonasStoreError ?? 'manual recovery required'}.`,
        'APSIS_AGENT_READONLY_STORAGE',
        409,
      )
    }
  }

  private persistUserPersonasState(state: PersistedUserPersonasFile): void {
    mkdirSync(this.agentsRootDir, { recursive: true })
    const serializedPersonas = state.userPersonas.map(p => {
      const extras = this.cachedUserPersonaExtras.get(p.personaId)
      return extras ? { ...extras, ...p } : p
    })
    const payload = {
      ...this.cachedUserPersonasTopExtras,
      schemaVersion: 1,
      activeUserPersonaId: state.activeUserPersonaId,
      userPersonas: serializedPersonas,
    }
    writeJsonAtomicSync(this.userPersonasFilePath, payload, { mode: PRIVATE_FILE_MODE })
    this.cachedUserPersonasState = state
    this.userPersonasDegradedReason = null
    this.lastUserPersonasStoreError = null
    try {
      const st = statSync(this.userPersonasFilePath)
      this.cachedUserPersonasMtimeMs = st.mtimeMs
      this.cachedUserPersonasSize = st.size
    } catch {
      this.cachedUserPersonasMtimeMs = null
      this.cachedUserPersonasSize = null
    }
  }

  private quarantineCorruptUserPersonasFile(reason: string): PersistedUserPersonasFile {
    const ts = `${String(Date.now())}-${randomBytes(2).toString('hex')}`
    const corruptName = `user-personas.json.corrupt-${ts}`
    const corruptPath = join(this.agentsRootDir, corruptName)
    let movedMsg = ''
    try {
      renameSyncWithRetry(this.userPersonasFilePath, corruptPath)
      movedMsg = ` Original file preserved at "${corruptName}".`
    } catch (renameErr) {
      movedMsg = ` Failed to rename corrupt file (${renameErr instanceof Error ? renameErr.message : String(renameErr)}); left untouched.`
    }
    this.userPersonasDegradedReason = 'corrupt'
    this.lastUserPersonasStoreError = `Failed to load user-personas.json (${reason}); entered read-only fallback without overwriting.${movedMsg}`
    this.cachedUserPersonasMtimeMs = null
    this.cachedUserPersonasSize = null
    this.cachedUserPersonasState =
      this.cachedUserPersonasState ?? this.buildEmptyUserPersonasState()
    return this.cachedUserPersonasState
  }

  private parseUserPersonasEnvelope(raw: Record<string, unknown>): {
    readonly state: PersistedUserPersonasFile
    readonly topExtras: Record<string, unknown>
    readonly personaExtras: Map<string, Record<string, unknown>>
    readonly futureSchemaVersion: number | null
    readonly corruptEntryReasons: readonly string[]
    readonly activeNormalized: boolean
  } {
    const schemaVersionRaw = raw.schemaVersion
    const futureSchemaVersion =
      typeof schemaVersionRaw === 'number' &&
      Number.isFinite(schemaVersionRaw) &&
      schemaVersionRaw > 1
        ? schemaVersionRaw
        : null

    const topExtras = extractUnknownFields(raw, KNOWN_USER_PERSONAS_TOP_LEVEL_KEYS)
    const personaExtras = new Map<string, Record<string, unknown>>()
    const userPersonas: UserPersonaRecord[] = []
    const seen = new Set<string>()
    const corruptEntryReasons: string[] = []
    const rawList = raw.userPersonas as readonly unknown[]

    for (let idx = 0; idx < rawList.length; idx += 1) {
      const entry = rawList[idx] as Record<string, unknown> | undefined
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        corruptEntryReasons.push(`userPersonas[${String(idx)}]: expected object`)
        continue
      }
      if (typeof entry.personaId !== 'string') {
        corruptEntryReasons.push(`userPersonas[${String(idx)}]: missing string personaId`)
        continue
      }
      let slug: string
      try {
        slug = assertSafeUserPersonaSlug(entry.personaId)
      } catch {
        corruptEntryReasons.push(`userPersonas[${String(idx)}]: invalid personaId`)
        continue
      }
      if (seen.has(slug)) {
        corruptEntryReasons.push(`userPersonas[${String(idx)}]: duplicate personaId "${slug}"`)
        continue
      }
      seen.add(slug)

      const extras = extractUnknownFields(entry, KNOWN_USER_PERSONA_KEYS)
      if (Object.keys(extras).length > 0) {
        personaExtras.set(slug, extras)
      }

      const now = new Date().toISOString()
      userPersonas.push({
        personaId: slug,
        displayName:
          typeof entry.displayName === 'string' && entry.displayName.trim()
            ? entry.displayName.trim().slice(0, MAX_USER_PERSONA_DISPLAY_NAME_LENGTH)
            : slug,
        bio:
          typeof entry.bio === 'string'
            ? entry.bio.trim().slice(0, MAX_USER_PERSONA_BIO_LENGTH)
            : '',
        ...(typeof entry.avatar === 'string' && entry.avatar.trim()
          ? { avatar: entry.avatar.trim().slice(0, 512) }
          : {}),
        createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : now,
        updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : now,
      })
    }

    let activeUserPersonaId: string | null = null
    let activeNormalized = false
    if (raw.activeUserPersonaId === null || raw.activeUserPersonaId === undefined) {
      activeUserPersonaId = null
      if (raw.activeUserPersonaId === undefined) activeNormalized = true
    } else if (typeof raw.activeUserPersonaId === 'string') {
      const candidate = raw.activeUserPersonaId.trim()
      if (candidate && seen.has(candidate)) {
        activeUserPersonaId = candidate
        if (candidate !== raw.activeUserPersonaId) activeNormalized = true
      } else {
        activeUserPersonaId = null
        activeNormalized = true
      }
    } else {
      activeUserPersonaId = null
      activeNormalized = true
    }

    return {
      state: {
        schemaVersion: 1,
        activeUserPersonaId,
        userPersonas,
      },
      topExtras,
      personaExtras,
      futureSchemaVersion,
      corruptEntryReasons,
      activeNormalized,
    }
  }

  private statUserPersonasFileSync(): Stats {
    return statSync(this.userPersonasFilePath)
  }

  private readUserPersonasFileSync(): string {
    return readUtf8SyncWithRetry(this.userPersonasFilePath)
  }

  private loadUserPersonasState(): PersistedUserPersonasFile {
    let fileStat: Stats | null = null
    try {
      fileStat = this.statUserPersonasFileSync()
    } catch (err) {
      const code = (err as { code?: string } | undefined)?.code
      if (code === 'ENOENT') {
        if (this.userPersonasDegradedReason === 'corrupt' && this.cachedUserPersonasState) {
          return this.cachedUserPersonasState
        }
        const quarantineFiles = this.listCorruptUserPersonasQuarantineFiles()
        if (quarantineFiles.length > 0) {
          this.userPersonasDegradedReason = 'corrupt'
          this.lastUserPersonasStoreError = `user-personas.json is missing while quarantined backup(s) exist (${quarantineFiles.join(', ')}); remaining in read-only degraded mode until repaired or restored.`
          this.cachedUserPersonasMtimeMs = null
          this.cachedUserPersonasSize = null
          this.cachedUserPersonasState =
            this.cachedUserPersonasState ?? this.buildEmptyUserPersonasState()
          return this.cachedUserPersonasState
        }
        const empty = this.buildEmptyUserPersonasState()
        this.userPersonasDegradedReason = null
        this.lastUserPersonasStoreError = null
        this.cachedUserPersonasTopExtras = {}
        this.cachedUserPersonaExtras.clear()
        this.cachedUserPersonasMtimeMs = null
        this.cachedUserPersonasSize = null
        this.cachedUserPersonasState = empty
        return empty
      }

      // P1-12: Always enter read-only degraded mode on non-ENOENT stat I/O failure even when a cache exists,
      // so subsequent mutations can NEVER overwrite externally updated disk state with stale cached data.
      this.userPersonasDegradedReason = 'io_error'
      this.lastUserPersonasStoreError = `Transient I/O error inspecting user-personas.json: ${err instanceof Error ? err.message : String(err)}`
      if (this.cachedUserPersonasState) {
        return this.cachedUserPersonasState
      }
      this.cachedUserPersonasState = this.buildEmptyUserPersonasState()
      return this.cachedUserPersonasState
    }

    if (
      this.userPersonasDegradedReason !== 'io_error' &&
      this.cachedUserPersonasState !== null &&
      this.cachedUserPersonasMtimeMs === fileStat.mtimeMs &&
      this.cachedUserPersonasSize === fileStat.size
    ) {
      return this.cachedUserPersonasState
    }

    let rawText: string
    try {
      rawText = this.readUserPersonasFileSync()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // P1-12: Always enter read-only degraded mode on read I/O failure even when a cache exists,
      // preventing stale cache writes from clobbering disk until a clean read succeeds.
      this.userPersonasDegradedReason = 'io_error'
      this.lastUserPersonasStoreError = isTransientFsLockError(err)
        ? `Transient file lock reading user-personas.json (${msg}); using fallback without overwriting.`
        : `Failed to read user-personas.json (${msg}); using read-only fallback without overwriting.`
      if (this.cachedUserPersonasState) {
        return this.cachedUserPersonasState
      }
      this.cachedUserPersonasState = this.buildEmptyUserPersonasState()
      return this.cachedUserPersonasState
    }

    let rawObj: unknown
    try {
      rawObj = JSON.parse(rawText) as unknown
    } catch (err) {
      return this.quarantineCorruptUserPersonasFile(
        `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    if (
      !rawObj ||
      typeof rawObj !== 'object' ||
      Array.isArray(rawObj) ||
      !Array.isArray((rawObj as Record<string, unknown>).userPersonas)
    ) {
      return this.quarantineCorruptUserPersonasFile(
        'expected top-level JSON object with array "userPersonas"',
      )
    }

    const parsed = this.parseUserPersonasEnvelope(rawObj as Record<string, unknown>)
    this.cachedUserPersonasTopExtras = parsed.topExtras
    this.cachedUserPersonaExtras = parsed.personaExtras

    if (parsed.futureSchemaVersion !== null) {
      this.userPersonasDegradedReason = 'future_schema'
      this.lastUserPersonasStoreError = `user-personas.json uses newer schemaVersion ${String(parsed.futureSchemaVersion)} (this runtime supports v1); writes are disabled to preserve unknown fields.`
      this.cachedUserPersonasState = parsed.state
      this.cachedUserPersonasMtimeMs = fileStat.mtimeMs
      this.cachedUserPersonasSize = fileStat.size
      return parsed.state
    }

    if (parsed.corruptEntryReasons.length > 0) {
      this.userPersonasDegradedReason = 'corrupt'
      this.lastUserPersonasStoreError = `user-personas.json contains invalid persona entries (${parsed.corruptEntryReasons.join('; ')}); writes are disabled to preserve recoverable metadata.`
      this.cachedUserPersonasState = parsed.state
      this.cachedUserPersonasMtimeMs = fileStat.mtimeMs
      this.cachedUserPersonasSize = fileStat.size
      return parsed.state
    }

    if (parsed.activeNormalized) {
      this.persistUserPersonasState(parsed.state)
      return parsed.state
    }

    this.userPersonasDegradedReason = null
    this.lastUserPersonasStoreError = null
    this.cachedUserPersonasState = parsed.state
    this.cachedUserPersonasMtimeMs = fileStat.mtimeMs
    this.cachedUserPersonasSize = fileStat.size
    return parsed.state
  }

  listUserPersonas(): readonly UserPersonaRecord[] {
    return this.loadUserPersonasState().userPersonas
  }

  getActiveUserPersonaId(): string | null {
    return this.loadUserPersonasState().activeUserPersonaId
  }

  getUserPersona(rawPersonaId: string): UserPersonaRecord | undefined {
    let personaId: string
    try {
      personaId = assertSafeUserPersonaSlug(rawPersonaId)
    } catch {
      return undefined
    }
    return this.loadUserPersonasState().userPersonas.find(p => p.personaId === personaId)
  }

  getActiveUserPersona(): UserPersonaRecord | undefined {
    const state = this.loadUserPersonasState()
    if (!state.activeUserPersonaId) return undefined
    return state.userPersonas.find(p => p.personaId === state.activeUserPersonaId)
  }

  requireUserPersona(rawPersonaId: string): UserPersonaRecord {
    const slug = assertSafeUserPersonaSlug(rawPersonaId)
    const found = this.getUserPersona(slug)
    if (!found) {
      throw new AgentProfileError(
        `User persona "${slug}" not found.`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }
    return found
  }

  setActiveUserPersona(rawPersonaId: string | null): string | null {
    this.assertUserPersonasWritable()
    const state = this.loadUserPersonasState()
    if (rawPersonaId === null) {
      if (state.activeUserPersonaId !== null) {
        this.persistUserPersonasState({
          ...state,
          activeUserPersonaId: null,
        })
      }
      return null
    }
    const personaId = assertSafeUserPersonaSlug(rawPersonaId)
    if (!state.userPersonas.some(p => p.personaId === personaId)) {
      throw new AgentProfileError(
        `User persona "${personaId}" does not exist.`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }
    if (state.activeUserPersonaId !== personaId) {
      this.persistUserPersonasState({
        ...state,
        activeUserPersonaId: personaId,
      })
    }
    return personaId
  }

  createUserPersona(input: CreateUserPersonaInput): UserPersonaRecord {
    this.assertUserPersonasWritable()
    const state = this.loadUserPersonasState()
    const displayName = normalizeUserPersonaDisplayNameInput(input.displayName)
    const bio = normalizeUserPersonaBioInput(input.bio)

    const existingIds = new Set(state.userPersonas.map(p => p.personaId))
    const personaId =
      input.personaId === undefined || input.personaId === ''
        ? generateSafeUserPersonaSlug(displayName, existingIds)
        : assertSafeUserPersonaSlug(input.personaId)

    if (existingIds.has(personaId)) {
      throw new AgentProfileError(
        `User persona "${personaId}" already exists (personaId is immutable; use updateUserPersona to edit metadata).`,
        'APSIS_AGENT_CONFLICT',
        409,
      )
    }

    const avatar =
      typeof input.avatar === 'string' && input.avatar.trim()
        ? input.avatar.trim().slice(0, 512)
        : undefined
    const now = new Date().toISOString()

    const created: UserPersonaRecord = {
      personaId,
      displayName,
      bio,
      ...(avatar ? { avatar } : {}),
      createdAt: now,
      updatedAt: now,
    }

    // Validate containment of `_user-personas/<personaId>` BEFORE any cleanup/commit
    this.assertContainedUserPersonaSubpath(personaId, [], { expectLeafKind: 'dir' })
    this.cleanupLocalUserAvatarFilesBestEffort(
      personaId,
      this.parseLocalUserAvatarFilename(personaId, created.avatar),
    )

    this.cachedUserPersonaExtras.delete(personaId)
    this.persistUserPersonasState({
      ...state,
      userPersonas: [...state.userPersonas, created],
    })
    return created
  }

  updateUserPersona(rawPersonaId: string, patch: UpdateUserPersonaInput): UserPersonaRecord {
    const personaId = assertSafeUserPersonaSlug(rawPersonaId)
    if ('personaId' in (patch as Record<string, unknown>)) {
      const attempted = (patch as { personaId?: unknown }).personaId
      if (attempted !== undefined && attempted !== personaId) {
        throw new AgentProfileError(
          `personaId "${personaId}" is immutable and cannot be renamed to "${String(attempted)}".`,
          'APSIS_AGENT_CONFLICT',
          409,
        )
      }
    }

    this.assertUserPersonasWritable()
    const state = this.loadUserPersonasState()
    const index = state.userPersonas.findIndex(p => p.personaId === personaId)
    if (index === -1) {
      throw new AgentProfileError(
        `User persona "${personaId}" not found.`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }
    const current = state.userPersonas[index]!

    const nextDisplayName =
      patch.displayName !== undefined
        ? normalizeUserPersonaDisplayNameInput(patch.displayName)
        : current.displayName

    const nextBio =
      patch.bio !== undefined ? normalizeUserPersonaBioInput(patch.bio) : current.bio

    const nextAvatar =
      patch.avatar === null
        ? undefined
        : patch.avatar !== undefined
          ? patch.avatar.trim().slice(0, 512) || undefined
          : current.avatar

    const updated: UserPersonaRecord = {
      personaId,
      displayName: nextDisplayName,
      bio: nextBio,
      ...(nextAvatar ? { avatar: nextAvatar } : {}),
      createdAt: current.createdAt,
      updatedAt: new Date().toISOString(),
    }

    const nextPersonas = [...state.userPersonas]
    nextPersonas[index] = updated
    this.persistUserPersonasState({
      ...state,
      userPersonas: nextPersonas,
    })

    if (patch.avatar !== undefined && current.avatar !== updated.avatar) {
      this.cleanupLocalUserAvatarFilesBestEffort(
        personaId,
        this.parseLocalUserAvatarFilename(personaId, updated.avatar),
      )
    } else if (this.pendingStaleUserAvatars.size > 0) {
      this.retryPendingStaleUserAvatarCleanup(false)
    }

    return updated
  }

  deleteUserPersona(rawPersonaId: string): {
    readonly deletedPersonaId: string
    readonly activeUserPersonaId: string | null
  } {
    const personaId = assertSafeUserPersonaSlug(rawPersonaId)
    this.assertUserPersonasWritable()
    const state = this.loadUserPersonasState()
    if (!state.userPersonas.some(p => p.personaId === personaId)) {
      throw new AgentProfileError(
        `User persona "${personaId}" not found.`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }

    const nextPersonas = state.userPersonas.filter(p => p.personaId !== personaId)
    const nextActive = state.activeUserPersonaId === personaId ? null : state.activeUserPersonaId
    this.persistUserPersonasState({
      ...state,
      activeUserPersonaId: nextActive,
      userPersonas: nextPersonas,
    })
    this.cleanupLocalUserAvatarFilesBestEffort(personaId, null)
    this.cachedUserPersonaExtras.delete(personaId)
    return { deletedPersonaId: personaId, activeUserPersonaId: nextActive }
  }

  private parseLocalUserAvatarFilename(
    personaId: string,
    avatarUrl: string | undefined,
  ): string | null {
    if (!avatarUrl) return null
    const prefix = `${AGENT_PROFILE_USER_AVATARS_PATH}/${personaId}/`
    if (!avatarUrl.startsWith(prefix)) return null
    const candidate = avatarUrl.slice(prefix.length)
    return SAFE_AVATAR_FILENAME_RE.test(candidate) ? candidate : null
  }

  /**
   * Returns true iff `rawPersonaId` exists in `user-personas.json` AND its active `avatar` field
   * points to `/api/apsis/agents/user-avatars/<personaId>/<filename>`.
   * Fails closed (returns `false`) whenever the user-personas store is in read-only degraded/quarantined mode (`P1-13`).
   */
  isActiveUserPersonaAvatar(rawPersonaId: string, rawFilename: string): boolean {
    if (
      typeof rawPersonaId !== 'string' ||
      !SAFE_AGENT_SLUG_RE.test(rawPersonaId) ||
      isWindowsReservedDeviceName(rawPersonaId) ||
      typeof rawFilename !== 'string' ||
      !SAFE_AVATAR_FILENAME_RE.test(rawFilename)
    ) {
      return false
    }
    const state = this.loadUserPersonasState()
    if (this.userPersonasDegradedReason !== null) {
      return false
    }
    const persona = state.userPersonas.find(p => p.personaId === rawPersonaId)
    if (!persona) return false
    const expectedUrl = `${AGENT_PROFILE_USER_AVATARS_PATH}/${persona.personaId}/${rawFilename}`
    return persona.avatar === expectedUrl
  }

  private tryUnlinkStaleUserAvatarFile(
    personaId: string,
    filename: string,
    options: { readonly fromTimer?: boolean } = {},
  ): boolean {
    const key = `${personaId}/${filename}`
    if (this.isActiveUserPersonaAvatar(personaId, filename)) {
      this.pendingStaleUserAvatars.delete(key)
      return true
    }
    // P1-13: Never delete avatar files on disk while user-personas.json is in read-only degraded/quarantined mode!
    if (this.userPersonasDegradedReason !== null) {
      return false
    }

    let fileInfo: ContainedAgentSubpathResult
    try {
      fileInfo = this.assertContainedUserPersonaSubpath(personaId, [filename], {
        expectLeafKind: 'file',
      })
    } catch {
      this.pendingStaleUserAvatars.delete(key)
      return false
    }

    if (!fileInfo.exists) {
      this.pendingStaleUserAvatars.delete(key)
      return true
    }

    try {
      this.unlinkFileSync(fileInfo.canonicalPath)
      this.pendingStaleUserAvatars.delete(key)
      return true
    } catch {
      const existing = this.pendingStaleUserAvatars.get(key)
      if (existing) {
        existing.timerAttempts = options.fromTimer ? existing.timerAttempts + 1 : 0
      } else {
        if (this.pendingStaleUserAvatars.size >= MAX_PENDING_STALE_AVATARS) {
          const oldestKey = this.pendingStaleUserAvatars.keys().next().value
          if (oldestKey !== undefined) this.pendingStaleUserAvatars.delete(oldestKey)
        }
        this.pendingStaleUserAvatars.set(key, {
          personaId,
          filename,
          timerAttempts: options.fromTimer ? 1 : 0,
        })
      }
      this.schedulePendingStaleUserAvatarRetry()
      return false
    }
  }

  private schedulePendingStaleUserAvatarRetry(): void {
    if (this.staleUserAvatarCleanupTimer !== null) return
    let hasTimerEligible = false
    for (const entry of this.pendingStaleUserAvatars.values()) {
      if (entry.timerAttempts < MAX_STALE_AVATAR_TIMER_ATTEMPTS) {
        hasTimerEligible = true
        break
      }
    }
    if (!hasTimerEligible) return
    this.staleUserAvatarCleanupTimer = setTimeout(() => {
      this.staleUserAvatarCleanupTimer = null
      this.retryPendingStaleUserAvatarCleanup(true)
    }, STALE_AVATAR_RETRY_DELAY_MS)
    this.staleUserAvatarCleanupTimer.unref?.()
  }

  retryPendingStaleUserAvatarCleanup(fromTimer = false): void {
    if (this.pendingStaleUserAvatars.size === 0) return
    const snapshot = [...this.pendingStaleUserAvatars.values()]
    for (const entry of snapshot) {
      if (fromTimer && entry.timerAttempts >= MAX_STALE_AVATAR_TIMER_ATTEMPTS) continue
      this.tryUnlinkStaleUserAvatarFile(entry.personaId, entry.filename, { fromTimer })
    }
  }

  private cleanupLocalUserAvatarFilesBestEffort(
    personaId: string,
    keepFilename: string | null,
  ): void {
    this.retryPendingStaleUserAvatarCleanup(false)
    try {
      const dirInfo = this.assertContainedUserPersonaSubpath(personaId, [], {
        expectLeafKind: 'dir',
      })
      if (!dirInfo.exists) return
      for (const entry of readdirSync(dirInfo.canonicalPath)) {
        if (!SAFE_AVATAR_FILENAME_RE.test(entry)) continue
        if (keepFilename && entry === keepFilename) continue
        this.tryUnlinkStaleUserAvatarFile(personaId, entry)
      }
    } catch {
      // Best-effort cleanup (never follows symlinks/junctions or deletes outside agentsRootDir)
    }
  }

  uploadUserAvatar(input: UploadUserPersonaAvatarInput): UploadUserPersonaAvatarResult {
    const personaId = assertSafeUserPersonaSlug(input.personaId)
    this.assertUserPersonasWritable()
    this.requireUserPersona(personaId)

    const mimeType = assertAllowedAvatarMimeType(input.mimeType)
    const bytes = decodeStrictBase64Avatar(input.dataBase64)
    if (!matchesAvatarMagicBytes(bytes, mimeType)) {
      throw new AgentProfileError(
        `Avatar payload magic bytes do not match declared mimeType "${mimeType}".`,
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }

    const personaDir = this.ensureContainedUserPersonaSubdir(personaId)

    const ext = AVATAR_MIME_TO_EXT[mimeType]
    const ts = Date.now()
    let filename = `avatar-${String(ts)}-${randomBytes(2).toString('hex')}.${ext}`
    let targetPath = join(personaDir, filename)
    while (existsSync(targetPath)) {
      filename = `avatar-${String(ts)}-${randomBytes(2).toString('hex')}.${ext}`
      targetPath = join(personaDir, filename)
    }
    const targetInfo = this.assertContainedUserPersonaSubpath(personaId, [filename], {
      expectLeafKind: 'file',
    })

    writeBufferAtomicSync(targetInfo.canonicalPath, bytes, PRIVATE_FILE_MODE)
    const avatarUrl = `${AGENT_PROFILE_USER_AVATARS_PATH}/${personaId}/${filename}`

    try {
      const persona = this.updateUserPersona(personaId, { avatar: avatarUrl })
      return { avatar: avatarUrl, persona }
    } catch (err) {
      this.tryUnlinkStaleUserAvatarFile(personaId, filename)
      throw err
    }
  }

  readLocalUserAvatar(rawPersonaId: string, rawFilename: string): ReadLocalAvatarResult | null {
    if (
      typeof rawPersonaId !== 'string' ||
      !SAFE_AGENT_SLUG_RE.test(rawPersonaId) ||
      isWindowsReservedDeviceName(rawPersonaId)
    ) {
      throw new AgentProfileError(
        `Invalid personaId "${String(rawPersonaId)}" in user avatar path.`,
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }
    if (typeof rawFilename !== 'string' || !SAFE_AVATAR_FILENAME_RE.test(rawFilename)) {
      throw new AgentProfileError(
        `Invalid avatar filename "${String(rawFilename)}".`,
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }

    const fileInfo = this.assertContainedUserPersonaSubpath(rawPersonaId, [rawFilename], {
      expectLeafKind: 'file',
    })

    if (!this.isActiveUserPersonaAvatar(rawPersonaId, rawFilename)) {
      // P1-13: Preserve recoverable avatar assets on disk whenever user-personas.json is degraded/quarantined
      if (fileInfo.exists && this.userPersonasDegradedReason === null) {
        this.tryUnlinkStaleUserAvatarFile(rawPersonaId, rawFilename)
      }
      return null
    }

    if (!fileInfo.exists || !fileInfo.stat) return null
    if (fileInfo.stat.size <= 0 || fileInfo.stat.size > MAX_AVATAR_DECODED_BYTES) {
      return null
    }

    const ext = rawFilename.slice(rawFilename.lastIndexOf('.') + 1)
    const mimeType = AVATAR_EXT_TO_MIME[ext]
    if (!mimeType) return null

    const bytes = readFileSync(fileInfo.canonicalPath)
    return { bytes, mimeType, filename: rawFilename }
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
