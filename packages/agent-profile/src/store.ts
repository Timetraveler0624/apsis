import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { writeJsonAtomicSync, writeUtf8AtomicSync } from '@apsis-ai/core-infra'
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
const WINDOWS_DRIVE_RELATIVE_RE = /^[a-zA-Z]:(?![\\/])/
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/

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
  | 'APSIS_AGENT_FORBIDDEN_PATH'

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
  return trimmed
}

function isSubpathOrSame(parentDir: string, candidatePath: string): boolean {
  const normParent = resolve(parentDir)
  const normCandidate = resolve(candidatePath)
  const isWin = process.platform === 'win32'
  const p = isWin ? normParent.toLowerCase() : normParent
  const c = isWin ? normCandidate.toLowerCase() : normCandidate
  if (p === c) return true
  const rel = relative(p, c)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

function resolveRealOrLexical(targetPath: string): string {
  const lex = resolve(targetPath)
  if (!existsSync(lex)) return lex
  try {
    return realpathSync(lex)
  } catch {
    return lex
  }
}

function assertNotForbiddenExternalTarget(
  absPath: string,
  dshHomeDir: string,
  userHomeDir: string,
): void {
  const upstreamDsh = join(userHomeDir, '.dsh')
  const memoryRoot = join(dshHomeDir, 'memory')
  const realTarget = resolveRealOrLexical(absPath)
  const realUpstreamDsh = resolveRealOrLexical(upstreamDsh)
  const realMemoryRoot = resolveRealOrLexical(memoryRoot)

  if (
    isSubpathOrSame(upstreamDsh, absPath) ||
    isSubpathOrSame(realUpstreamDsh, realTarget)
  ) {
    throw new AgentProfileError(
      `Path "${absPath}" points inside personal upstream ~/.dsh, which is strictly off-limits.`,
      'APSIS_AGENT_FORBIDDEN_PATH',
      403,
    )
  }

  if (
    isSubpathOrSame(memoryRoot, absPath) ||
    isSubpathOrSame(realMemoryRoot, realTarget)
  ) {
    throw new AgentProfileError(
      `Path "${absPath}" points inside $DSH_HOME/memory (already managed by @apsis-ai/memory); link a standalone persona .md file instead.`,
      'APSIS_AGENT_FORBIDDEN_PATH',
      400,
    )
  }
}

export function validateExternalPersonaFilePath(
  rawPath: string,
  dshHomeDir: string,
  userHomeDir = homedir(),
): string {
  const trimmed = rawPath.trim()
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    WINDOWS_DRIVE_RELATIVE_RE.test(trimmed) ||
    !isAbsolute(trimmed)
  ) {
    throw new AgentProfileError(
      `External persona path "${rawPath}" must be a complete absolute path (drive-relative or relative paths are not allowed).`,
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  const lower = trimmed.toLowerCase()
  if (!lower.endsWith('.md') && !lower.endsWith('.markdown')) {
    throw new AgentProfileError(
      `External persona path "${rawPath}" must end with .md or .markdown.`,
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  const abs = resolve(trimmed)
  assertNotForbiddenExternalTarget(abs, dshHomeDir, userHomeDir)
  return abs
}

export function validateDefaultWorkspacePath(
  rawPath: string,
  userHomeDir = homedir(),
): string {
  const trimmed = rawPath.trim()
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    WINDOWS_DRIVE_RELATIVE_RE.test(trimmed) ||
    !isAbsolute(trimmed)
  ) {
    throw new AgentProfileError(
      `Default workspace "${rawPath}" must be an absolute directory path.`,
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  const abs = resolve(trimmed)
  const upstreamDsh = join(userHomeDir, '.dsh')
  if (
    isSubpathOrSame(upstreamDsh, abs) ||
    isSubpathOrSame(resolveRealOrLexical(upstreamDsh), resolveRealOrLexical(abs))
  ) {
    throw new AgentProfileError(
      `Default workspace "${rawPath}" cannot point inside upstream ~/.dsh.`,
      'APSIS_AGENT_FORBIDDEN_PATH',
      403,
    )
  }
  return abs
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

interface ExternalPersonaCacheMeta {
  readonly sourceFilePath: string
  readonly sha256: string
  readonly mtimeMs: number
  readonly syncedAt: string
}

export interface AgentProfileStoreOptions {
  readonly dshHomeDir: string
  readonly userHomeDir?: string
  readonly defaultAgentId?: string
}

export class AgentProfileStore {
  readonly dshHomeDir: string
  readonly agentsRootDir: string
  readonly profilesFilePath: string
  readonly customBundlesRootDir: string
  readonly customBundleBackupsDir: string
  private readonly userHomeDir: string
  private readonly defaultAgentId: string

  constructor(options: AgentProfileStoreOptions) {
    this.dshHomeDir = resolve(options.dshHomeDir)
    this.userHomeDir = resolve(options.userHomeDir ?? homedir())
    this.defaultAgentId = assertSafeAgentSlug(options.defaultAgentId ?? 'default')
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
    return this.defaultAgentId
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

  ensureBootstrapped(): PersistedAgentProfilesFile {
    mkdirSync(this.agentsRootDir, { recursive: true })
    const loaded = this.readPersistedFileRaw()
    if (loaded) {
      let mutated = false
      const profiles = [...loaded.profiles]
      if (!profiles.some(p => p.agentId === this.defaultAgentId)) {
        profiles.unshift(this.buildSeededDefaultProfile())
        mutated = true
      }
      const activeExists = profiles.some(p => p.agentId === loaded.activeAgentId)
      const activeAgentId = activeExists ? loaded.activeAgentId : this.defaultAgentId
      if (!activeExists) mutated = true

      this.ensureManagedFileExists(this.defaultAgentId)
      if (mutated) {
        const repaired: PersistedAgentProfilesFile = {
          schemaVersion: 1,
          activeAgentId,
          profiles,
        }
        writeJsonAtomicSync(this.profilesFilePath, repaired)
        return repaired
      }
      return loaded
    }

    const seededProfile = this.buildSeededDefaultProfile()
    this.ensureManagedFileExists(seededProfile.agentId)
    const initial: PersistedAgentProfilesFile = {
      schemaVersion: 1,
      activeAgentId: seededProfile.agentId,
      profiles: [seededProfile],
    }
    writeJsonAtomicSync(this.profilesFilePath, initial)
    return initial
  }

  private buildSeededDefaultProfile(): AgentProfileRecord {
    const now = new Date().toISOString()
    return {
      agentId: this.defaultAgentId,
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
      writeUtf8AtomicSync(soulPath, initialContent)
    }
    return soulPath
  }

  private readPersistedFileRaw(): PersistedAgentProfilesFile | null {
    if (!existsSync(this.profilesFilePath)) return null
    try {
      const raw = JSON.parse(readFileSync(this.profilesFilePath, 'utf8')) as Record<string, unknown>
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.profiles)) return null
      const profiles: AgentProfileRecord[] = []
      const seen = new Set<string>()
      for (let idx = 0; idx < raw.profiles.length; idx += 1) {
        const entry = raw.profiles[idx] as Record<string, unknown> | undefined
        if (!entry || typeof entry !== 'object' || typeof entry.agentId !== 'string') continue
        let slug: string
        try {
          slug = assertSafeAgentSlug(entry.agentId)
        } catch {
          continue
        }
        if (seen.has(slug)) continue
        seen.add(slug)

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
            defaultWorkspace = validateDefaultWorkspacePath(entry.defaultWorkspace, this.userHomeDir)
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

      const activeAgentId =
        typeof raw.activeAgentId === 'string' && seen.has(raw.activeAgentId.trim())
          ? raw.activeAgentId.trim()
          : this.defaultAgentId
      return {
        schemaVersion: 1,
        activeAgentId,
        profiles,
      }
    } catch {
      return null
    }
  }

  getActiveAgentId(): string {
    return this.ensureBootstrapped().activeAgentId
  }

  setActiveAgentId(rawAgentId: string): string {
    const agentId = assertSafeAgentSlug(rawAgentId)
    const state = this.ensureBootstrapped()
    if (!state.profiles.some(p => p.agentId === agentId)) {
      throw new AgentProfileError(
        `Agent profile "${agentId}" does not exist.`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }
    if (state.activeAgentId !== agentId) {
      writeJsonAtomicSync(this.profilesFilePath, {
        ...state,
        activeAgentId: agentId,
      })
    }
    return agentId
  }

  listProfiles(): readonly AgentProfileRecord[] {
    return this.ensureBootstrapped().profiles
  }

  listProfileSummaries(): readonly AgentProfileSummary[] {
    const profiles = this.listProfiles()
    return profiles.map(profile => ({
      ...profile,
      personaStatus: this.readPersonaPrompt(profile.agentId).status,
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

    let personaSource: PersonaSourceConfig = { kind: 'managed', relPath: 'SOUL.md' }
    if (input.personaSource?.kind === 'external') {
      personaSource = {
        kind: 'external',
        filePath: validateExternalPersonaFilePath(
          input.personaSource.filePath,
          this.dshHomeDir,
          this.userHomeDir,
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
        ? validateDefaultWorkspacePath(input.defaultWorkspace, this.userHomeDir)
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

    this.ensureManagedFileExists(agentId, input.initialPersonaContent ?? '')
    if (personaSource.kind === 'external') {
      this.syncExternalPersonaCacheSafe(agentId, personaSource.filePath)
    }

    writeJsonAtomicSync(this.profilesFilePath, {
      ...state,
      profiles: [...state.profiles, created],
    })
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

    let nextPersonaSource = current.personaSource
    if (patch.personaSource !== undefined) {
      if (patch.personaSource.kind === 'external') {
        const validExt = validateExternalPersonaFilePath(
          patch.personaSource.filePath,
          this.dshHomeDir,
          this.userHomeDir,
        )
        nextPersonaSource = { kind: 'external', filePath: validExt }
        this.syncExternalPersonaCacheSafe(agentId, validExt)
      } else {
        this.ensureManagedFileExists(agentId)
        nextPersonaSource = { kind: 'managed', relPath: 'SOUL.md' }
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
            ? validateDefaultWorkspacePath(patch.defaultWorkspace, this.userHomeDir)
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
    writeJsonAtomicSync(this.profilesFilePath, {
      ...state,
      profiles: nextProfiles,
    })
    return updated
  }

  deleteProfile(rawAgentId: string): { readonly deletedAgentId: string; readonly activeAgentId: string } {
    const agentId = assertSafeAgentSlug(rawAgentId)
    if (agentId === this.defaultAgentId) {
      throw new AgentProfileError(
        `Default agent profile "${this.defaultAgentId}" cannot be deleted.`,
        'APSIS_AGENT_CONFLICT',
        409,
      )
    }
    const state = this.ensureBootstrapped()
    if (!state.profiles.some(p => p.agentId === agentId)) {
      throw new AgentProfileError(
        `Agent profile "${agentId}" not found.`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }

    const nextProfiles = state.profiles.filter(p => p.agentId !== agentId)
    const nextActive = state.activeAgentId === agentId ? this.defaultAgentId : state.activeAgentId
    writeJsonAtomicSync(this.profilesFilePath, {
      ...state,
      activeAgentId: nextActive,
      profiles: nextProfiles,
    })
    return { deletedAgentId: agentId, activeAgentId: nextActive }
  }

  writeManagedPersona(rawAgentId: string, content: string): PersonaReadResult {
    const profile = this.requireProfile(rawAgentId)
    const normalized = content.replace(/\r\n/g, '\n')
    const soulPath = this.ensureManagedFileExists(profile.agentId, normalized)
    writeUtf8AtomicSync(soulPath, normalized)
    if (profile.personaSource.kind !== 'managed') {
      this.updateProfile(profile.agentId, {
        personaSource: { kind: 'managed', relPath: 'SOUL.md' },
      })
    }
    return this.readPersonaPrompt(profile.agentId)
  }

  linkExternalPersona(rawAgentId: string, externalFilePath: string): PersonaReadResult {
    const profile = this.requireProfile(rawAgentId)
    const validPath = validateExternalPersonaFilePath(
      externalFilePath,
      this.dshHomeDir,
      this.userHomeDir,
    )
    this.updateProfile(profile.agentId, {
      personaSource: { kind: 'external', filePath: validPath },
    })
    return this.readPersonaPrompt(profile.agentId)
  }

  unlinkExternalPersona(rawAgentId: string, copyCachedToManaged = true): PersonaReadResult {
    const profile = this.requireProfile(rawAgentId)
    if (copyCachedToManaged && profile.personaSource.kind === 'external') {
      const currentRead = this.readPersonaPrompt(profile.agentId)
      if (currentRead.content.trim().length > 0) {
        const soulPath = this.ensureManagedFileExists(profile.agentId)
        writeUtf8AtomicSync(soulPath, currentRead.content)
      }
    }
    this.updateProfile(profile.agentId, {
      personaSource: { kind: 'managed', relPath: 'SOUL.md' },
    })
    return this.readPersonaPrompt(profile.agentId)
  }

  resolvePersonaTargetFilePath(rawAgentId: string): string {
    const profile = this.getProfile(rawAgentId) ?? this.requireProfile(this.defaultAgentId)
    if (profile.personaSource.kind === 'external') {
      return profile.personaSource.filePath
    }
    return this.managedSoulPathFor(profile.agentId)
  }

  private syncExternalPersonaCacheSafe(
    agentId: string,
    externalPath: string,
  ): {
    readonly ok: true
    readonly content: string
    readonly syncedAt: string
  } | {
    readonly ok: false
    readonly errorMessage: string
  } {
    try {
      assertNotForbiddenExternalTarget(externalPath, this.dshHomeDir, this.userHomeDir)
      const stat = statSync(externalPath)
      if (!stat.isFile()) {
        return { ok: false, errorMessage: `External persona path "${externalPath}" is not a regular file.` }
      }
      const content = readFileSync(externalPath, 'utf8').replace(/^\uFEFF/, '')
      const sha256 = createHash('sha256').update(content).digest('hex')
      const cacheMetaPath = this.externalCacheMetaPathFor(agentId)
      const cacheContentPath = this.externalCacheContentPathFor(agentId)
      mkdirSync(this.agentDirFor(agentId), { recursive: true })

      let prevMeta: ExternalPersonaCacheMeta | null = null
      if (existsSync(cacheMetaPath)) {
        try {
          prevMeta = JSON.parse(readFileSync(cacheMetaPath, 'utf8')) as ExternalPersonaCacheMeta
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
        writeUtf8AtomicSync(cacheContentPath, content)
        const nextMeta: ExternalPersonaCacheMeta = {
          sourceFilePath: externalPath,
          sha256,
          mtimeMs: stat.mtimeMs,
          syncedAt: nowIso,
        }
        writeJsonAtomicSync(cacheMetaPath, nextMeta)
        return { ok: true, content, syncedAt: nowIso }
      }

      return { ok: true, content, syncedAt: prevMeta.syncedAt }
    } catch (err) {
      return {
        ok: false,
        errorMessage: err instanceof Error ? err.message : String(err),
      }
    }
  }

  /**
   * Non-blocking persona reader:
   * - `managed`: reads `$DSH_HOME/agents/<agentId>/SOUL.md`
   * - `external`: reads linked `.md` and refreshes `.external-persona.cache.md`; if temporarily
   *   unreachable, falls back smoothly to cached snapshot without ever throwing or blocking sessions!
   */
  readPersonaPrompt(rawAgentId?: string): PersonaReadResult {
    const profile =
      (rawAgentId ? this.getProfile(rawAgentId) : undefined) ??
      this.getProfile(this.defaultAgentId) ??
      this.buildSeededDefaultProfile()

    if (profile.personaSource.kind === 'managed') {
      const soulPath = this.ensureManagedFileExists(profile.agentId)
      let content = ''
      try {
        content = readFileSync(soulPath, 'utf8').replace(/^\uFEFF/, '')
      } catch {
        content = ''
      }
      const trimmed = content.trim()
      const status: PersonaStatusView = {
        state: trimmed.length > 0 ? 'ready' : 'empty',
        targetFilePath: soulPath,
        charCount: trimmed.length,
      }
      return {
        agentId: profile.agentId,
        content,
        source: profile.personaSource,
        status,
      }
    }

    const extPath = profile.personaSource.filePath
    const synced = this.syncExternalPersonaCacheSafe(profile.agentId, extPath)
    if (synced.ok) {
      const trimmed = synced.content.trim()
      return {
        agentId: profile.agentId,
        content: synced.content,
        source: profile.personaSource,
        status: {
          state: trimmed.length > 0 ? 'ready' : 'empty',
          targetFilePath: extPath,
          charCount: trimmed.length,
          lastSyncedAt: synced.syncedAt,
        },
      }
    }

    // Offline / unreachable fallback -> `.external-persona.cache.md`
    const cacheContentPath = this.externalCacheContentPathFor(profile.agentId)
    const cacheMetaPath = this.externalCacheMetaPathFor(profile.agentId)
    if (existsSync(cacheContentPath)) {
      try {
        const cached = readFileSync(cacheContentPath, 'utf8')
        let lastSyncedAt: string | undefined
        if (existsSync(cacheMetaPath)) {
          try {
            const meta = JSON.parse(readFileSync(cacheMetaPath, 'utf8')) as ExternalPersonaCacheMeta
            lastSyncedAt = meta.syncedAt
          } catch {
            // Ignore malformed cache meta
          }
        }
        return {
          agentId: profile.agentId,
          content: cached,
          source: profile.personaSource,
          status: {
            state: 'cached_fallback',
            targetFilePath: extPath,
            charCount: cached.trim().length,
            warning: `External persona file "${extPath}" is temporarily unreachable (${synced.errorMessage}); using last cached snapshot.`,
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
        warning: `External persona file "${extPath}" is unreachable (${synced.errorMessage}) and no cached snapshot exists yet.`,
      },
    }
  }

  // --- Custom Bundle Snapshot Backup & Rollback (`Step 3A` AI-guided customization safety net) ---

  private customBundleBackupIndexFile(): string {
    return join(this.customBundleBackupsDir, 'index.json')
  }

  listCustomBundleBackups(): readonly CustomBundleBackupSummary[] {
    const idxFile = this.customBundleBackupIndexFile()
    if (!existsSync(idxFile)) return []
    try {
      const raw = JSON.parse(readFileSync(idxFile, 'utf8')) as unknown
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
