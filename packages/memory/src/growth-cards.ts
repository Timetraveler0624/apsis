import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { writeJsonAtomicSync } from '@apsis-ai/core-infra'
import type { CasFileStore } from './cas-fs.js'
import { toPosixRelPath, type AgentMemoryPaths } from './layout.js'
import { generateDeterministicItemId } from './parser/atomic-items.js'
import { parseDerivedPage, serializeDerivedPage } from './parser/derived-page.js'
import { sanitizeSecrets } from './sanitizer.js'
import type { GrowthProposalSummary, PersonaVersionBackupSummary } from './types.js'

/**
 * Bidirectional Controlled Persona Growth Cards (`Spec §2.2.4`).
 * - Strictly forbids silent background mutation of core persona files (`AGENTS.md` / `SOUL.md` / `self.md`);
 * - Supports both `agent_to_user` (Dreaming proposals citing shared `src`) and `user_to_agent`
 *   (user drafts evaluated by the Agent with feedback or counter-wording);
 * - Requires MUTUAL confirmation (`userApproved && agentApproved`) before applying any update,
 *   always saving a versioned rollback point under `.snapshots/persona-versions/`.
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
}

const PROPOSAL_HEADING_RE = /^##\s+\[(pending|accepted|rejected)\]\s+`([^`]+)`\s+·\s+(.+)$/iu
const PROPOSAL_META_COMMENT_RE = /^<!--\s*proposal\s+([^<>]+?)\s*-->$/u
const SUBSECTION_PROPOSED_RE = /^###\s+Proposed Content\s*$/iu
const SUBSECTION_FEEDBACK_RE = /^###\s+Agent Feedback\s*$/iu
const FENCE_RE = /^(`{3,}|~{3,})/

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
    const title = (head[3] ?? '').trim()
    i += 1

    let direction: GrowthProposalRecord['direction'] = 'agent_to_user'
    let createdAt = new Date(0).toISOString()
    let updatedAt: string | undefined
    let evidenceSrc: string[] = []
    let userApproved: boolean | undefined
    let agentApproved: boolean | undefined
    let targetRelPath: string | undefined
    let backupVersionId: string | undefined

    const summaryLines: string[] = []
    const proposedLines: string[] = []
    const feedbackLines: string[] = []
    let section: 'summary' | 'proposed' | 'feedback' = 'summary'
    let inCodeFence = false

    while (i < lines.length) {
      const rawLine = lines[i] ?? ''
      const trimmed = rawLine.trim()
      if (!inCodeFence && PROPOSAL_HEADING_RE.test(trimmed)) {
        break
      }

      if (!inCodeFence) {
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
              case 'target':
                targetRelPath = decodeMetaToken(v)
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

      if (section === 'proposed' && FENCE_RE.test(trimmed)) {
        inCodeFence = !inCodeFence
        i += 1
        continue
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

    if (!id || !title) continue

    const resolvedUserApproved =
      userApproved ?? (status === 'accepted' ? true : direction === 'user_to_agent')
    const resolvedAgentApproved =
      agentApproved ?? (status === 'accepted' ? true : direction === 'agent_to_user')
    const proposedContent = proposedLines.join('\n').trim()
    const agentFeedback = feedbackLines.join('\n').trim()

    records.push({
      id,
      direction,
      status,
      createdAt,
      updatedAt: updatedAt ?? createdAt,
      title,
      summary: summaryLines.join(' ').slice(0, 400),
      evidenceSrc,
      userApproved: resolvedUserApproved,
      agentApproved: resolvedAgentApproved,
      ...(proposedContent ? { proposedContent } : {}),
      ...(agentFeedback ? { agentFeedback } : {}),
      ...(targetRelPath ? { targetRelPath } : {}),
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
    lines.push('')
    lines.push(`## [${rec.status}] \`${rec.id}\` · ${rec.title.replace(/\r?\n/g, ' ').trim()}`)

    const metaParts: string[] = [
      `direction:${rec.direction}`,
      `created_at:${rec.createdAt}`,
      `updated_at:${rec.updatedAt}`,
      `user_approved:${String(rec.userApproved)}`,
      `agent_approved:${String(rec.agentApproved)}`,
    ]
    if (rec.targetRelPath) {
      metaParts.push(`target:${encodeMetaToken(rec.targetRelPath)}`)
    }
    if (rec.backupVersionId) {
      metaParts.push(`backup:${encodeMetaToken(rec.backupVersionId)}`)
    }
    if (rec.evidenceSrc.length > 0) {
      metaParts.push(`src:${rec.evidenceSrc.join(',')}`)
    }
    lines.push(`<!-- proposal ${metaParts.join(' ')} -->`)

    if (rec.summary.trim()) {
      lines.push(rec.summary.trim())
    }

    if (rec.proposedContent?.trim()) {
      lines.push('')
      lines.push('### Proposed Content')
      lines.push('```markdown')
      lines.push(rec.proposedContent.trim())
      lines.push('```')
    }

    if (rec.agentFeedback?.trim()) {
      lines.push('')
      lines.push('### Agent Feedback')
      lines.push(rec.agentFeedback.trim())
    }
  }

  return `${lines.join('\n')}\n`
}

export interface CreateUserGrowthDraftInput {
  readonly paths: AgentMemoryPaths
  readonly cas: CasFileStore
  readonly title: string
  readonly summary?: string
  readonly proposedContent: string
  /** Relative target inside agent dir (defaults to `'cognition/self.md'`) or explicit persona path. */
  readonly targetRelPath?: string
  readonly nowIso?: string
}

