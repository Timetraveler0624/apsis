import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import type { CasFileStore } from './cas-fs.js'
import {
  computeJournalDate,
  isSyncConflictFilename,
  toPosixRelPath,
  type AgentMemoryPaths,
  type MemoryStorageTopology,
} from './layout.js'
import {
  appendAtomicItems,
  extractAtomicItems,
  generateDeterministicItemId,
  parseAtomicDocument,
  serializeAtomicDocument,
  type AtomicDocNode,
} from './parser/atomic-items.js'
import {
  appendJournalParagraph,
  parseJournalDocument,
  serializeJournalDocument,
} from './parser/journal-doc.js'
import type { AtomicMemoryItem } from './types.js'

const JOURNAL_DATE_FILENAME_RE = /^(\d{4}-\d{2}-\d{2})\.md$/
const PERSONA_SKIP_FILENAMES = new Set(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'SOUL.md', 'VISION.md', 'README.md'])
const SKIP_DIRS = new Set(['node_modules', '.git', '.snapshots', 'dist', 'lib', 'cache'])

export class ImportTargetNotEmptyError extends Error {
  readonly code = 'APSIS_MEMORY_IMPORT_TARGET_NOT_EMPTY' as const
  constructor(agentId: string) {
    super(
      `[apsis-memory] Target agent "${agentId}" already contains memory data. Pass explicit mode: 'merge' | 'replace'.`,
    )
    this.name = 'ImportTargetNotEmptyError'
  }
}

export class AmbiguousBundleAgentError extends Error {
  readonly code = 'APSIS_MEMORY_AMBIGUOUS_BUNDLE_AGENT' as const
  constructor(requestedAgentId: string, availableSlugs: readonly string[]) {
    super(
      `[apsis-memory] Bundle does not contain "agents/${requestedAgentId}" and holds multiple agents (${availableSlugs.join(', ')}). Specify sourceAgentId explicitly.`,
    )
    this.name = 'AmbiguousBundleAgentError'
  }
}

export interface ExportMemoryBundleResult {
  readonly exportedFiles: readonly string[]
  readonly destinationDir: string
}

/**
 * Pure plain-text export (`shared/` + `agents/<agentId>/` including `.forgotten.jsonl` tombstones,
 * strictly excluding external `index.sqlite`, `.snapshots`, `.tmp`, and cloud conflict files).
 */
