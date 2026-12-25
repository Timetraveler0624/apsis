import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse as parsePath, resolve } from 'node:path'
import {
  canonicalizePathWithNativeRealpath,
  isSubpathOrSameCanonical,
  validateApsisExternalPath,
  writeJsonAtomicSync,
} from '@apsis-ai/core-infra'
import type { CasFileStore } from './cas-fs.js'
import { toPosixRelPath, type AgentMemoryPaths } from './layout.js'
import { generateDeterministicItemId } from './parser/atomic-items.js'
import { parseDerivedPage, serializeDerivedPage } from './parser/derived-page.js'
import { sanitizeSecrets } from './sanitizer.js'
import type { GrowthProposalSummary, PersonaVersionBackupSummary } from './types.js'

/**
 * Controlled Persona Growth Suggestions (`agent_to_user`).
 * - Strictly forbids silent background mutation of core persona files (`AGENTS.md` / `SOUL.md` / `self.md`);
 * - Surfaces rare `agent_to_user` suggestions raised during Dreaming for direct user acceptance or dismissal,
 *   always saving a versioned rollback point under `.snapshots/persona-versions/` before applying;
 * - Keeps read-only parser compatibility for any legacy `user_to_agent` records already on disk.
 */

export interface GrowthProposalRecord extends GrowthProposalSummary {
  readonly userApproved: boolean
  readonly agentApproved: boolean
  readonly updatedAt: string
}

interface PersistedPersonaVersionIndexEntry {
  readonly versionId: string
  readonly proposalId: string
  readonly targetFilePath: string
  readonly targetRelPath: string
  readonly existedBefore: boolean
  readonly createdAt: string
  readonly backupFileName: string
  readonly pinnedBlockId?: string
}

const SAFE_RELATION_CARD_REL_RE = /^cognition\/relations\/[a-z0-9][a-z0-9_-]{0,47}\.md$/
const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:/

function makeClientError(
  message: string,
  statusCode: 400 | 403 | 404 | 409,
  code:
    | 'APSIS_MEMORY_BAD_REQUEST'
    | 'APSIS_MEMORY_PERMISSION_DENIED'
    | 'APSIS_MEMORY_NOT_FOUND'
    | 'APSIS_MEMORY_CONFLICT',
): Error {
  return Object.assign(new Error(message), { statusCode, code })
}

export interface NormalizedGrowthProposalFields {
  readonly title: string
  readonly summary: string
  readonly proposedContent?: string
  readonly targetRelPath?: string
  readonly resolvedTargetFilePath?: string
}

/**
 * Single canonical field normalizer shared by creation, serialization, parsing, and SHA content signing (`R2-P1-04`).
 * Guarantees `parse(serialize(rec))` produces identical normalized fields and stable approval signatures across round-trips!
 */