export function createUserGrowthDraft(input: CreateUserGrowthDraftInput): GrowthProposalRecord {
  const cleanTitle = sanitizeSecrets(input.title.replace(/\r?\n/g, ' ').trim()).sanitizedText
  const cleanProposed = sanitizeSecrets(input.proposedContent.trim()).sanitizedText
  const cleanSummary = sanitizeSecrets(
    (input.summary?.trim() || cleanProposed.split('\n')[0] || cleanTitle).trim(),
  ).sanitizedText

  if (!cleanTitle || !cleanProposed) {
    throw new Error('[apsis-memory] Growth draft requires both a non-empty title and proposedContent.')
  }

  const nowIso = input.nowIso ?? new Date().toISOString()
  const id = `gp_${generateDeterministicItemId(`user_to_agent:${nowIso}:${cleanTitle}`).slice(2, 10)}`
  const curRead = input.cas.read(input.paths.growthProposalsFile)
  const existing = parseGrowthProposalRecords(curRead.content)

  const record: GrowthProposalRecord = {
    id,
    direction: 'user_to_agent',
    status: 'pending',
    createdAt: nowIso,
    updatedAt: nowIso,
    title: cleanTitle,
    summary: cleanSummary,
    proposedContent: cleanProposed,
    evidenceSrc: ['manual'],
    targetRelPath: input.targetRelPath?.trim() || 'cognition/self.md',
    userApproved: true,
    agentApproved: false,
  }

  const next = [...existing, record]
  input.cas.write(
    input.paths.growthProposalsFile,
    serializeGrowthProposalRecords(next),
    curRead.exists ? curRead.sha256 : null,
  )
  return record
}

export interface AgentGrowthEvaluationOutput {
  readonly decision: 'approve' | 'suggest_revision' | 'decline'
  readonly feedback: string
  readonly revisedContent?: string
}

export function parseAgentGrowthEvaluationJson(rawText: string): AgentGrowthEvaluationOutput {
  const trimmed = rawText.trim()
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed)
  const candidate = fenceMatch?.[1]?.trim() ?? trimmed
  const first = candidate.indexOf('{')
  const last = candidate.lastIndexOf('}')
  if (first !== -1 && last > first) {
    try {
      const parsed = JSON.parse(candidate.slice(first, last + 1)) as Record<string, unknown>
      const dec = parsed.decision
      const feedback = typeof parsed.feedback === 'string' ? parsed.feedback.trim() : ''
      const revised = typeof parsed.revisedContent === 'string' ? parsed.revisedContent.trim() : undefined
      if (
        (dec === 'approve' || dec === 'suggest_revision' || dec === 'decline') &&
        feedback
      ) {
        return {
          decision: dec,
          feedback: sanitizeSecrets(feedback).sanitizedText,
          ...(revised ? { revisedContent: sanitizeSecrets(revised).sanitizedText } : {}),
        }
      }
    } catch {
      // Fallback below
    }
  }
  return {
    decision: 'suggest_revision',
    feedback: sanitizeSecrets(trimmed.slice(0, 300) || '请再一起商量一下具体措辞。').sanitizedText,
  }
}