export function exportMemoryBundle(
  topology: MemoryStorageTopology,
  agentId: string,
  destinationDir: string,
): ExportMemoryBundleResult {
  const absDest = resolve(destinationDir)
  mkdirSync(absDest, { recursive: true })
  const exportedFiles: string[] = []

  const copyTreeFiltered = (srcRoot: string, destRoot: string, relBase: string): void => {
    if (!existsSync(srcRoot)) return
    for (const entry of readdirSync(srcRoot, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue
      const srcFull = join(srcRoot, entry.name)
      const destFull = join(destRoot, entry.name)

      if (entry.isDirectory()) {
        copyTreeFiltered(srcFull, destFull, `${relBase}/${entry.name}`)
        continue
      }
      if (!entry.isFile()) continue
      if (entry.name.endsWith('.tmp') || entry.name.endsWith('.sqlite') || isSyncConflictFilename(entry.name)) {
        continue
      }
      if (extname(entry.name).toLowerCase() !== '.md' && entry.name !== '.forgotten.jsonl') {
        continue
      }

      mkdirSync(destRoot, { recursive: true })
      const text = readFileSync(srcFull, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
      writeFileSync(destFull, text, 'utf8')
      exportedFiles.push(`${relBase}/${entry.name}`)
    }
  }

  copyTreeFiltered(topology.sharedDir, join(absDest, 'shared'), 'shared')
  const agentPaths = topology.forAgent(agentId)
  copyTreeFiltered(agentPaths.agentDir, join(absDest, 'agents', agentPaths.agentId), `agents/${agentPaths.agentId}`)

  return {
    exportedFiles: exportedFiles.sort(),
    destinationDir: absDest,
  }
}

export interface ImportIsomorphicOptions {
  /**
   * Required when the target agent already contains non-empty memory data (`P1-9`).
   * - `'merge'`: appends new atomic items, tombstones, and journal paragraphs without clobbering existing ones.
   * - `'replace'`: backs up existing files to `.snapshots/pre-import-<ts>/` and replaces agent files.
   */
  readonly mode?: 'merge' | 'replace'
  /**
   * Whether to also import `shared/facts.md` (`false` by default so importing into one agent never silently
   * clobbers shared facts visible to all other agents!).
   */
  readonly includeShared?: boolean
  /** Explicit source slug when importing from a multi-agent bundle into a differently named agent. */
  readonly sourceAgentId?: string
}

export interface ImportIsomorphicResult {
  readonly importedFiles: readonly string[]
  readonly snapshotDir: string | null
  readonly modeUsed: 'merge' | 'replace'
}

function hasNonEmptyAgentMemory(cas: CasFileStore, paths: AgentMemoryPaths): boolean {
  if (existsSync(paths.forgottenFile) && cas.read(paths.forgottenFile).content.trim().length > 0) {
    return true
  }
  for (const itemFile of Object.values(paths.itemFiles)) {
    if (!existsSync(itemFile)) continue
    const doc = parseAtomicDocument(cas.read(itemFile).content)
    if (doc.nodes.some(n => n.kind === 'atomic' || n.kind === 'untagged_bullet')) {
      return true
    }
  }
  if (existsSync(paths.journalDir)) {
    if (readdirSync(paths.journalDir).some(f => f.endsWith('.md'))) {
      return true
    }
  }
  if (existsSync(paths.coreFile)) {
    const coreBody = cas
      .read(paths.coreFile)
      .content.replace(/^#\s+Core Memory Snapshot\s*$/im, '')
      .trim()
    if (coreBody.length > 0) return true
  }
  return false
}

function snapshotTreeBeforeImport(
  srcDir: string,
  backupDestDir: string,
): number {
  if (!existsSync(srcDir)) return 0
  let count = 0
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const s = join(srcDir, entry.name)
    const d = join(backupDestDir, entry.name)
    if (entry.isDirectory()) {
      count += snapshotTreeBeforeImport(s, d)
    } else if (entry.isFile() && !entry.name.endsWith('.tmp')) {
      mkdirSync(backupDestDir, { recursive: true })
      writeFileSync(d, readFileSync(s))
      count += 1
    }
  }
  return count
}

function hasNonEmptySharedMemory(cas: CasFileStore, topology: MemoryStorageTopology): boolean {
  if (!existsSync(topology.sharedFactsFile)) return false
  const doc = parseAtomicDocument(cas.read(topology.sharedFactsFile).content)
  return doc.nodes.some(n => n.kind === 'atomic' || n.kind === 'untagged_bullet')
}

function clearPlaintextTreeForReplace(dir: string, cas: CasFileStore): void {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      clearPlaintextTreeForReplace(full, cas)
      continue
    }
    if (entry.isFile() && (extname(entry.name).toLowerCase() === '.md' || entry.name === '.forgotten.jsonl')) {
      rmSync(full, { force: true })
      cas.forgetHash(full)
    }
  }
}

export function refreshDerivedBaselinesForAgent(
  paths: AgentMemoryPaths,
  cas: CasFileStore,
  overwriteExisting = false,
): void {
  const derivedFiles = [paths.coreFile, paths.selfCognitionFile, paths.worldviewFile]
  if (existsSync(paths.relationsDir)) {
    for (const entry of readdirSync(paths.relationsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        derivedFiles.push(join(paths.relationsDir, entry.name))
      }
    }
  }
  for (const derivedFile of derivedFiles) {
    if (!existsSync(derivedFile)) continue
    const rel = toPosixRelPath(paths.agentDir, derivedFile)
    const baselineTarget = join(paths.baselineDir, rel)
    if (overwriteExisting || !existsSync(baselineTarget)) {
      const cur = cas.read(derivedFile)
      if (cur.exists) {
        cas.write(baselineTarget, cur.content)
      }
    }
  }
}

