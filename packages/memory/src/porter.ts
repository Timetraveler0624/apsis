import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import type { CasFileStore } from './cas-fs.js'
import {
  computeJournalDate,
  isSyncConflictFilename,
  toPosixRelPath,
  type MemoryStorageTopology,
} from './layout.js'
import {
  appendAtomicItems,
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
      const text = readFileSync(srcFull, 'utf8').replace(/\r\n/g, '\n')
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

export interface ImportIsomorphicResult {
  readonly importedFiles: readonly string[]
}

/**
 * Zero-Token isomorphic import from an exported plain-text bundle directory.
 */
export function importIsomorphicBundle(
  topology: MemoryStorageTopology,
  cas: CasFileStore,
  sourceBundleDir: string,
  agentId: string,
): ImportIsomorphicResult {
  const absSrc = resolve(sourceBundleDir)
  const agentPaths = topology.ensureAgentScaffold(agentId)
  const importedFiles: string[] = []

  const importSubtree = (srcDir: string, destDir: string): void => {
    if (!existsSync(srcDir)) return
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue
      const srcFull = join(srcDir, entry.name)
      const destFull = join(destDir, entry.name)
      if (entry.isDirectory()) {
        importSubtree(srcFull, destFull)
        continue
      }
      if (!entry.isFile() || isSyncConflictFilename(entry.name)) continue
      if (extname(entry.name).toLowerCase() !== '.md' && entry.name !== '.forgotten.jsonl') continue

      const content = readFileSync(srcFull, 'utf8')
      cas.write(destFull, content)
      importedFiles.push(toPosixRelPath(topology.memoryRootDir, destFull))
    }
  }

  importSubtree(join(absSrc, 'shared'), topology.sharedDir)

  const directAgentSubdir = join(absSrc, 'agents', agentPaths.agentId)
  if (existsSync(directAgentSubdir)) {
    importSubtree(directAgentSubdir, agentPaths.agentDir)
  } else {
    // Support importing single-agent directory exported under a different slug
    const agentsParent = join(absSrc, 'agents')
    if (existsSync(agentsParent)) {
      const firstSub = readdirSync(agentsParent, { withFileTypes: true }).find(d => d.isDirectory())
      if (firstSub) {
        importSubtree(join(agentsParent, firstSub.name), agentPaths.agentDir)
      }
    }
  }

  return {
    importedFiles: importedFiles.sort(),
  }
}

export interface ImportExternalMarkdownOptions {
  readonly topology: MemoryStorageTopology
  readonly cas: CasFileStore
  readonly agentId: string
  /** Read-only source directory (e.g. `D:\workspace\Liora_home`). Never mutated! */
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
    const rawContent = readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n')
    const dateMatch = JOURNAL_DATE_FILENAME_RE.exec(fileName)

    if (dateMatch?.[1]) {
      const journalDate = dateMatch[1]
      const targetJournalPath = join(agentPaths.journalDir, `${journalDate}.md`)
      const existingJournal = options.cas.read(targetJournalPath)
      let journalDoc = parseJournalDocument(existingJournal.content)

      const chunks = rawContent.split(/\n{2,}/).map(c => c.trim()).filter(Boolean)
      let journalHeadingTitle = journalDate

      for (const chunk of chunks) {
        if (chunk.startsWith('#')) {
          const titleText = chunk.replace(/^#+\s*/, '').trim()
          if (titleText) journalHeadingTitle = titleText
          continue
        }
        journalDoc = appendJournalParagraph(journalDoc, {
          dateHeader: journalHeadingTitle,
          text: chunk,
          src: srcTag,
          placement: 'inline',
        })
        importedJournalParagraphs += 1
      }

      options.cas.write(
        targetJournalPath,
        serializeJournalDocument(journalDoc),
        existingJournal.exists ? existingJournal.sha256 : undefined,
      )

      // Also record a concise milestone item in `experiences.md` for FTS recall
      if (journalHeadingTitle) {
        const expText = `${journalHeadingTitle}（迁入手记 ${journalDate}）`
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
      if (line.trim().startsWith('```')) {
        inCodeFence = !inCodeFence
        continue
      }
      if (inCodeFence) continue

      const headingMatch = /^#{1,3}\s+(.+)$/u.exec(line.trim())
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
      cur.exists ? cur.sha256 : undefined,
    )
  }

  if (experienceItems.length > 0) {
    const cur = options.cas.read(agentPaths.itemFiles.experiences)
    const nextDoc = appendAtomicItems(parseAtomicDocument(cur.content), experienceItems)
    options.cas.write(
      agentPaths.itemFiles.experiences,
      serializeAtomicDocument(nextDoc),
      cur.exists ? cur.sha256 : undefined,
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
}

/**
 * Deterministically roll back all atomic items and journal paragraphs tagged with `import_<batchId>`.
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
        cas.write(
          jPath,
          serializeJournalDocument({ blocks: keptBlocks, trailingNewline: jDoc.trailingNewline }),
          cur.sha256,
        )
      }
    }
  }

  return {
    removedItems,
    removedJournalParagraphs,
  }
}