export function applyAgentEvaluationToProposal(options: {
  readonly paths: AgentMemoryPaths
  readonly cas: CasFileStore
  readonly proposalId: string
  readonly evaluation: AgentGrowthEvaluationOutput
  readonly nowIso?: string
}): GrowthProposalRecord {
  const curRead = options.cas.read(options.paths.growthProposalsFile)
  const records = parseGrowthProposalRecords(curRead.content)
  const idx = records.findIndex(r => r.id === options.proposalId)
  if (idx === -1) {
    throw new Error(`[apsis-memory] Growth proposal "${options.proposalId}" not found.`)
  }

  const prev = records[idx]!
  if (prev.status !== 'pending') {
    throw new Error(
      `[apsis-memory] Growth proposal "${options.proposalId}" is already ${prev.status}.`,
    )
  }

  const nowIso = options.nowIso ?? new Date().toISOString()
  const evalRes = options.evaluation
  let nextRec: GrowthProposalRecord

  if (evalRes.decision === 'decline') {
    nextRec = {
      ...prev,
      status: 'rejected',
      agentApproved: false,
      agentFeedback: evalRes.feedback,
      updatedAt: nowIso,
    }
  } else if (evalRes.decision === 'approve') {
    // Explicit Agent approval of the user's exact draft (`userApproved` remains as-is)
    nextRec = {
      ...prev,
      status: 'pending',
      agentFeedback: evalRes.feedback,
      agentApproved: true,
      updatedAt: nowIso,
    }
  } else if (
    evalRes.decision === 'suggest_revision' &&
    evalRes.revisedContent &&
    evalRes.revisedContent.trim() !== (prev.proposedContent ?? '').trim()
  ) {
    // Agent proposed counter-wording: Agent approves its revised wording, and `userApproved` resets to `false`
    // so the user MUST explicitly inspect and confirm the revised wording before anything can be applied!
    nextRec = {
      ...prev,
      status: 'pending',
      proposedContent: evalRes.revisedContent.trim(),
      agentFeedback: evalRes.feedback,
      agentApproved: true,
      userApproved: false,
      updatedAt: nowIso,
    }
  } else {
    // `suggest_revision` without distinct counter-wording (or unparsed natural-language pushback):
    // NEVER grant `agentApproved: true`; keep proposal pending for further mutual discussion!
    nextRec = {
      ...prev,
      status: 'pending',
      agentFeedback: evalRes.feedback,
      agentApproved: false,
      updatedAt: nowIso,
    }
  }

  const nextRecords = [...records]
  nextRecords[idx] = nextRec
  options.cas.write(
    options.paths.growthProposalsFile,
    serializeGrowthProposalRecords(nextRecords),
    curRead.exists ? curRead.sha256 : null,
  )
  return nextRec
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
    (rel.startsWith('cognition/relations/') && rel.endsWith('.md'))
  )
}

function resolveSafeTargetPersonaFile(
  paths: AgentMemoryPaths,
  targetSpec?: string,
  explicitAllowedPersonaFile?: string,
): { absPath: string; relLabel: string; isAgentDerivedPage: boolean } {
  if (explicitAllowedPersonaFile) {
    const abs = resolve(explicitAllowedPersonaFile)
    const relInsideAgent = toPosixRelPath(paths.agentDir, abs)
    const insideAgent = !relInsideAgent.startsWith('..') && !isAbsolute(relInsideAgent)
    return {
      absPath: abs,
      relLabel: insideAgent ? relInsideAgent : abs,
      isAgentDerivedPage: insideAgent && isManagedDerivedRelPath(relInsideAgent),
    }
  }

  const rel = (targetSpec?.trim() || 'cognition/self.md').replace(/\\/g, '/')
  if (rel.startsWith('..') || rel.includes('/../') || isAbsolute(rel)) {
    throw new Error(
      `[apsis-memory] Refusing unsafe relative growth target "${rel}". Pass explicitPersonaFilePath for external AGENTS.md.`,
    )
  }
  const abs = resolve(paths.agentDir, rel)
  const normalizedRel = toPosixRelPath(paths.agentDir, abs)
  if (normalizedRel.startsWith('..')) {
    throw new Error(`[apsis-memory] Target "${rel}" escapes agent directory.`)
  }
  return {
    absPath: abs,
    relLabel: normalizedRel,
    isAgentDerivedPage: isManagedDerivedRelPath(normalizedRel),
  }
}