/**
 * Safe zero-Token isomorphic import (`P1-9`):
 * - Refuses silent overwrite when target agent already holds memories unless `mode: 'merge' | 'replace'` is given;
 * - Protects `shared/` unless `includeShared: true` is explicitly opted in;
 * - Automatically snapshots existing files into `agents/<agentId>/.snapshots/pre-import-<ts>/` before writing;
 * - Refuses arbitrary directory guessing on multi-agent bundles.
 */
export function importIsomorphicBundle(
  topology: MemoryStorageTopology,
  cas: CasFileStore,
  sourceBundleDir: string,
  agentId: string,
  options: ImportIsomorphicOptions = {},
): ImportIsomorphicResult {
  const absSrc = resolve(sourceBundleDir)
  const agentPaths = topology.ensureAgentScaffold(agentId)
  const includeShared = options.includeShared ?? false
  const targetNonEmpty = hasNonEmptyAgentMemory(cas, agentPaths)
  const sharedNonEmpty = includeShared && hasNonEmptySharedMemory(cas, topology)

  if ((targetNonEmpty || sharedNonEmpty) && !options.mode) {
    throw new ImportTargetNotEmptyError(targetNonEmpty ? agentPaths.agentId : 'shared')
  }

  const modeUsed: 'merge' | 'replace' = options.mode ?? 'replace'

  // Resolve source agent directory inside bundle deterministically
  let srcAgentDir: string | null = null
  const requestedSrcSlug = options.sourceAgentId ?? agentPaths.agentId
  const directCandidate = join(absSrc, 'agents', requestedSrcSlug)
  if (existsSync(directCandidate)) {
    srcAgentDir = directCandidate
  } else {
    const agentsParent = join(absSrc, 'agents')
    if (existsSync(agentsParent)) {
      const subdirs = readdirSync(agentsParent, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => d.name)
        .sort()
      if (subdirs.length === 1) {
        srcAgentDir = join(agentsParent, subdirs[0]!)
      } else if (subdirs.length > 1) {
        throw new AmbiguousBundleAgentError(requestedSrcSlug, subdirs)
      }
    }
  }

  // Create pre-import backup snapshot whenever target has existing content or shared is opted in
  let snapshotDir: string | null = null
  if (targetNonEmpty || includeShared) {
    const stamp = `${String(Date.now())}-${randomBytes(2).toString('hex')}`
    const candidateSnap = join(agentPaths.snapshotsDir, `pre-import-${stamp}`)
    let backedUp = snapshotTreeBeforeImport(agentPaths.agentDir, join(candidateSnap, 'agent'))
    if (includeShared) {
      backedUp += snapshotTreeBeforeImport(topology.sharedDir, join(candidateSnap, 'shared'))
    }
    if (backedUp > 0) {
      snapshotDir = candidateSnap
    }
  }

  const importedFiles: string[] = []

  const applyFile = (srcFull: string, destFull: string, categoryHint: 'atomic' | 'journal' | 'forgotten' | 'doc'): void => {
    const incoming = readFileSync(srcFull, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
    if (modeUsed === 'replace' || !existsSync(destFull)) {
      cas.write(destFull, incoming)
      importedFiles.push(toPosixRelPath(topology.memoryRootDir, destFull))
      return
    }

    // Merge mode
    const existing = cas.read(destFull)
    if (categoryHint === 'atomic') {
      const incomingDoc = parseAtomicDocument(incoming)
      const incomingItems = extractAtomicItems(incomingDoc, { includeInvalidated: true })
      const mergedDoc = appendAtomicItems(parseAtomicDocument(existing.content), incomingItems)
      cas.write(destFull, serializeAtomicDocument(mergedDoc), existing.sha256)
    } else if (categoryHint === 'forgotten') {
      const lines = new Set([
        ...existing.content.split('\n').map(l => l.trim()).filter(Boolean),
        ...incoming.split('\n').map(l => l.trim()).filter(Boolean),
      ])
      cas.write(destFull, lines.size > 0 ? `${[...lines].join('\n')}\n` : '', existing.sha256)
    } else if (categoryHint === 'journal') {
      let mergedJournal = parseJournalDocument(existing.content)
      const existingTexts = new Set(
        mergedJournal.blocks.filter(b => b.kind === 'paragraph').map(b => b.text.trim()),
      )
      const incomingJournal = parseJournalDocument(incoming)
      for (const b of incomingJournal.blocks) {
        if (b.kind === 'paragraph' && !existingTexts.has(b.text.trim())) {
          mergedJournal = appendJournalParagraph(mergedJournal, {
            text: b.text,
            src: b.src ?? 'manual',
            placement: b.commentPlacement === 'newline' ? 'newline' : 'inline',
          })
        }
      }
      cas.write(destFull, serializeJournalDocument(mergedJournal), existing.sha256)
    } else {
      // Derived/handoff docs in merge mode: only populate if existing file only had its empty header
      const stripped = existing.content.replace(/^#.*$/gm, '').trim()
      if (stripped.length === 0) {
        cas.write(destFull, incoming, existing.sha256)
      }
    }
    importedFiles.push(toPosixRelPath(topology.memoryRootDir, destFull))
  }

  const importSubtree = (srcDir: string, destDir: string, relPrefix: string): void => {
    if (!existsSync(srcDir)) return
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue
      const srcFull = join(srcDir, entry.name)
      const destFull = join(destDir, entry.name)
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        importSubtree(srcFull, destFull, rel)
        continue
      }
      if (!entry.isFile() || isSyncConflictFilename(entry.name)) continue
      if (extname(entry.name).toLowerCase() !== '.md' && entry.name !== '.forgotten.jsonl') continue

      const hint: 'atomic' | 'journal' | 'forgotten' | 'doc' =
        entry.name === '.forgotten.jsonl'
          ? 'forgotten'
          : rel.startsWith('items/') || rel === 'facts.md'
            ? 'atomic'
            : rel.startsWith('journal/')
              ? 'journal'
              : 'doc'

      applyFile(srcFull, destFull, hint)
    }
  }

  if (includeShared) {
    if (modeUsed === 'replace') {
      clearPlaintextTreeForReplace(topology.sharedDir, cas)
    }
    importSubtree(join(absSrc, 'shared'), topology.sharedDir, '')
  }

  if (srcAgentDir) {
    if (modeUsed === 'replace') {
      clearPlaintextTreeForReplace(agentPaths.agentDir, cas)
    }
    importSubtree(srcAgentDir, agentPaths.agentDir, '')
  }

  // Re-seed any standard empty headers omitted by the bundle and sync derived baselines so imported pages aren't falsely re-pinned!
  topology.ensureAgentScaffold(agentPaths.agentId)
  refreshDerivedBaselinesForAgent(agentPaths, cas, true)

  return {
    importedFiles: importedFiles.sort(),
    snapshotDir,
    modeUsed,
  }
}