export function normalizeGrowthProposalFields(input: {
  readonly title?: string
  readonly summary: string
  readonly proposedContent?: string
  readonly targetRelPath?: string
  readonly resolvedTargetFilePath?: string
}): NormalizedGrowthProposalFields {
  const title = (input.title ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
    .trimEnd()
  let cleanSummary = input.summary
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('# '))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  while (true) {
    const next = cleanSummary
      .replace(/^(?:<!--\s*proposal\b[^>]*-->\s*|<!--\s*proposal\b\s*|#+\s*)/iu, '')
      .trim()
    if (next === cleanSummary) break
    cleanSummary = next
  }
  const summary = cleanSummary.slice(0, 400).trimEnd()
  const rawProposed = (input.proposedContent ?? '').replace(/\r\n/g, '\n').trim()
  const rawTarget = (input.targetRelPath ?? '').trim().replace(/\\/g, '/')
  const rawResolvedFile = (input.resolvedTargetFilePath ?? '').trim()
  return {
    title,
    summary,
    ...(rawProposed ? { proposedContent: rawProposed } : {}),
    ...(rawTarget ? { targetRelPath: rawTarget } : {}),
    ...(rawResolvedFile ? { resolvedTargetFilePath: rawResolvedFile } : {}),
  }
}

function canonicalTargetFileKey(filePath: string): string {
  const canon = canonicalizePathWithNativeRealpath(filePath).canonicalPath
  return process.platform === 'win32' ? canon.toLowerCase() : canon
}

/**
 * Compute full 64-hex canonical SHA-256 hash over normalized proposal fields (used for in-flight TOCTOU guards).
 */
export function computeGrowthProposalSnapshotHash(input: {
  readonly title?: string
  readonly proposedContent?: string
  readonly summary: string
  readonly targetRelPath?: string
  readonly resolvedTargetFilePath?: string
}): string {
  const norm = normalizeGrowthProposalFields(input)
  const fileSuffix = norm.resolvedTargetFilePath
    ? `\n---file---\n${canonicalTargetFileKey(norm.resolvedTargetFilePath)}`
    : ''
  return createHash('sha256')
    .update(
      `${norm.targetRelPath ?? ''}\n---\n${norm.title}\n---\n${norm.summary}\n---\n${norm.proposedContent ?? ''}${fileSuffix}`,
    )
    .digest('hex')
}

/**
 * Compute 12-hex unkeyed SHA-256 content integrity guard over canonicalized proposal fields (`CR-P2-06`, `R2-P1-04`, `A-P2-09`).
 * Protects against accidental plain-text drift, unreviewed wording edits, or retargeting the underlying persona file.
 */
export function computeGrowthProposalContentSig(input: {
  readonly title?: string
  readonly proposedContent?: string
  readonly summary: string
  readonly targetRelPath?: string
  readonly resolvedTargetFilePath?: string
}): string {
  return computeGrowthProposalSnapshotHash(input).slice(0, 12)
}

function buildOuterBacktickFence(content: string): string {
  let maxRun = 2
  const runs = content.match(/`+/g)
  if (runs) {
    for (const r of runs) {
      if (r.length > maxRun) maxRun = r.length
    }
  }
  return '`'.repeat(maxRun + 1)
}

const PROPOSAL_HEADING_RE = /^##\s+\[(pending|accepted|rejected)\]\s+`([^`]+)`\s+·\s+(.+)$/iu
const PROPOSAL_META_COMMENT_RE = /^<!--\s*proposal\s+([^<>]+?)\s*-->$/u
const SUBSECTION_PROPOSED_RE = /^###\s+Proposed Content\s*$/iu
const SUBSECTION_FEEDBACK_RE = /^###\s+Agent Feedback\s*$/iu
const FENCE_OPEN_RE = /^(`{3,}|~{3,})/

function decodeMetaToken(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function encodeMetaToken(raw: string): string {
  return encodeURIComponent(raw)
}

export function parseGrowthProposalRecords(markdown: string): GrowthProposalRecord[] {
  const lines = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n')
  const records: GrowthProposalRecord[] = []

  let i = 0
  while (i < lines.length) {
    const head = PROPOSAL_HEADING_RE.exec((lines[i] ?? '').trim())
    if (!head) {
      i += 1
      continue
    }

    const status = (head[1]?.toLowerCase() ?? 'pending') as GrowthProposalRecord['status']
    const id = head[2] ?? ''
    const rawHeadingTitle = (head[3] ?? '').trim()
    i += 1

    let direction: GrowthProposalRecord['direction'] = 'agent_to_user'
    let createdAt = new Date(0).toISOString()
    let updatedAt: string | undefined
    let evidenceSrc: string[] = []
    let userApproved: boolean | undefined
    let agentApproved: boolean | undefined
    let userSig: string | undefined
    let agentSig: string | undefined
    let targetRelPath: string | undefined
    let resolvedTargetFilePath: string | undefined
    let backupVersionId: string | undefined

    const summaryLines: string[] = []
    const proposedLines: string[] = []
    const feedbackLines: string[] = []
    let section: 'summary' | 'proposed' | 'feedback' = 'summary'
    let activeFence: { readonly char: string; readonly len: number } | null = null

    while (i < lines.length) {
      const rawLine = lines[i] ?? ''
      const trimmed = rawLine.trim()
      if (!activeFence && PROPOSAL_HEADING_RE.test(trimmed)) {
        break
      }

      if (!activeFence) {
        const metaMatch = PROPOSAL_META_COMMENT_RE.exec(trimmed)
        if (metaMatch?.[1]) {
          for (const tok of metaMatch[1].trim().split(/\s+/)) {
            const idx = tok.indexOf(':')
            if (idx <= 0) continue
            const k = tok.slice(0, idx)
            const v = tok.slice(idx + 1)
            if (!v) continue
            switch (k) {
              case 'direction':
                if (v === 'agent_to_user' || v === 'user_to_agent') direction = v
                break
              case 'created_at':
                createdAt = v
                break
              case 'updated_at':
                updatedAt = v
                break
              case 'src':
                evidenceSrc = v.split(',').filter(Boolean)
                break
              case 'user_approved':
                userApproved = v === 'true'
                break
              case 'agent_approved':
                agentApproved = v === 'true'
                break
              case 'user_sig':
                userSig = v
                break
              case 'agent_sig':
                agentSig = v
                break
              case 'target':
                targetRelPath = decodeMetaToken(v)
                break
              case 'target_file':
                resolvedTargetFilePath = decodeMetaToken(v)
                break
              case 'backup':
                backupVersionId = decodeMetaToken(v)
                break
            }
          }
          i += 1
          continue
        }

        if (SUBSECTION_PROPOSED_RE.test(trimmed)) {
          section = 'proposed'
          i += 1
          continue
        }
        if (SUBSECTION_FEEDBACK_RE.test(trimmed)) {
          section = 'feedback'
          i += 1
          continue
        }
      }

      if (section === 'proposed') {
        if (!activeFence) {
          const openMatch = FENCE_OPEN_RE.exec(trimmed)
          if (openMatch?.[1]) {
            activeFence = { char: openMatch[1][0]!, len: openMatch[1].length }
            i += 1
            continue
          }
        } else {
          const closeRe = new RegExp(`^\\${activeFence.char}{${String(activeFence.len)},}\\s*$`)
          if (closeRe.test(trimmed)) {
            activeFence = null
            i += 1
            continue
          }
        }
      }

      if (section === 'summary') {
        if (trimmed && !trimmed.startsWith('# ')) {
          summaryLines.push(trimmed)
        }
      } else if (section === 'proposed') {
        proposedLines.push(rawLine)
      } else {
        if (trimmed) feedbackLines.push(trimmed)
      }

      i += 1
    }

    const norm = normalizeGrowthProposalFields({
      title: rawHeadingTitle,
      summary: summaryLines.join('\n'),
      proposedContent: proposedLines.join('\n'),
      ...(targetRelPath ? { targetRelPath } : {}),
      ...(resolvedTargetFilePath ? { resolvedTargetFilePath } : {}),
    })
    if (!id || !norm.title) continue

    const agentFeedback = feedbackLines.join('\n').trim()
    const currentSig = computeGrowthProposalContentSig(norm)

    // Bind approvals to content SHA signature (`CR-P2-06` & `R2-P1-04`): if someone edits `Proposed Content` or `target`
    // in plain text after signing, stale signatures mismatch `currentSig` and automatically invalidate!
    const rawUserBool =
      userApproved ?? (status === 'accepted' ? true : direction === 'user_to_agent')
    const rawAgentBool =
      agentApproved ?? (status === 'accepted' ? true : direction === 'agent_to_user')

    let resolvedUserApproved: boolean
    let resolvedAgentApproved: boolean
    if (status === 'accepted') {
      resolvedUserApproved = true
      resolvedAgentApproved = true
    } else {
      const userSigValid =
        userSig !== undefined ? userSig === currentSig : direction === 'user_to_agent' && !rawAgentBool
      const agentSigValid =
        agentSig !== undefined ? agentSig === currentSig : direction === 'agent_to_user' && !rawUserBool
      resolvedUserApproved = Boolean(rawUserBool && userSigValid)
      resolvedAgentApproved = Boolean(rawAgentBool && agentSigValid)
    }

    records.push({
      id,
      direction,
      status,
      createdAt,
      updatedAt: updatedAt ?? createdAt,
      title: norm.title,
      summary: norm.summary,
      evidenceSrc,
      userApproved: resolvedUserApproved,
      agentApproved: resolvedAgentApproved,
      ...(norm.proposedContent ? { proposedContent: norm.proposedContent } : {}),
      ...(agentFeedback ? { agentFeedback } : {}),
      ...(norm.targetRelPath ? { targetRelPath: norm.targetRelPath } : {}),
      ...(norm.resolvedTargetFilePath ? { resolvedTargetFilePath: norm.resolvedTargetFilePath } : {}),
      ...(backupVersionId ? { backupVersionId } : {}),
    })
  }

  return records
}

export function serializeGrowthProposalRecords(records: readonly GrowthProposalRecord[]): string {
  const lines: string[] = ['# Growth Proposals']
  if (records.length === 0) {
    return `${lines[0]}\n`
  }

  for (const rec of records) {
    const norm = normalizeGrowthProposalFields({
      title: rec.title,
      summary: rec.summary,
      ...(rec.proposedContent ? { proposedContent: rec.proposedContent } : {}),
      ...(rec.targetRelPath ? { targetRelPath: rec.targetRelPath } : {}),
      ...(rec.resolvedTargetFilePath ? { resolvedTargetFilePath: rec.resolvedTargetFilePath } : {}),
    })
    lines.push('')
    lines.push(`## [${rec.status}] \`${rec.id}\` · ${norm.title}`)

    const contentSig = computeGrowthProposalContentSig(norm)
    const metaParts: string[] = [
      `direction:${rec.direction}`,
      `created_at:${rec.createdAt}`,
      `updated_at:${rec.updatedAt}`,
      `user_approved:${String(rec.userApproved)}`,
      `agent_approved:${String(rec.agentApproved)}`,
    ]
    if (rec.userApproved) {
      metaParts.push(`user_sig:${contentSig}`)
    }
    if (rec.agentApproved) {
      metaParts.push(`agent_sig:${contentSig}`)
    }
    if (norm.targetRelPath) {
      metaParts.push(`target:${encodeMetaToken(norm.targetRelPath)}`)
    }
    if (norm.resolvedTargetFilePath) {
      metaParts.push(`target_file:${encodeMetaToken(norm.resolvedTargetFilePath)}`)
    }
    if (rec.backupVersionId) {
      metaParts.push(`backup:${encodeMetaToken(rec.backupVersionId)}`)
    }
    if (rec.evidenceSrc.length > 0) {
      metaParts.push(`src:${rec.evidenceSrc.join(',')}`)
    }
    lines.push(`<!-- proposal ${metaParts.join(' ')} -->`)

    if (norm.summary) {
      lines.push(norm.summary)
    }

    if (norm.proposedContent) {
      const fence = buildOuterBacktickFence(norm.proposedContent)
      lines.push('')
      lines.push('### Proposed Content')
      lines.push(`${fence}markdown`)
      lines.push(norm.proposedContent)
      lines.push(fence)
    }

    if (rec.agentFeedback?.trim()) {
      lines.push('')
      lines.push('### Agent Feedback')
      lines.push(rec.agentFeedback.trim())
    }
  }

  return `${lines.join('\n')}\n`
}

function loadPersonaVersionIndex(paths: AgentMemoryPaths): PersistedPersonaVersionIndexEntry[] {
  const indexFile = join(paths.personaVersionsDir, 'index.json')
  if (!existsSync(indexFile)) return []
  try {
    const parsed = JSON.parse(readFileSync(indexFile, 'utf8')) as unknown
    if (Array.isArray(parsed)) {
      return parsed as PersistedPersonaVersionIndexEntry[]
    }
  } catch {
    // Ignore malformed index
  }
  return []
}

function savePersonaVersionIndex(
  paths: AgentMemoryPaths,
  entries: readonly PersistedPersonaVersionIndexEntry[],
): void {
  mkdirSync(paths.personaVersionsDir, { recursive: true })
  writeJsonAtomicSync(join(paths.personaVersionsDir, 'index.json'), entries)
}

function isManagedDerivedRelPath(rel: string): boolean {
  return (
    rel === 'CORE.md' ||
    rel === 'cognition/self.md' ||
    rel === 'cognition/worldview.md' ||
    SAFE_RELATION_CARD_REL_RE.test(rel)
  )
}

export interface ResolvePersonaFileGuardOptions {
  readonly memoryRootDir?: string
  readonly userHomeDir?: string
  readonly allowUncPaths?: boolean
}

function inferMemoryRootDirFromAgentPaths(paths: AgentMemoryPaths): string {
  const agentDirAbs = resolve(paths.agentDir)
  const parent = dirname(agentDirAbs)
  if (basename(parent).toLowerCase() === 'agents') {
    return dirname(parent)
  }
  return parent
}

export function resolveSafeTargetPersonaFile(
  paths: AgentMemoryPaths,
  targetSpec?: string,
  explicitAllowedPersonaFile?: string,
  guardOptions?: ResolvePersonaFileGuardOptions,
): { absPath: string; relLabel: string; isAgentDerivedPage: boolean } {
  const agentRootNormalized = parsePath(resolve(paths.agentDir)).root.toLowerCase()
  const memoryRootDir = guardOptions?.memoryRootDir
    ? resolve(guardOptions.memoryRootDir)
    : inferMemoryRootDirFromAgentPaths(paths)
  const userHomeDir = guardOptions?.userHomeDir ? resolve(guardOptions.userHomeDir) : homedir()

  if (explicitAllowedPersonaFile) {
    // Hardened cross-platform guard (`A-P1-01` & `p09`):
    // Permanently blocks Windows device paths (`\\?\`, `\\.\`), 8.3 short names, trailing dot/space,
    // default-denies UNC, and strictly forbids targets inside `~/.dsh` or ANY `$DSH_HOME/memory` partition!
    const guardRes = validateApsisExternalPath({
      rawPath: explicitAllowedPersonaFile,
      requireMarkdownExtension: true,
      allowUncPaths: guardOptions?.allowUncPaths ?? false,
      forbiddenRoots: [
        {
          rootDir: join(userHomeDir, '.dsh'),
          label: '~/.dsh',
          statusCode: 400,
        },
        {
          rootDir: memoryRootDir,
          label: '$DSH_HOME/memory',
          statusCode: 400,
        },
      ],
    })
    if (!guardRes.ok) {
      throw makeClientError(
        `[apsis-memory] Refusing unsafe explicit persona target "${explicitAllowedPersonaFile}": ${guardRes.message}`,
        400,
        'APSIS_MEMORY_BAD_REQUEST',
      )
    }

    return {
      absPath: guardRes.resolvedPath,
      relLabel: guardRes.resolvedPath,
      isAgentDerivedPage: false,
    }
  }

  const rel = (targetSpec?.trim() || 'cognition/self.md').replace(/\\/g, '/')
  // Hard boundary (`CR-P2-07`): block Windows drive-relative paths (`D:foo.md`), UNC, traversal, and non-allowlisted files!
  if (
    !rel ||
    rel.startsWith('/') ||
    rel.startsWith('..') ||
    rel.includes('/../') ||
    WINDOWS_DRIVE_PREFIX_RE.test(rel) ||
    rel.includes(':') ||
    isAbsolute(rel)
  ) {
    throw makeClientError(
      `[apsis-memory] Refusing unsafe growth target "${rel}". Pass explicitPersonaFilePath for host-configured external AGENTS.md.`,
      400,
      'APSIS_MEMORY_BAD_REQUEST',
    )
  }

  const abs = resolve(paths.agentDir, rel)
  if (parsePath(abs).root.toLowerCase() !== agentRootNormalized) {
    throw makeClientError(
      `[apsis-memory] Target "${rel}" crosses filesystem root boundary.`,
      400,
      'APSIS_MEMORY_BAD_REQUEST',
    )
  }
  if (!isSubpathOrSameCanonical(paths.agentDir, abs)) {
    throw makeClientError(
      `[apsis-memory] Target "${rel}" resolves outside the agent memory directory.`,
      400,
      'APSIS_MEMORY_BAD_REQUEST',
    )
  }

  const normalizedRel = toPosixRelPath(paths.agentDir, abs)
  if (
    normalizedRel.startsWith('..') ||
    WINDOWS_DRIVE_PREFIX_RE.test(normalizedRel) ||
    !isManagedDerivedRelPath(normalizedRel)
  ) {
    throw makeClientError(
      `[apsis-memory] Growth target "${rel}" is outside the managed derived-page allowlist (CORE.md, cognition/self.md, cognition/worldview.md, cognition/relations/*.md).`,
      400,
      'APSIS_MEMORY_BAD_REQUEST',
    )
  }

  return {
    absPath: abs,
    relLabel: normalizedRel,
    isAgentDerivedPage: true,
  }
}

/**
 * Unidirectional visibility filter shared by UI snapshots, HTTP `list_growth_proposals`,
 * and `/memory proposals` (`D2-11` / `M09`): hides legacy unreviewable pending `user_to_agent`
 * proposals while keeping historical accepted/rejected records readable.
 */
export function filterVisibleGrowthProposals(
  records: readonly GrowthProposalRecord[],
): GrowthProposalRecord[] {
  return records.filter(p => !(p.direction === 'user_to_agent' && p.status === 'pending'))
}

export interface ReviewGrowthProposalOptions {
  readonly paths: AgentMemoryPaths
  readonly cas: CasFileStore
  readonly proposalId: string
  readonly actor: 'user' | 'agent'
  readonly decision: 'accept' | 'reject'
  readonly feedback?: string
  /** Optional target selection when accepting a proposal whose `targetRelPath` was left unassigned (`R2-P2-10`). */
  readonly targetRelPath?: string
  /** Optional explicit external persona file (e.g. `<profile>/AGENTS.md` or `SOUL.md`) to update once mutually confirmed. */
  readonly explicitPersonaFilePath?: string
  readonly guardOptions?: ResolvePersonaFileGuardOptions
  readonly nowIso?: string
}

export interface ReviewGrowthProposalResult {
  readonly proposal: GrowthProposalRecord
  readonly applied: boolean
  readonly backupVersion?: PersonaVersionBackupSummary
}

/**
 * Record user or agent confirmation/rejection on a growth proposal.
 * ONLY when BOTH `userApproved === true` AND `agentApproved === true` does it:
 * 1. Snapshot a rollback backup into `.snapshots/persona-versions/`;
 * 2. Atomically apply the confirmed evolution (syncing `.snapshots/baseline/` if on a derived page);
 * 3. Transition status to `'accepted'`.
 */
export function reviewAndApplyGrowthProposal(
  options: ReviewGrowthProposalOptions,
): ReviewGrowthProposalResult {
  const curRead = options.cas.read(options.paths.growthProposalsFile)
  const records = parseGrowthProposalRecords(curRead.content)
  const idx = records.findIndex(r => r.id === options.proposalId)
  if (idx === -1) {
    throw makeClientError(
      `[apsis-memory] Growth proposal "${options.proposalId}" not found.`,
      404,
      'APSIS_MEMORY_NOT_FOUND',
    )
  }

  const prev = records[idx]!
  if (prev.direction === 'user_to_agent') {
    throw makeClientError(
      `[apsis-memory] Legacy user_to_agent growth proposal "${options.proposalId}" is read-only and can no longer be reviewed or applied.`,
      400,
      'APSIS_MEMORY_BAD_REQUEST',
    )
  }
  if (prev.status !== 'pending') {
    throw makeClientError(
      `[apsis-memory] Growth proposal "${options.proposalId}" is already ${prev.status}.`,
      409,
      'APSIS_MEMORY_CONFLICT',
    )
  }

  const nowIso = options.nowIso ?? new Date().toISOString()

  if (options.decision === 'reject') {
    const rejected: GrowthProposalRecord = {
      ...prev,
      status: 'rejected',
      userApproved: options.actor === 'user' ? false : prev.userApproved,
      agentApproved: options.actor === 'agent' ? false : prev.agentApproved,
      ...(options.feedback?.trim()
        ? { agentFeedback: sanitizeSecrets(options.feedback.trim()).sanitizedText }
        : {}),
      updatedAt: nowIso,
    }
    const nextRecords = [...records]
    nextRecords[idx] = rejected
    options.cas.write(
      options.paths.growthProposalsFile,
      serializeGrowthProposalRecords(nextRecords),
      curRead.exists ? curRead.sha256 : null,
    )
    return { proposal: rejected, applied: false }
  }

  const callerTargetRel = options.targetRelPath?.trim().replace(/\\/g, '/') || undefined
  const existingTargetRel = prev.targetRelPath?.trim().replace(/\\/g, '/') || undefined

  // Validate any caller-supplied target up front before recording state (`R2-P2-10`, `R3-P2-02`, `A-P2-09`)!
  let validatedCallerTargetLabel: string | undefined
  let validatedCallerAbsPath: string | undefined
  if (callerTargetRel || options.explicitPersonaFilePath) {
    const validated = resolveSafeTargetPersonaFile(
      options.paths,
      callerTargetRel ?? existingTargetRel,
      options.explicitPersonaFilePath,
      options.guardOptions,
    )
    validatedCallerTargetLabel = validated.relLabel
    if (!validated.isAgentDerivedPage) {
      validatedCallerAbsPath = validated.absPath
    }
  }

  // `R3-P2-02` & `A-P2-09`: If `prev.targetRelPath` was ALREADY assigned and caller changes the target
  // OR if the underlying external persona file locked at proposal creation (`prev.resolvedTargetFilePath`)
  // was relinked to a different physical file, clear the counterparty's prior approval and keep
  // `status: 'pending'` until the counterparty confirms the new target!
  const physicalTargetRetargeted =
    prev.resolvedTargetFilePath !== undefined &&
    validatedCallerAbsPath !== undefined &&
    canonicalTargetFileKey(prev.resolvedTargetFilePath) !==
      canonicalTargetFileKey(validatedCallerAbsPath)

  const isRetargeted =
    physicalTargetRetargeted ||
    (existingTargetRel !== undefined &&
      ((callerTargetRel !== undefined && callerTargetRel !== existingTargetRel) ||
        (options.explicitPersonaFilePath !== undefined &&
          isManagedDerivedRelPath(existingTargetRel) &&
          validatedCallerTargetLabel !== existingTargetRel)))

  const nextUserApproved =
    options.actor === 'user' ? true : isRetargeted ? false : prev.userApproved
  const nextAgentApproved =
    options.actor === 'agent' ? true : isRetargeted ? false : prev.agentApproved
  const mutuallyConfirmed = nextUserApproved && nextAgentApproved

  if (!mutuallyConfirmed) {
    const chosenTarget =
      (isRetargeted && !physicalTargetRetargeted ? validatedCallerTargetLabel : undefined) ??
      callerTargetRel ??
      existingTargetRel
    const nextResolvedFile = validatedCallerAbsPath ?? prev.resolvedTargetFilePath
    const stillPending: GrowthProposalRecord = {
      ...prev,
      status: 'pending',
      userApproved: nextUserApproved,
      agentApproved: nextAgentApproved,
      ...(chosenTarget ? { targetRelPath: chosenTarget } : {}),
      ...(nextResolvedFile ? { resolvedTargetFilePath: nextResolvedFile } : {}),
      ...(options.feedback?.trim()
        ? { agentFeedback: sanitizeSecrets(options.feedback.trim()).sanitizedText }
        : {}),
      updatedAt: nowIso,
    }
    const nextRecords = [...records]
    nextRecords[idx] = stillPending
    options.cas.write(
      options.paths.growthProposalsFile,
      serializeGrowthProposalRecords(nextRecords),
      curRead.exists ? curRead.sha256 : null,
    )
    return { proposal: stillPending, applied: false }
  }

  // --- Mutual Confirmation Reached (`userApproved && agentApproved`): Backup first, then Apply! ---
  const selectedTargetRel = callerTargetRel ?? existingTargetRel
  if (!selectedTargetRel && !options.explicitPersonaFilePath) {
    throw makeClientError(
      `[apsis-memory] Growth proposal "${prev.id}" has no target file assigned yet; please select a targetRelPath (e.g. cognition/self.md or cognition/relations/<slug>.md) when accepting.`,
      400,
      'APSIS_MEMORY_BAD_REQUEST',
    )
  }

  const targetInfo = resolveSafeTargetPersonaFile(
    options.paths,
    selectedTargetRel,
    options.explicitPersonaFilePath,
    options.guardOptions,
  )
  const targetBefore = targetInfo.isAgentDerivedPage
    ? options.cas.read(targetInfo.absPath)
    : options.cas.readVerbatim(targetInfo.absPath)
  const contentToApply = (prev.proposedContent?.trim() || prev.summary.trim()).trim()

  mkdirSync(options.paths.personaVersionsDir, { recursive: true })
  const compactTs = nowIso.replace(/[-:.]/g, '').slice(0, 15)
  const versionId = `pv_${compactTs}_${prev.id.replace(/^gp_/, '')}`
  const backupFileName = `${versionId}.bak.md`
  const backupFilePath = join(options.paths.personaVersionsDir, backupFileName)
  const pinId = `m_${prev.id.replace(/^gp_/, 'gp')}`

  if (targetInfo.isAgentDerivedPage) {
    options.cas.write(backupFilePath, targetBefore.content, null)
  } else {
    options.cas.writeVerbatim(backupFilePath, targetBefore.content, null)
  }
  const prevIndex = loadPersonaVersionIndex(options.paths)
  savePersonaVersionIndex(options.paths, [
    ...prevIndex,
    {
      versionId,
      proposalId: prev.id,
      targetFilePath: targetInfo.absPath,
      targetRelPath: targetInfo.relLabel,
      existedBefore: targetBefore.exists,
      createdAt: nowIso,
      backupFileName,
      ...(targetInfo.isAgentDerivedPage ? { pinnedBlockId: pinId } : {}),
    },
  ])

  if (targetInfo.isAgentDerivedPage) {
    // Wrap mutually confirmed growth block inside `<!-- pinned id:m_gp_... -->` so future Dreaming preserves it 100% verbatim!
    const parsedDoc = parseDerivedPage(targetBefore.content)
    const nextBlocks = [...parsedDoc.blocks]
    if (nextBlocks.length === 0) {
      nextBlocks.push({
        kind: 'heading',
        raw: targetInfo.relLabel === 'CORE.md' ? '# Core Memory Snapshot' : '# Self Cognition',
      })
    }
    nextBlocks.push({
      kind: 'pinned',
      content: contentToApply,
      itemId: pinId,
      itemIds: [pinId],
    })
    const rendered = serializeDerivedPage({
      blocks: nextBlocks,
      trailingNewline: true,
    })
    options.cas.write(
      targetInfo.absPath,
      rendered,
      targetBefore.exists ? targetBefore.sha256 : null,
    )
    // Step 2B Convention #1: synchronously update `.snapshots/baseline/<rel>`!
    const baselinePath = join(options.paths.baselineDir, targetInfo.relLabel)
    options.cas.write(baselinePath, rendered)
  } else {
    // Wrap external persona file additions in paired `apsis-growth:start` / `apsis-growth:end` markers (`R2-P2-05` & `R3-P3-02`)
    // preserving existing CRLF/LF line endings and surrounding user whitespace verbatim!
    const rawExisting = targetBefore.content
    const eol = rawExisting.includes('\r\n') ? '\r\n' : '\n'
    const markedBlock = [
      `<!-- apsis-growth:start id:${prev.id} confirmed_at:${nowIso} -->`,
      contentToApply.replace(/\r?\n/g, eol),
      `<!-- apsis-growth:end id:${prev.id} -->`,
    ].join(eol)
    let appended: string
    if (rawExisting.length === 0) {
      appended = `${markedBlock}${eol}`
    } else if (rawExisting.endsWith(`${eol}${eol}`)) {
      appended = `${rawExisting}${markedBlock}${eol}`
    } else if (rawExisting.endsWith(eol)) {
      appended = `${rawExisting}${eol}${markedBlock}${eol}`
    } else {
      appended = `${rawExisting}${eol}${eol}${markedBlock}${eol}`
    }
    options.cas.writeVerbatim(
      targetInfo.absPath,
      appended,
      targetBefore.exists ? targetBefore.sha256 : null,
    )
  }

  const accepted: GrowthProposalRecord = {
    ...prev,
    status: 'accepted',
    userApproved: true,
    agentApproved: true,
    targetRelPath: targetInfo.relLabel,
    ...(!targetInfo.isAgentDerivedPage ? { resolvedTargetFilePath: targetInfo.absPath } : {}),
    backupVersionId: versionId,
    ...(options.feedback?.trim()
      ? { agentFeedback: sanitizeSecrets(options.feedback.trim()).sanitizedText }
      : {}),
    updatedAt: nowIso,
  }
  const nextRecords = [...records]
  nextRecords[idx] = accepted
  options.cas.write(
    options.paths.growthProposalsFile,
    serializeGrowthProposalRecords(nextRecords),
    curRead.exists ? curRead.sha256 : null,
  )

  return {
    proposal: accepted,
    applied: true,
    backupVersion: {
      versionId,
      proposalId: prev.id,
      targetRelPath: targetInfo.relLabel,
      createdAt: nowIso,
      backupFilePath,
    },
  }
}

export function listPersonaVersionBackups(paths: AgentMemoryPaths): PersonaVersionBackupSummary[] {
  return loadPersonaVersionIndex(paths).map(entry => ({
    versionId: entry.versionId,
    proposalId: entry.proposalId,
    targetRelPath: entry.targetRelPath,
    createdAt: entry.createdAt,
    backupFilePath: join(paths.personaVersionsDir, entry.backupFileName),
  }))
}

function stripExternalGrowthMarkerBlock(
  fileContent: string,
  proposalId: string,
): { readonly found: boolean; readonly remainingContent: string } {
  const escapedId = proposalId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Splice ONLY the targeted `apsis-growth` marker block and its immediate separator,
  // preserving the rest of the user's file (including CRLF/LF and blank lines) 100% verbatim (`R3-P3-02`)!
  const pairedRe = new RegExp(
    `(?:\\r?\\n\\r?\\n|\\r?\\n)?<!--\\s*apsis-growth:start\\s+id:${escapedId}\\b[^>]*-->\\r?\\n[\\s\\S]*?\\r?\\n<!--\\s*apsis-growth:end\\s+id:${escapedId}\\s*-->(?:\\r?\\n)?`,
    'u',
  )
  const pairedMatch = pairedRe.exec(fileContent)
  if (pairedMatch) {
    const before = fileContent.slice(0, pairedMatch.index)
    const after = fileContent.slice(pairedMatch.index + pairedMatch[0].length)
    const eol = fileContent.includes('\r\n') ? '\r\n' : '\n'
    let joined: string
    if (before.length > 0 && after.length === 0) {
      joined = before.endsWith(eol) ? before : `${before}${eol}`
    } else if (
      before.length > 0 &&
      after.length > 0 &&
      !before.endsWith(eol) &&
      !after.startsWith(eol)
    ) {
      joined = `${before}${eol}${after}`
    } else {
      joined = `${before}${after}`
    }
    return {
      found: true,
      remainingContent: joined,
    }
  }

  // Backward-compatible legacy single-marker block (only up to next `<!-- apsis-growth:` or EOF)
  const legacyRe = new RegExp(
    `(?:\\r?\\n\\r?\\n|\\r?\\n)?<!--\\s*apsis-growth:${escapedId}\\b[^>]*-->\\r?\\n[\\s\\S]*?(?=\\r?\\n\\r?\\n<!--\\s*apsis-growth:|$)`,
    'u',
  )
  const legacyMatch = legacyRe.exec(fileContent)
  if (legacyMatch) {
    const before = fileContent.slice(0, legacyMatch.index)
    const after = fileContent.slice(legacyMatch.index + legacyMatch[0].length)
    return {
      found: true,
      remainingContent: `${before}${after}`,
    }
  }

  return { found: false, remainingContent: fileContent }
}

export function rollbackPersonaToVersion(options: {
  readonly paths: AgentMemoryPaths
  readonly cas: CasFileStore
  readonly versionId: string
}): PersonaVersionBackupSummary {
  const index = loadPersonaVersionIndex(options.paths)
  const entry = index.find(e => e.versionId === options.versionId)
  if (!entry) {
    throw makeClientError(
      `[apsis-memory] Persona backup version "${options.versionId}" not found.`,
      404,
      'APSIS_MEMORY_NOT_FOUND',
    )
  }

  const backupFilePath = join(options.paths.personaVersionsDir, entry.backupFileName)
  const backupRead = options.cas.read(backupFilePath)
  if (!backupRead.exists) {
    throw makeClientError(
      `[apsis-memory] Backup snapshot file missing for "${options.versionId}".`,
      404,
      'APSIS_MEMORY_NOT_FOUND',
    )
  }

  const sameRoot =
    parsePath(resolve(entry.targetFilePath)).root.toLowerCase() ===
    parsePath(resolve(options.paths.agentDir)).root.toLowerCase()
  const relInsideAgent = sameRoot
    ? toPosixRelPath(options.paths.agentDir, entry.targetFilePath)
    : '..'
  const isDerived =
    sameRoot && !relInsideAgent.startsWith('..') && isManagedDerivedRelPath(relInsideAgent)
  const baselinePath = isDerived ? join(options.paths.baselineDir, relInsideAgent) : null

  const curTarget = isDerived
    ? options.cas.read(entry.targetFilePath)
    : options.cas.readVerbatim(entry.targetFilePath)

  // Block-level undo on managed derived pages (`CR-P2-08`): remove ONLY this card's `pinned` block
  // so subsequent derived updates and other accepted growth cards remain intact!
  if (isDerived) {
    const targetPinId = entry.pinnedBlockId ?? `m_${entry.proposalId.replace(/^gp_/, 'gp')}`
    if (curTarget.exists) {
      const parsed = parseDerivedPage(curTarget.content)
      const filteredBlocks = parsed.blocks.filter(
        b => !(b.kind === 'pinned' && (b.itemId === targetPinId || b.itemIds?.includes(targetPinId))),
      )
      const hasAnyBody = filteredBlocks.some(b => b.kind !== 'heading')
      if (!entry.existedBefore && !hasAnyBody) {
        rmSync(entry.targetFilePath, { force: true })
        options.cas.forgetHash(entry.targetFilePath)
        if (baselinePath) {
          rmSync(baselinePath, { force: true })
          options.cas.forgetHash(baselinePath)
        }
      } else {
        const rendered = serializeDerivedPage({ blocks: filteredBlocks, trailingNewline: true })
        options.cas.write(entry.targetFilePath, rendered, curTarget.sha256)
        if (baselinePath) {
          options.cas.write(baselinePath, rendered)
        }
      }
    }
  } else {
    // External persona files (`R2-P2-05`): ALWAYS undo strictly by `apsis-growth` marker block
    // (regardless of `existedBefore`), NEVER overwriting subsequent manual edits with an old whole-file backup!
    if (!curTarget.exists) {
      throw makeClientError(
        `[apsis-memory] Target persona file "${entry.targetRelPath}" no longer exists; refusing blind whole-file restore.`,
        409,
        'APSIS_MEMORY_CONFLICT',
      )
    }
    const strippedRes = stripExternalGrowthMarkerBlock(curTarget.content, entry.proposalId)
    if (!strippedRes.found) {
      throw makeClientError(
        `[apsis-memory] Cannot rollback proposal "${entry.proposalId}" automatically because its apsis-growth marker block was manually modified or removed in "${entry.targetRelPath}". Refusing whole-file overwrite to protect manual edits.`,
        409,
        'APSIS_MEMORY_CONFLICT',
      )
    }
    if (!entry.existedBefore && !strippedRes.remainingContent.trim()) {
      rmSync(entry.targetFilePath, { force: true })
      options.cas.forgetHash(entry.targetFilePath)
    } else {
      options.cas.writeVerbatim(entry.targetFilePath, strippedRes.remainingContent, curTarget.sha256)
    }
  }

  return {
    versionId: entry.versionId,
    proposalId: entry.proposalId,
    targetRelPath: entry.targetRelPath,
    createdAt: entry.createdAt,
    backupFilePath,
  }
}