export interface ReviewGrowthProposalOptions {
  readonly paths: AgentMemoryPaths
  readonly cas: CasFileStore
  readonly proposalId: string
  readonly actor: 'user' | 'agent'
  readonly decision: 'accept' | 'reject'
  readonly feedback?: string
  /** Optional explicit external persona file (e.g. `<profile>/AGENTS.md` or `SOUL.md`) to update once mutually confirmed. */
  readonly explicitPersonaFilePath?: string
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
    throw new Error(`[apsis-memory] Growth proposal "${options.proposalId}" not found.`)
  }

  const prev = records[idx]!
  if (prev.status !== 'pending') {
    throw new Error(
      `[apsis-memory] Growth proposal "${options.proposalId}" is already ${prev.status}.`,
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

  const nextUserApproved = options.actor === 'user' ? true : prev.userApproved
  const nextAgentApproved = options.actor === 'agent' ? true : prev.agentApproved
  const mutuallyConfirmed = nextUserApproved && nextAgentApproved

  if (!mutuallyConfirmed) {
    const stillPending: GrowthProposalRecord = {
      ...prev,
      status: 'pending',
      userApproved: nextUserApproved,
      agentApproved: nextAgentApproved,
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
  const targetInfo = resolveSafeTargetPersonaFile(
    options.paths,
    prev.targetRelPath,
    options.explicitPersonaFilePath,
  )
  const targetBefore = options.cas.read(targetInfo.absPath)
  const contentToApply = (prev.proposedContent?.trim() || prev.summary.trim()).trim()

  mkdirSync(options.paths.personaVersionsDir, { recursive: true })
  const compactTs = nowIso.replace(/[-:.]/g, '').slice(0, 15)
  const versionId = `pv_${compactTs}_${prev.id.replace(/^gp_/, '')}`
  const backupFileName = `${versionId}.bak.md`
  const backupFilePath = join(options.paths.personaVersionsDir, backupFileName)

  options.cas.write(backupFilePath, targetBefore.content, null)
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
    },
  ])

  if (targetInfo.isAgentDerivedPage) {
    // Wrap mutually confirmed growth block inside `<!-- pinned id:m_gp_... -->` so future Dreaming preserves it 100% verbatim!
    const parsedDoc = parseDerivedPage(targetBefore.content)
    const pinId = `m_${prev.id.replace(/^gp_/, 'gp')}`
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
    // Clair 2B Convention #1: synchronously update `.snapshots/baseline/<rel>`!
    const baselinePath = join(options.paths.baselineDir, targetInfo.relLabel)
    options.cas.write(baselinePath, rendered)
  } else {
    const baseText = targetBefore.content.trimEnd()
    const appended = baseText
      ? `${baseText}\n\n<!-- apsis-growth:${prev.id} confirmed_at:${nowIso} -->\n${contentToApply}\n`
      : `<!-- apsis-growth:${prev.id} confirmed_at:${nowIso} -->\n${contentToApply}\n`
    options.cas.write(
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

export function rollbackPersonaToVersion(options: {
  readonly paths: AgentMemoryPaths
  readonly cas: CasFileStore
  readonly versionId: string
}): PersonaVersionBackupSummary {
  const index = loadPersonaVersionIndex(options.paths)
  const entry = index.find(e => e.versionId === options.versionId)
  if (!entry) {
    throw new Error(`[apsis-memory] Persona backup version "${options.versionId}" not found.`)
  }

  const backupFilePath = join(options.paths.personaVersionsDir, entry.backupFileName)
  const backupRead = options.cas.read(backupFilePath)
  if (!backupRead.exists) {
    throw new Error(`[apsis-memory] Backup snapshot file missing for "${options.versionId}".`)
  }

  const curTarget = options.cas.read(entry.targetFilePath)
  options.cas.write(
    entry.targetFilePath,
    backupRead.content,
    curTarget.exists ? curTarget.sha256 : null,
  )

  const relInsideAgent = toPosixRelPath(options.paths.agentDir, entry.targetFilePath)
  if (!relInsideAgent.startsWith('..') && isManagedDerivedRelPath(relInsideAgent)) {
    const baselinePath = join(options.paths.baselineDir, relInsideAgent)
    options.cas.write(baselinePath, backupRead.content)
  }

  return {
    versionId: entry.versionId,
    proposalId: entry.proposalId,
    targetRelPath: entry.targetRelPath,
    createdAt: entry.createdAt,
    backupFilePath,
  }
}