export interface ImportExternalMarkdownOptions {
  readonly topology: MemoryStorageTopology
  readonly cas: CasFileStore
  readonly agentId: string
  /** Read-only source directory. Never mutated! */
  readonly externalSourceDir: string
  readonly batchId?: string
  readonly todayDate?: string
}

export interface ImportExternalMarkdownResult {
  readonly batchId: string
  readonly srcTag: string
  readonly scannedFiles: number
  readonly importedFactItems: number
  readonly importedExperienceItems: number
  readonly importedJournalParagraphs: number
}

function cleanBulletStatement(rawLine: string, currentSectionHeading: string): string | null {
  const trimmed = rawLine.trim()
  const match = /^[-*]\s+(.+)$/u.exec(trimmed)
  if (!match?.[1]) return null

  const body = match[1]
    .replace(/`{3}[\s\S]*?`{3}/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  if (body.length < 4) return null
  if (currentSectionHeading && !body.includes(currentSectionHeading) && currentSectionHeading.length <= 18) {
    return `[${currentSectionHeading}] ${body}`
  }
  return body
}

function summarizeFirstParagraphSnippet(text: string, maxLen = 64): string {
  const clean = text
    .replace(/`{3}[\s\S]*?`{3}/g, '')
    .replace(/[#>*_`~[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`
}

/**
 * Read-only heterogeneous Markdown importer (converts freeform notes, preference sheets, and `YYYY-MM-DD.md`
 * journals into `src:import_<batchId>` atomic items and paragraph-tagged journals, supporting 1-click batch rollback).
 */
export function importExternalMarkdownDir(
  options: ImportExternalMarkdownOptions,
): ImportExternalMarkdownResult {
  const absSource = resolve(options.externalSourceDir)
  if (!existsSync(absSource)) {
    throw new Error(`[apsis-memory] External import source directory does not exist: ${absSource}`)
  }

  const batchId = (options.batchId?.trim() || randomBytes(3).toString('hex')).replace(/^import_/, '')
  const srcTag = `import_${batchId}`
  const todayDate = options.todayDate ?? computeJournalDate()
  const agentPaths = options.topology.ensureAgentScaffold(options.agentId)

  const mdFiles: string[] = []
  const collectMd = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        collectMd(full)
      } else if (
        entry.isFile() &&
        extname(entry.name).toLowerCase() === '.md' &&
        !PERSONA_SKIP_FILENAMES.has(entry.name) &&
        !isSyncConflictFilename(entry.name)
      ) {
        mdFiles.push(full)
      }
    }
  }
  collectMd(absSource)
  mdFiles.sort()

  const factItems: AtomicMemoryItem[] = []
  const experienceItems: AtomicMemoryItem[] = []
  const seenItemIds = new Set<string>()
  let importedJournalParagraphs = 0

  for (const filePath of mdFiles) {
    const fileName = basename(filePath)
    const rawContent = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
    const dateMatch = JOURNAL_DATE_FILENAME_RE.exec(fileName)

    if (dateMatch?.[1]) {
      const journalDate = dateMatch[1]
      const targetJournalPath = join(agentPaths.journalDir, `${journalDate}.md`)
      const existingJournal = options.cas.read(targetJournalPath)
      let journalDoc = parseJournalDocument(existingJournal.content)

      const parsedSourceJournal = parseJournalDocument(rawContent)
      let journalHeadingTitle = journalDate
      let firstParagraphText = ''

      for (const block of parsedSourceJournal.blocks) {
        if (block.kind === 'heading') {
          const titleText = block.rawBlock.replace(/^#+\s*/, '').trim()
          if (titleText && journalHeadingTitle === journalDate) {
            journalHeadingTitle = titleText
          }
          continue
        }
        if (!firstParagraphText && block.text.trim()) {
          firstParagraphText = block.text.trim()
        }
        journalDoc = appendJournalParagraph(journalDoc, {
          dateHeader: journalHeadingTitle,
          text: block.text,
          src: srcTag,
          placement: 'inline',
        })
        importedJournalParagraphs += 1
      }

      options.cas.write(
        targetJournalPath,
        serializeJournalDocument(journalDoc),
        existingJournal.exists ? existingJournal.sha256 : null,
      )

      // Avoid useless `2026-11-17（迁入手记 2026-11-17）` when diary heading equals the date (`P2`)
      const meaningfulSummary =
        journalHeadingTitle !== journalDate
          ? journalHeadingTitle
          : summarizeFirstParagraphSnippet(firstParagraphText)

      if (meaningfulSummary && meaningfulSummary !== journalDate) {
        const expText = `${meaningfulSummary}（迁入手记 ${journalDate}）`
        const expId = generateDeterministicItemId(`${srcTag}:exp:${journalDate}:${expText}`)
        if (!seenItemIds.has(expId)) {
          seenItemIds.add(expId)
          experienceItems.push({
            id: expId,
            text: expText,
            src: [srcTag],
            since: journalDate,
          })
        }
      }
      continue
    }

    // Structured/freeform notes & preference files -> extract bullet statements into `facts_and_prefs.md`
    let inCodeFence = false
    let currentHeading = basename(fileName, '.md')
    for (const line of rawContent.split('\n')) {
      const trimmedLine = line.trim()
      if (trimmedLine.startsWith('```') || trimmedLine.startsWith('~~~')) {
        inCodeFence = !inCodeFence
        continue
      }
      if (inCodeFence) continue

      const headingMatch = /^#{1,3}\s+(.+)$/u.exec(trimmedLine)
      if (headingMatch?.[1]) {
        currentHeading = headingMatch[1].trim()
        continue
      }

      const statement = cleanBulletStatement(line, currentHeading)
      if (!statement) continue

      const factId = generateDeterministicItemId(`${srcTag}:fact:${fileName}:${statement}`)
      if (seenItemIds.has(factId)) continue
      seenItemIds.add(factId)

      factItems.push({
        id: factId,
        text: statement,
        src: [srcTag],
        since: todayDate,
      })
    }
  }

  if (factItems.length > 0) {
    const cur = options.cas.read(agentPaths.itemFiles.facts_and_prefs)
    const nextDoc = appendAtomicItems(parseAtomicDocument(cur.content), factItems)
    options.cas.write(
      agentPaths.itemFiles.facts_and_prefs,
      serializeAtomicDocument(nextDoc),
      cur.exists ? cur.sha256 : null,
    )
  }

  if (experienceItems.length > 0) {
    const cur = options.cas.read(agentPaths.itemFiles.experiences)
    const nextDoc = appendAtomicItems(parseAtomicDocument(cur.content), experienceItems)
    options.cas.write(
      agentPaths.itemFiles.experiences,
      serializeAtomicDocument(nextDoc),
      cur.exists ? cur.sha256 : null,
    )
  }

  return {
    batchId,
    srcTag,
    scannedFiles: mdFiles.length,
    importedFactItems: factItems.length,
    importedExperienceItems: experienceItems.length,
    importedJournalParagraphs,
  }
}

export interface RollbackImportBatchResult {
  readonly removedItems: number
  readonly removedJournalParagraphs: number
  readonly removedEmptyJournalFiles: number
}

/**
 * Deterministically roll back all atomic items and journal paragraphs tagged with `import_<batchId>`,
 * deleting any journal files left completely empty (heading-only) by the rollback (`P2`).
 */
export function rollbackImportBatch(
  topology: MemoryStorageTopology,
  cas: CasFileStore,
  agentId: string,
  batchId: string,
): RollbackImportBatchResult {
  const normalizedTag = batchId.startsWith('import_') ? batchId : `import_${batchId}`
  const agentPaths = topology.forAgent(agentId)

  let removedItems = 0
  let removedJournalParagraphs = 0
  let removedEmptyJournalFiles = 0

  for (const itemFile of Object.values(agentPaths.itemFiles)) {
    const cur = cas.read(itemFile)
    if (!cur.exists) continue

    const doc = parseAtomicDocument(cur.content)
    let fileChanged = false
    const keptNodes: AtomicDocNode[] = doc.nodes.flatMap((node): AtomicDocNode[] => {
      if (node.kind !== 'atomic') return [node]
      if (!node.item.src.includes(normalizedTag)) return [node]

      const remainingSrc = node.item.src.filter(s => s !== normalizedTag)
      fileChanged = true
      if (remainingSrc.length === 0) {
        removedItems += 1
        return []
      }
      return [
        {
          ...node,
          item: {
            ...node.item,
            src: remainingSrc,
          },
        },
      ]
    })

    if (fileChanged) {
      cas.write(
        itemFile,
        serializeAtomicDocument({ nodes: keptNodes, trailingNewline: doc.trailingNewline }),
        cur.sha256,
      )
    }
  }

  if (existsSync(agentPaths.journalDir)) {
    for (const entry of readdirSync(agentPaths.journalDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      const jPath = join(agentPaths.journalDir, entry.name)
      const cur = cas.read(jPath)
      if (!cur.exists) continue

      const jDoc = parseJournalDocument(cur.content)
      let changed = false
      const keptBlocks = jDoc.blocks.filter(b => {
        if (b.kind === 'paragraph' && b.src === normalizedTag) {
          removedJournalParagraphs += 1
          changed = true
          return false
        }
        return true
      })

      if (changed) {
        const hasRemainingParagraphs = keptBlocks.some(b => b.kind === 'paragraph')
        if (!hasRemainingParagraphs) {
          rmSync(jPath, { force: true })
          cas.forgetHash(jPath)
          removedEmptyJournalFiles += 1
        } else {
          cas.write(
            jPath,
            serializeJournalDocument({ blocks: keptBlocks, trailingNewline: jDoc.trailingNewline }),
            cur.sha256,
          )
        }
      }
    }
  }

  return {
    removedItems,
    removedJournalParagraphs,
    removedEmptyJournalFiles,
  }
}
