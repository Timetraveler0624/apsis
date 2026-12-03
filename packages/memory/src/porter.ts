import { randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { tmpdir } from 'node:os'
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  parse as parsePath,
  relative,
  resolve,
} from 'node:path'
import {
  hasWindowsTrailingDotOrSpaceSegment,
  isSubpathOrSameCanonical,
  isWindowsReservedDeviceName,
  readUtf8SyncWithRetry,
  renameSyncWithRetry,
  validateApsisExternalPath,
} from '@apsis-ai/core-infra'
import { defaultDshHome, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { normalizeLf, type CasFileStore } from './cas-fs.js'
import {
  assertSafeAgentSlug,
  computeJournalDate,
  isSyncConflictFilename,
  resolveAllowedMemoryPath,
  toPosixRelPath,
  type AgentMemoryPaths,
  type MemoryStorageTopology,
} from './layout.js'
import {
  appendAtomicItems,
  extractAtomicItems,
  generateDeterministicItemId,
  normalizeUntaggedBullets,
  parseAtomicDocument,
  serializeAtomicDocument,
  type AtomicDocNode,
  type AtomicMarkdownDocument,
} from './parser/atomic-items.js'
import {
  appendJournalParagraph,
  parseJournalDocument,
  serializeJournalDocument,
} from './parser/journal-doc.js'
import { parseForgottenJsonl, readAgentTombstones } from './tombstone.js'
import type {
  AtomicMemoryItem,
  ExportMemoryBundleOptions,
  ExportMemoryBundleResult,
  ImportIsomorphicOptions,
  ImportIsomorphicResult,
} from './types.js'

export type {
  ExportMemoryBundleOptions,
  ExportMemoryBundleResult,
  ImportIsomorphicOptions,
  ImportIsomorphicResult,
}

const JOURNAL_DATE_FILENAME_RE = /^(\d{4}-\d{2}-\d{2})\.md$/
const PERSONA_SKIP_FILENAMES = new Set(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'SOUL.md', 'VISION.md', 'README.md'])
const SKIP_DIRS = new Set(['node_modules', '.git', '.snapshots', 'dist', 'lib', 'cache'])
const ASCII_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const SAFE_BUNDLE_MD_FILENAME_RE = /^[^./\\][^/\\]*\.md$/u

export const MAX_BUNDLE_FILE_BYTES = 2 * 1024 * 1024 // 2 MiB per file
export const MAX_BUNDLE_TOTAL_BYTES = 64 * 1024 * 1024 // 64 MiB total payload
export const MAX_BUNDLE_FILE_COUNT = 2000
export const MAX_BUNDLE_DIR_DEPTH = 6
export const MAX_BUNDLE_SCAN_DIRS = 500

export class ImportTargetNotEmptyError extends Error {
  readonly code = 'APSIS_MEMORY_IMPORT_TARGET_NOT_EMPTY' as const
  readonly statusCode = 409 as const
  constructor(agentId: string) {
    super(
      `[apsis-memory] Target agent "${agentId}" already contains memory data. Pass explicit mode: 'merge' | 'replace'.`,
    )
    this.name = 'ImportTargetNotEmptyError'
  }
}

export class ExportTargetNotEmptyError extends Error {
  readonly code = 'APSIS_MEMORY_EXPORT_TARGET_NOT_EMPTY' as const
  readonly statusCode = 409 as const
  readonly destinationDir: string
  constructor(destinationDir: string, detail?: string) {
    super(
      detail ??
        `[apsis-memory] Export destination "${destinationDir}" is not empty or already contains bundle files. Pass overwrite: true to overwrite.`,
    )
    this.name = 'ExportTargetNotEmptyError'
    this.destinationDir = destinationDir
  }
}

export class AmbiguousBundleAgentError extends Error {
  readonly code = 'APSIS_MEMORY_AMBIGUOUS_BUNDLE_AGENT' as const
  readonly statusCode = 400 as const
  readonly requestedAgentId: string
  readonly availableSlugs: readonly string[]
  constructor(requestedAgentId: string, availableSlugs: readonly string[]) {
    super(
      `[apsis-memory] Bundle does not contain "agents/${requestedAgentId}" and holds multiple agents (${availableSlugs.join(', ')}). Specify sourceAgentId explicitly.`,
    )
    this.name = 'AmbiguousBundleAgentError'
    this.requestedAgentId = requestedAgentId
    this.availableSlugs = [...availableSlugs]
  }
}

export class InvalidMemoryBundleError extends Error {
  readonly code = 'APSIS_MEMORY_INVALID_BUNDLE' as const
  readonly statusCode = 400 as const
  constructor(message: string) {
    super(message)
    this.name = 'InvalidMemoryBundleError'
  }
}

function makePathGuardError(
  code: 'APSIS_PATH_INVALID' | 'APSIS_PATH_FORBIDDEN',
  message: string,
): Error {
  return Object.assign(new Error(message), {
    statusCode: 400,
    code,
  })
}

function stripNativeExtendedPrefix(nativePath: string): string {
  if (/^\\\\\?\\UNC\\/i.test(nativePath)) {
    return `\\\\${nativePath.slice(8)}`
  }
  if (/^\\\\\?\\[a-zA-Z]:\\/.test(nativePath)) {
    return nativePath.slice(4)
  }
  return nativePath
}

function nativeRealpath(targetPath: string): string {
  const raw =
    typeof realpathSync.native === 'function'
      ? realpathSync.native(targetPath)
      : realpathSync(targetPath)
  return stripNativeExtendedPrefix(raw)
}

function sameCanonicalPath(a: string, b: string): boolean {
  const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin'
  const na = resolve(a)
  const nb = resolve(b)
  return caseInsensitive ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

function isParentTraversalRelPath(rel: string): boolean {
  if (rel === '..') return true
  if (process.platform === 'win32') {
    return rel.startsWith('..\\') || rel.startsWith('../')
  }
  return rel.startsWith('../')
}

export function splitNativePathSegments(
  relPath: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (!relPath) return []
  return (platform === 'win32' ? relPath.split(/[\\/]+/) : relPath.split(/\/+/)).filter(Boolean)
}

function isStrictSubpathOrSame(parentPath: string, candidatePath: string): boolean {
  const isWin = process.platform === 'win32'
  const p = isWin ? resolve(parentPath).toLowerCase() : resolve(parentPath)
  const c = isWin ? resolve(candidatePath).toLowerCase() : resolve(candidatePath)
  if (p === c) return true
  const rel = relative(p, c)
  return rel.length > 0 && !isParentTraversalRelPath(rel) && !isAbsolute(rel)
}

interface ValidatedExternalBundlePath {
  readonly absPath: string
  readonly realPath: string
  readonly exists: boolean
  readonly lstat: Stats | null
  readonly deepestExistingRealPath: string
  readonly missingSegments: readonly string[]
}

function collectProtectedBundleRoots(
  topology: MemoryStorageTopology,
): readonly { readonly rootDir: string; readonly label: string }[] {
  const candidates: { readonly rootDir: string; readonly label: string }[] = [
    { rootDir: defaultDshHome(), label: '~/.dsh' },
    { rootDir: topology.dshHome ?? resolveDshHome(), label: '$DSH_HOME' },
    { rootDir: topology.memoryRootDir, label: 'memoryRootDir' },
    { rootDir: topology.externalIndexRootDir, label: 'externalIndexRootDir' },
    { rootDir: topology.externalModelsCacheDir, label: 'externalModelsCacheDir' },
    { rootDir: topology.externalTraceLogFile, label: 'externalTraceLogFile' },
  ]
  const deduped: { readonly rootDir: string; readonly label: string }[] = []
  const seen = new Set<string>()
  for (const item of candidates) {
    const resolved = resolve(item.rootDir)
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push({ rootDir: resolved, label: item.label })
  }
  return deduped
}

/**
 * Shared fail-closed validator for external bundle directories (both export destination and import source):
 * 1. Rejects empty strings, ASCII control chars / NUL, relative paths, device prefixes, UNC/loopback shares,
 *    trailing dot/space segments, 8.3 short names, and `~/.dsh` / `$DSH_HOME` via `validateApsisExternalPath`;
 * 2. Rejects any path equal to, inside, OR an ancestor of `memoryRootDir`, `externalIndexRootDir`,
 *    `externalModelsCacheDir`, `externalTraceLogFile`, `$DSH_HOME`, or `~/.dsh`;
 * 3. Walks existing ancestor & target segments with `lstatSync` + `realpathSync.native` to refuse symlinks/junctions.
 */
function validateExternalBundlePath(
  topology: MemoryStorageTopology,
  rawPath: string,
  options: { readonly mustExist: boolean; readonly roleLabel: string },
): ValidatedExternalBundlePath {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || ASCII_CONTROL_CHAR_RE.test(rawPath)) {
    throw makePathGuardError(
      'APSIS_PATH_INVALID',
      `[apsis-memory] ${options.roleLabel} must be a non-empty absolute path without control or NUL characters.`,
    )
  }

  const protectedRoots = collectProtectedBundleRoots(topology)
  const guard = validateApsisExternalPath({
    rawPath,
    allowUncPaths: false,
    forbiddenRoots: protectedRoots.map(r => ({
      rootDir: r.rootDir,
      label: r.label,
      statusCode: 400 as const,
    })),
  })
  if (!guard.ok) {
    const code: 'APSIS_PATH_INVALID' | 'APSIS_PATH_FORBIDDEN' =
      guard.reason === 'invalid_path' || guard.reason === 'invalid_extension'
        ? 'APSIS_PATH_INVALID'
        : 'APSIS_PATH_FORBIDDEN'
    throw makePathGuardError(code, `[apsis-memory] Invalid ${options.roleLabel}: ${guard.message}`)
  }

  // Bidirectional overlap check: forbid equal, inside, OR ancestor of any protected memory/index/dshHome path.
  for (const root of protectedRoots) {
    if (
      isSubpathOrSameCanonical(root.rootDir, guard.canonicalPath) ||
      isSubpathOrSameCanonical(guard.canonicalPath, root.rootDir) ||
      isSubpathOrSameCanonical(root.rootDir, guard.resolvedPath) ||
      isSubpathOrSameCanonical(guard.resolvedPath, root.rootDir)
    ) {
      throw makePathGuardError(
        'APSIS_PATH_FORBIDDEN',
        `[apsis-memory] Refusing ${options.roleLabel} "${rawPath}" because it overlaps protected path ${root.label}.`,
      )
    }
  }

  // Walk existing path segments from filesystem root via `lstatSync` + `realpathSync.native` to refuse symlinks/junctions.
  const lexPath = guard.resolvedPath
  const parsed = parsePath(lexPath)
  const fsRoot = parsed.root
  const relFromFsRoot = lexPath.slice(fsRoot.length)
  const segments = splitNativePathSegments(relFromFsRoot)

  const tmpLex = resolve(tmpdir())
  const tmpParsed = parsePath(tmpLex)
  const tmpSegs = sameCanonicalPath(tmpParsed.root, fsRoot)
    ? splitNativePathSegments(tmpLex.slice(tmpParsed.root.length))
    : []

  let cur = fsRoot
  let expectedRealBase = existsSync(fsRoot) ? nativeRealpath(fsRoot) : fsRoot
  let deepestExistingRealPath = expectedRealBase
  let exists = true
  let finalLstat: Stats | null = null
  const missingSegments: string[] = []

  if (segments.length === 0) {
    try {
      finalLstat = lstatSync(fsRoot)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT') {
        exists = false
      } else {
        throw err
      }
    }
  } else {
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!
      cur = join(cur, seg)
      const isLast = i === segments.length - 1

      let lst: Stats
      try {
        lst = lstatSync(cur)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT') {
          exists = false
          missingSegments.push(...segments.slice(i))
          break
        }
        if (code === 'ENOTDIR') {
          throw makePathGuardError(
            'APSIS_PATH_INVALID',
            `[apsis-memory] Refusing ${options.roleLabel} "${rawPath}": an ancestor component is not a directory.`,
          )
        }
        throw err
      }

      const isOsTmpdirPrefix =
        i < tmpSegs.length &&
        !isLast &&
        isStrictSubpathOrSame(cur, tmpLex) &&
        !sameCanonicalPath(cur, lexPath)

      if (!isOsTmpdirPrefix) {
        if (lst.isSymbolicLink()) {
          throw makePathGuardError(
            'APSIS_PATH_FORBIDDEN',
            `[apsis-memory] Refusing symlink or junction in ${options.roleLabel} at "${cur}".`,
          )
        }
        let realCur: string
        try {
          realCur = nativeRealpath(cur)
        } catch (err) {
          throw makePathGuardError(
            'APSIS_PATH_FORBIDDEN',
            `[apsis-memory] Unable to resolve canonical path for "${cur}": ${err instanceof Error ? err.message : String(err)}`,
          )
        }
        const expectedCur = join(expectedRealBase, seg)
        if (!sameCanonicalPath(realCur, expectedCur)) {
          throw makePathGuardError(
            'APSIS_PATH_FORBIDDEN',
            `[apsis-memory] Refusing redirected or junction component in ${options.roleLabel} at "${cur}".`,
          )
        }
        expectedRealBase = realCur
        deepestExistingRealPath = realCur
      } else {
        expectedRealBase = nativeRealpath(cur)
        deepestExistingRealPath = expectedRealBase
      }

      if (!isLast && !lst.isDirectory()) {
        throw makePathGuardError(
          'APSIS_PATH_INVALID',
          `[apsis-memory] Refusing ${options.roleLabel} "${rawPath}": ancestor "${cur}" is not a directory.`,
        )
      }
      if (isLast) {
        finalLstat = lst
      }
    }
  }

  const finalRealPath =
    missingSegments.length > 0
      ? join(deepestExistingRealPath, ...missingSegments)
      : deepestExistingRealPath

  // Re-verify overlap against the resolved finalRealPath after segment walk
  for (const root of protectedRoots) {
    if (
      isSubpathOrSameCanonical(root.rootDir, finalRealPath) ||
      isSubpathOrSameCanonical(finalRealPath, root.rootDir)
    ) {
      throw makePathGuardError(
        'APSIS_PATH_FORBIDDEN',
        `[apsis-memory] Refusing ${options.roleLabel} "${rawPath}" because its canonical path overlaps ${root.label}.`,
      )
    }
  }

  if (options.mustExist) {
    if (!exists) {
      throw new InvalidMemoryBundleError(
        `[apsis-memory] Source bundle directory does not exist: "${lexPath}".`,
      )
    }
    if (!finalLstat?.isDirectory()) {
      throw new InvalidMemoryBundleError(
        `[apsis-memory] Source bundle path is not a directory: "${lexPath}".`,
      )
    }
  } else if (exists && !finalLstat?.isDirectory()) {
    throw makePathGuardError(
      'APSIS_PATH_INVALID',
      `[apsis-memory] Export destination "${lexPath}" already exists and is not a directory.`,
    )
  }

  return {
    absPath: lexPath,
    realPath: finalRealPath,
    exists,
    lstat: finalLstat,
    deepestExistingRealPath,
    missingSegments,
  }
}

/**
 * Verify that an existing path inside an external root directory (`realRoot`) has no symlinks/junctions
 * and canonically resides inside `realRoot`.
 */
function assertContainedExternalPath(
  realRoot: string,
  relSegments: readonly string[],
  expectedKind: 'dir' | 'file' | 'any',
  roleLabel: string,
): { readonly exists: boolean; readonly realPath: string; readonly lstat: Stats | null } {
  let cur = realRoot
  let finalLstat: Stats | null = null

  for (let i = 0; i < relSegments.length; i += 1) {
    const seg = relSegments[i]!
    const isLast = i === relSegments.length - 1
    cur = join(cur, seg)

    let lst: Stats
    try {
      lst = lstatSync(cur)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT') {
        return {
          exists: false,
          realPath: join(realRoot, ...relSegments),
          lstat: null,
        }
      }
      if (code === 'ENOTDIR') {
        throw makePathGuardError(
          'APSIS_PATH_INVALID',
          `[apsis-memory] Expected directory along ${roleLabel} path "${relSegments.slice(0, i + 1).join('/')}".`,
        )
      }
      throw err
    }

    if (lst.isSymbolicLink()) {
      throw makePathGuardError(
        'APSIS_PATH_FORBIDDEN',
        `[apsis-memory] Refusing symlink or junction at "${relSegments.slice(0, i + 1).join('/')}" inside ${roleLabel}.`,
      )
    }

    let realCur: string
    try {
      realCur = nativeRealpath(cur)
    } catch (err) {
      throw makePathGuardError(
        'APSIS_PATH_FORBIDDEN',
        `[apsis-memory] Unable to verify canonical ${roleLabel} path "${relSegments.slice(0, i + 1).join('/')}": ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    if (!isStrictSubpathOrSame(realRoot, realCur) || !sameCanonicalPath(realCur, cur)) {
      throw makePathGuardError(
        'APSIS_PATH_FORBIDDEN',
        `[apsis-memory] Refusing escaped or redirected ${roleLabel} path "${relSegments.slice(0, i + 1).join('/')}".`,
      )
    }

    if (!isLast && !lst.isDirectory()) {
      throw makePathGuardError(
        'APSIS_PATH_INVALID',
        `[apsis-memory] Expected directory at "${relSegments.slice(0, i + 1).join('/')}" inside ${roleLabel}.`,
      )
    }
    if (isLast) {
      if (expectedKind === 'dir' && !lst.isDirectory()) {
        throw makePathGuardError(
          'APSIS_PATH_INVALID',
          `[apsis-memory] Expected directory at "${relSegments.join('/')}" inside ${roleLabel}.`,
        )
      }
      if (expectedKind === 'file' && !lst.isFile()) {
        throw makePathGuardError(
          'APSIS_PATH_INVALID',
          `[apsis-memory] Expected regular file at "${relSegments.join('/')}" inside ${roleLabel}.`,
        )
      }
      finalLstat = lst
    }
  }

  return {
    exists: true,
    realPath: cur,
    lstat: finalLstat,
  }
}

function ensureSafeExternalDirSegments(
  baseRealDir: string,
  segments: readonly string[],
  roleLabel: string,
): string {
  let cur = baseRealDir
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    cur = join(cur, seg)
    let lst: Stats | null = null
    try {
      lst = lstatSync(cur)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT') {
        mkdirSync(cur)
        lst = lstatSync(cur)
      } else {
        throw err
      }
    }
    if (lst.isSymbolicLink()) {
      throw makePathGuardError(
        'APSIS_PATH_FORBIDDEN',
        `[apsis-memory] Refusing symlink or junction at "${cur}" inside ${roleLabel}.`,
      )
    }
    if (!lst.isDirectory()) {
      throw makePathGuardError(
        'APSIS_PATH_INVALID',
        `[apsis-memory] Expected directory at "${cur}" inside ${roleLabel}.`,
      )
    }
    const realCur = nativeRealpath(cur)
    if (!isStrictSubpathOrSame(baseRealDir, realCur) || !sameCanonicalPath(realCur, cur)) {
      throw makePathGuardError(
        'APSIS_PATH_FORBIDDEN',
        `[apsis-memory] Refusing redirected directory "${cur}" inside ${roleLabel}.`,
      )
    }
    cur = realCur
  }
  return cur
}

function writeAtomicExternalUtf8File(
  realDestRoot: string,
  relSegments: readonly string[],
  content: string,
): void {
  const dirSegments = relSegments.slice(0, -1)
  const fileName = relSegments[relSegments.length - 1]!
  const targetDir = ensureSafeExternalDirSegments(realDestRoot, dirSegments, 'export destination')
  const destFull = join(targetDir, fileName)

  const preCheck = assertContainedExternalPath(realDestRoot, relSegments, 'file', 'export destination')
  if (preCheck.exists && !preCheck.lstat?.isFile()) {
    throw makePathGuardError(
      'APSIS_PATH_INVALID',
      `[apsis-memory] Export target "${relSegments.join('/')}" is not a regular file.`,
    )
  }

  const nonce = randomBytes(4).toString('hex')
  const tmpPath = join(targetDir, `.${fileName}.${process.pid}.${nonce}.tmp`)
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' })
    // Re-check target leaf is still non-symlink right before rename
    assertContainedExternalPath(realDestRoot, relSegments, 'file', 'export destination')
    renameSyncWithRetry(tmpPath, destFull)
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // Never mask the primary write failure with temp cleanup errors
    }
    throw err
  }
}

function writeAtomicBinaryFile(targetPath: string, data: Buffer): void {
  const targetDir = dirname(targetPath)
  const fileName = basename(targetPath)
  const nonce = randomBytes(4).toString('hex')
  const tmpPath = join(targetDir, `.${fileName}.${process.pid}.${nonce}.tmp`)
  try {
    writeFileSync(tmpPath, data, { flag: 'wx' })
    renameSyncWithRetry(tmpPath, targetPath)
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // Never mask the primary failure
    }
    throw err
  }
}

function isSafeBundleMdFilename(fileName: string): boolean {
  if (!SAFE_BUNDLE_MD_FILENAME_RE.test(fileName)) return false
  if (ASCII_CONTROL_CHAR_RE.test(fileName)) return false
  if (isSyncConflictFilename(fileName)) return false
  if (hasWindowsTrailingDotOrSpaceSegment(fileName)) return false
  const stem = basename(fileName, extname(fileName))
  if (!stem || isWindowsReservedDeviceName(stem)) return false
  return true
}

function classifyAllowedAgentBundleRelPath(
  relPosix: string,
): 'atomic' | 'journal' | 'forgotten' | 'doc' | null {
  if (relPosix === 'CORE.md' || relPosix === 'HANDOFF.md') return 'doc'
  if (relPosix === '.forgotten.jsonl') return 'forgotten'
  const parts = relPosix.split('/')
  if (parts.length === 2) {
    const [dir, file] = parts
    if (!file || !isSafeBundleMdFilename(file)) return null
    if (dir === 'items') return 'atomic'
    if (dir === 'journal') return 'journal'
    if (dir === 'cognition' || dir === 'inbox') return 'doc'
    return null
  }
  if (parts.length === 3) {
    const [dir1, dir2, file] = parts
    if (!file || !isSafeBundleMdFilename(file)) return null
    if (dir1 === 'items' && dir2 === 'archive') return 'atomic'
    if (dir1 === 'cognition' && dir2 === 'relations') return 'doc'
    return null
  }
  return null
}

function classifyAllowedSharedBundleRelPath(relPosix: string): 'atomic' | 'forgotten' | null {
  if (relPosix === 'facts.md') return 'atomic'
  if (relPosix === '.forgotten.jsonl') return 'forgotten'
  return null
}

/**
 * Pure plain-text export (`shared/` + `agents/<agentId>/` including `.forgotten.jsonl` tombstones,
 * strictly excluding external `index.sqlite`, `.snapshots`, `.tmp`, and cloud conflict files).
 *
 * Fail-closed hardened:
 * - Validates `agentId` slug and external `destinationDir` (no relative/control/device/UNC/8.3/`~/.dsh`/overlap/symlinks);
 * - Refuses non-empty targets unless `options.overwrite === true` (`409 APSIS_MEMORY_EXPORT_TARGET_NOT_EMPTY`);
 * - Verifies every source dir & file via `resolveAllowedMemoryPath` and every destination dir & file against symlinks;
 * - Writes every exported file atomically via temp file + rename.
 */
export function exportMemoryBundle(
  topology: MemoryStorageTopology,
  agentId: string,
  destinationDir: string,
  options: ExportMemoryBundleOptions = {},
): ExportMemoryBundleResult {
  const safeAgentId = assertSafeAgentSlug(agentId)
  const agentPaths = topology.forAgent(safeAgentId)
  const destCheck = validateExternalBundlePath(topology, destinationDir, {
    mustExist: false,
    roleLabel: 'export destination',
  })

  if (destCheck.exists && options.overwrite !== true) {
    const existingEntries = readdirSync(destCheck.realPath)
    if (existingEntries.length > 0) {
      throw new ExportTargetNotEmptyError(destCheck.absPath)
    }
  }

  interface PlannedExportFile {
    readonly relPosix: string
    readonly relSegments: readonly string[]
    readonly content: string
  }

  const plannedFiles: PlannedExportFile[] = []
  let totalVisitedDirs = 0
  let totalScannedEntries = 0
  let totalPlannedBytes = 0

  const collectSourceTree = (
    scope: 'shared' | 'agent',
    allowedSubroot: string,
    srcRoot: string,
    destPrefixSegs: readonly string[],
    relParts: readonly string[],
    depth: number,
  ): void => {
    if (depth > MAX_BUNDLE_DIR_DEPTH) {
      throw new InvalidMemoryBundleError(
        `[apsis-memory] Source memory directory depth exceeds limit (${String(MAX_BUNDLE_DIR_DEPTH)}).`,
      )
    }
    totalVisitedDirs += 1
    if (totalVisitedDirs > MAX_BUNDLE_SCAN_DIRS) {
      throw new InvalidMemoryBundleError(
        `[apsis-memory] Source memory exceeds maximum directory count (${String(MAX_BUNDLE_SCAN_DIRS)}).`,
      )
    }
    const dirChecked = resolveAllowedMemoryPath(topology.memoryRootDir, allowedSubroot, srcRoot)
    if (!dirChecked.exists) return
    if (!dirChecked.lstat?.isDirectory()) {
      throw makePathGuardError(
        'APSIS_PATH_FORBIDDEN',
        `[apsis-memory] Expected directory at "${toPosixRelPath(topology.memoryRootDir, srcRoot)}".`,
      )
    }

    for (const entry of readdirSync(dirChecked.realPath, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue
      const srcFull = join(srcRoot, entry.name)
      const entryChecked = resolveAllowedMemoryPath(topology.memoryRootDir, allowedSubroot, srcFull)
      if (!entryChecked.exists || !entryChecked.lstat) continue

      if (entryChecked.lstat.isDirectory()) {
        collectSourceTree(
          scope,
          allowedSubroot,
          srcFull,
          [...destPrefixSegs, entry.name],
          [...relParts, entry.name],
          depth + 1,
        )
        continue
      }
      if (!entryChecked.lstat.isFile()) continue
      if (entry.name.endsWith('.tmp') || entry.name.endsWith('.sqlite') || isSyncConflictFilename(entry.name)) {
        continue
      }
      if (extname(entry.name).toLowerCase() !== '.md' && entry.name !== '.forgotten.jsonl') {
        continue
      }

      const scopedRelPosix = [...relParts, entry.name].join('/')
      const hint =
        scope === 'shared'
          ? classifyAllowedSharedBundleRelPath(scopedRelPosix)
          : classifyAllowedAgentBundleRelPath(scopedRelPosix)
      if (!hint) {
        continue
      }

      totalScannedEntries += 1
      if (totalScannedEntries > MAX_BUNDLE_FILE_COUNT) {
        throw new InvalidMemoryBundleError(
          `[apsis-memory] Source memory exceeds maximum exportable file count (${String(MAX_BUNDLE_FILE_COUNT)}).`,
        )
      }

      const relSegments = [...destPrefixSegs, entry.name]
      const relPosix = relSegments.join('/')
      if (entryChecked.lstat.size > MAX_BUNDLE_FILE_BYTES) {
        throw new InvalidMemoryBundleError(
          `[apsis-memory] Source memory file "${relPosix}" exceeds maximum size of ${String(MAX_BUNDLE_FILE_BYTES)} bytes.`,
        )
      }
      if (totalPlannedBytes + entryChecked.lstat.size > MAX_BUNDLE_TOTAL_BYTES) {
        throw new InvalidMemoryBundleError(
          `[apsis-memory] Source memory total payload exceeds maximum size of ${String(MAX_BUNDLE_TOTAL_BYTES)} bytes.`,
        )
      }

      const text = normalizeLf(readUtf8SyncWithRetry(entryChecked.realPath))
      const actualBytes = Buffer.byteLength(text, 'utf8')
      if (actualBytes > MAX_BUNDLE_FILE_BYTES) {
        throw new InvalidMemoryBundleError(
          `[apsis-memory] Source memory file "${relPosix}" exceeds maximum size of ${String(MAX_BUNDLE_FILE_BYTES)} bytes.`,
        )
      }
      totalPlannedBytes += actualBytes
      if (totalPlannedBytes > MAX_BUNDLE_TOTAL_BYTES) {
        throw new InvalidMemoryBundleError(
          `[apsis-memory] Source memory total payload exceeds maximum size of ${String(MAX_BUNDLE_TOTAL_BYTES)} bytes.`,
        )
      }

      plannedFiles.push({
        relPosix,
        relSegments,
        content: text,
      })
    }
  }

  // Collect & verify ALL source files (and symmetric transfer limits) before mutating the destination filesystem
  collectSourceTree('shared', topology.sharedDir, topology.sharedDir, ['shared'], [], 0)
  collectSourceTree(
    'agent',
    agentPaths.agentDir,
    agentPaths.agentDir,
    ['agents', agentPaths.agentId],
    [],
    0,
  )

  interface ExistingManagedExportFile {
    readonly relPosix: string
    readonly relSegments: readonly string[]
    readonly realPath: string
  }

  const staleManagedFilesToRemove: ExistingManagedExportFile[] = []

  const collectExistingManagedDestFiles = (
    realDestRoot: string,
    scope: 'shared' | 'agent',
    rootRelSegs: readonly string[],
  ): ExistingManagedExportFile[] => {
    const found: ExistingManagedExportFile[] = []
    let visitedDestDirs = 0

    const walk = (relParts: readonly string[], depth: number): void => {
      if (depth > MAX_BUNDLE_DIR_DEPTH) {
        throw new InvalidMemoryBundleError(
          `[apsis-memory] Export destination directory depth exceeds limit (${String(MAX_BUNDLE_DIR_DEPTH)}).`,
        )
      }
      visitedDestDirs += 1
      if (visitedDestDirs > MAX_BUNDLE_SCAN_DIRS) {
        throw new InvalidMemoryBundleError(
          `[apsis-memory] Export destination exceeds maximum directory count (${String(MAX_BUNDLE_SCAN_DIRS)}).`,
        )
      }
      const dirSegs = [...rootRelSegs, ...relParts]
      const dirCheck = assertContainedExternalPath(realDestRoot, dirSegs, 'any', 'export destination')
      if (!dirCheck.exists) return
      if (!dirCheck.lstat?.isDirectory()) {
        throw makePathGuardError(
          'APSIS_PATH_INVALID',
          `[apsis-memory] Expected directory at "${dirSegs.join('/')}" inside export destination.`,
        )
      }

      for (const entry of readdirSync(dirCheck.realPath, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) {
          throw makePathGuardError(
            'APSIS_PATH_FORBIDDEN',
            `[apsis-memory] Refusing symlink or junction at "${[...dirSegs, entry.name].join('/')}" inside export destination.`,
          )
        }
        if (SKIP_DIRS.has(entry.name)) continue
        const entrySegs = [...dirSegs, entry.name]
        const entryCheck = assertContainedExternalPath(realDestRoot, entrySegs, 'any', 'export destination')
        if (!entryCheck.exists || !entryCheck.lstat) continue
        if (entryCheck.lstat.isDirectory()) {
          walk([...relParts, entry.name], depth + 1)
          continue
        }
        if (!entryCheck.lstat.isFile()) continue
        const scopedRelPosix = [...relParts, entry.name].join('/')
        const hint =
          scope === 'shared'
            ? classifyAllowedSharedBundleRelPath(scopedRelPosix)
            : classifyAllowedAgentBundleRelPath(scopedRelPosix)
        if (hint !== null) {
          found.push({
            relPosix: entrySegs.join('/'),
            relSegments: entrySegs,
            realPath: entryCheck.realPath,
          })
        }
      }
    }

    walk([], 0)
    return found
  }

  // If destination already exists (overwrite: true), pre-verify every target path AND existing managed subtrees
  // (`shared/` + `agents/<agentId>/` ONLY — never touching sibling `agents/<otherAgentId>/`) before mutating!
  if (destCheck.exists) {
    for (const file of plannedFiles) {
      assertContainedExternalPath(destCheck.realPath, file.relSegments, 'file', 'export destination')
    }
    if (options.overwrite === true) {
      const plannedRelSet = new Set(plannedFiles.map(f => f.relPosix))
      const existingManaged = [
        ...collectExistingManagedDestFiles(destCheck.realPath, 'shared', ['shared']),
        ...collectExistingManagedDestFiles(destCheck.realPath, 'agent', [
          'agents',
          agentPaths.agentId,
        ]),
      ]
      for (const existing of existingManaged) {
        if (!plannedRelSet.has(existing.relPosix)) {
          staleManagedFilesToRemove.push(existing)
        }
      }
    }
  }

  // Safely create missing destination root segments (verifying each against symlinks/junctions)
  const realDestRoot = destCheck.exists
    ? destCheck.realPath
    : ensureSafeExternalDirSegments(
        destCheck.deepestExistingRealPath,
        destCheck.missingSegments,
        'export destination',
      )

  // Remove stale previously-exported managed files inside `dest/shared/` and `dest/agents/<agentId>/`
  // BEFORE writing the current export (strictly preserving sibling `dest/agents/<otherAgentId>/`).
  for (const stale of staleManagedFilesToRemove) {
    const verified = assertContainedExternalPath(
      realDestRoot,
      stale.relSegments,
      'file',
      'export destination',
    )
    if (verified.exists && verified.lstat?.isFile()) {
      rmSync(verified.realPath, { force: true })
    }
  }

  const exportedFiles: string[] = []
  for (const file of plannedFiles) {
    writeAtomicExternalUtf8File(realDestRoot, file.relSegments, file.content)
    exportedFiles.push(file.relPosix)
  }

  return {
    exportedFiles: exportedFiles.sort(),
    destinationDir: destCheck.absPath,
  }
}

const DEFAULT_AGENT_SCAFFOLD_HEADERS: Readonly<Record<string, string>> = {
  'CORE.md': '# Core Memory Snapshot',
  'HANDOFF.md': '# Multi-Session Handoff',
  'items/facts_and_prefs.md': '# Facts & Preferences',
  'items/experiences.md': '# Experiences',
  'items/observations.md': '# Pending Observations',
  'items/passersby.md': '# Passersby (Tier 2)',
  'cognition/self.md': '# Self Cognition',
  'cognition/worldview.md': '# Worldview & Craft',
  'inbox/growth_proposals.md': '# Growth Proposals',
  'inbox/quick_notes.md': '# Quick Inbox Notes',
}

const DEFAULT_SHARED_SCAFFOLD_HEADERS: Readonly<Record<string, string>> = {
  'facts.md': '# Shared Facts',
}

/**
 * Check whether ANY plaintext memory file that `clearPlaintextTreeForReplace` would delete
 * currently contains non-default data (covering `HANDOFF.md`, `CORE.md`, `inbox/*.md`,
 * `cognition/**\/*.md`, `items/**\/*.md`, `journal/*.md`, `.forgotten.jsonl`, and any other `.md`).
 */
function hasExistingPlaintextTreeData(
  memoryRootDir: string,
  allowedSubroot: string,
  rootDir: string,
  cas: CasFileStore,
  defaultScaffoldHeaders: Readonly<Record<string, string>>,
): boolean {
  const walk = (dir: string, depth: number): boolean => {
    if (depth > MAX_BUNDLE_DIR_DEPTH) {
      throw makePathGuardError(
        'APSIS_PATH_FORBIDDEN',
        `[apsis-memory] Memory inspection depth exceeded limit (${String(MAX_BUNDLE_DIR_DEPTH)}).`,
      )
    }
    const dirChecked = resolveAllowedMemoryPath(memoryRootDir, allowedSubroot, dir)
    if (!dirChecked.exists || !dirChecked.lstat?.isDirectory()) return false

    for (const entry of readdirSync(dirChecked.realPath, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue
      const full = join(dir, entry.name)
      const entryChecked = resolveAllowedMemoryPath(memoryRootDir, allowedSubroot, full)
      if (!entryChecked.exists || !entryChecked.lstat) continue

      if (entryChecked.lstat.isDirectory()) {
        if (walk(full, depth + 1)) return true
        continue
      }
      if (!entryChecked.lstat.isFile()) continue

      if (entry.name === '.forgotten.jsonl') {
        if (cas.read(entryChecked.realPath).content.trim().length > 0) {
          return true
        }
        continue
      }
      if (extname(entry.name).toLowerCase() !== '.md') continue

      const relPosix = toPosixRelPath(rootDir, full)
      const defaultHeader = defaultScaffoldHeaders[relPosix]
      if (defaultHeader === undefined) {
        // Non-scaffold file (e.g. journal/*.md, cognition/relations/*.md, items/archive/*.md, custom .md)
        return true
      }

      const trimmed = normalizeLf(cas.read(entryChecked.realPath).content).trim()
      if (trimmed.length > 0 && trimmed !== defaultHeader) {
        return true
      }
    }
    return false
  }

  return walk(rootDir, 0)
}

function hasNonEmptyAgentMemory(
  topology: MemoryStorageTopology,
  cas: CasFileStore,
  paths: AgentMemoryPaths,
): boolean {
  return hasExistingPlaintextTreeData(
    topology.memoryRootDir,
    paths.agentDir,
    paths.agentDir,
    cas,
    DEFAULT_AGENT_SCAFFOLD_HEADERS,
  )
}

function snapshotTreeBeforeImport(
  memoryRootDir: string,
  allowedSrcSubroot: string,
  srcDir: string,
  backupSnapshotsRoot: string,
  backupDestDir: string,
  depth = 0,
): number {
  if (depth > MAX_BUNDLE_DIR_DEPTH) {
    throw makePathGuardError(
      'APSIS_PATH_FORBIDDEN',
      `[apsis-memory] Pre-import snapshot depth exceeded limit (${String(MAX_BUNDLE_DIR_DEPTH)}).`,
    )
  }
  const srcChecked = resolveAllowedMemoryPath(memoryRootDir, allowedSrcSubroot, srcDir)
  if (!srcChecked.exists) return 0
  if (!srcChecked.lstat?.isDirectory()) {
    throw makePathGuardError(
      'APSIS_PATH_FORBIDDEN',
      `[apsis-memory] Refusing non-directory source during pre-import snapshot: "${toPosixRelPath(memoryRootDir, srcDir)}".`,
    )
  }

  let count = 0
  for (const entry of readdirSync(srcChecked.realPath, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const s = join(srcDir, entry.name)
    const d = join(backupDestDir, entry.name)
    const entryChecked = resolveAllowedMemoryPath(memoryRootDir, allowedSrcSubroot, s)
    if (!entryChecked.exists || !entryChecked.lstat) continue

    if (entryChecked.lstat.isDirectory()) {
      count += snapshotTreeBeforeImport(
        memoryRootDir,
        allowedSrcSubroot,
        s,
        backupSnapshotsRoot,
        d,
        depth + 1,
      )
    } else if (entryChecked.lstat.isFile() && !entry.name.endsWith('.tmp')) {
      const backupDirChecked = resolveAllowedMemoryPath(
        memoryRootDir,
        backupSnapshotsRoot,
        backupDestDir,
      )
      if (!backupDirChecked.exists) {
        mkdirSync(backupDestDir, { recursive: true })
        resolveAllowedMemoryPath(memoryRootDir, backupSnapshotsRoot, backupDestDir)
      }
      const backupFileChecked = resolveAllowedMemoryPath(memoryRootDir, backupSnapshotsRoot, d)
      if (backupFileChecked.exists && !backupFileChecked.lstat?.isFile()) {
        throw makePathGuardError(
          'APSIS_PATH_FORBIDDEN',
          `[apsis-memory] Refusing non-file pre-import backup target "${toPosixRelPath(memoryRootDir, d)}".`,
        )
      }
      writeAtomicBinaryFile(backupFileChecked.realPath, readFileSync(entryChecked.realPath))
      count += 1
    }
  }
  return count
}

function hasNonEmptySharedMemory(cas: CasFileStore, topology: MemoryStorageTopology): boolean {
  return hasExistingPlaintextTreeData(
    topology.memoryRootDir,
    topology.sharedDir,
    topology.sharedDir,
    cas,
    DEFAULT_SHARED_SCAFFOLD_HEADERS,
  )
}

function clearPlaintextTreeForReplace(
  memoryRootDir: string,
  allowedSubroot: string,
  dir: string,
  cas: CasFileStore,
  depth = 0,
): void {
  if (depth > MAX_BUNDLE_DIR_DEPTH) {
    throw makePathGuardError(
      'APSIS_PATH_FORBIDDEN',
      `[apsis-memory] Replace clear depth exceeded limit (${String(MAX_BUNDLE_DIR_DEPTH)}).`,
    )
  }
  const dirChecked = resolveAllowedMemoryPath(memoryRootDir, allowedSubroot, dir)
  if (!dirChecked.exists || !dirChecked.lstat?.isDirectory()) return
  for (const entry of readdirSync(dirChecked.realPath, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    const entryChecked = resolveAllowedMemoryPath(memoryRootDir, allowedSubroot, full)
    if (!entryChecked.exists || !entryChecked.lstat) continue
    if (entryChecked.lstat.isDirectory()) {
      clearPlaintextTreeForReplace(memoryRootDir, allowedSubroot, full, cas, depth + 1)
      continue
    }
    if (
      entryChecked.lstat.isFile() &&
      (extname(entry.name).toLowerCase() === '.md' || entry.name === '.forgotten.jsonl')
    ) {
      rmSync(entryChecked.realPath, { force: true })
      cas.forgetHash(full)
    }
  }
}

export function refreshDerivedBaselinesForAgent(
  paths: AgentMemoryPaths,
  cas: CasFileStore,
  overwriteExisting = false,
  memoryRootDir?: string,
): void {
  const rootDir = memoryRootDir ?? dirname(dirname(paths.agentDir))
  const derivedFiles = [paths.coreFile, paths.selfCognitionFile, paths.worldviewFile]
  const relationsChecked = resolveAllowedMemoryPath(rootDir, paths.agentDir, paths.relationsDir)
  if (relationsChecked.exists && relationsChecked.lstat?.isDirectory()) {
    for (const entry of readdirSync(relationsChecked.realPath, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      if (entry.isFile() && entry.name.endsWith('.md')) {
        derivedFiles.push(join(paths.relationsDir, entry.name))
      }
    }
  }
  for (const derivedFile of derivedFiles) {
    const checked = resolveAllowedMemoryPath(rootDir, paths.agentDir, derivedFile)
    if (!checked.exists || !checked.lstat?.isFile()) continue
    const rel = toPosixRelPath(paths.agentDir, derivedFile)
    const baselineTarget = join(paths.baselineDir, rel)
    const baselineChecked = resolveAllowedMemoryPath(rootDir, paths.baselineDir, baselineTarget)
    if (overwriteExisting || !baselineChecked.exists) {
      const cur = cas.read(checked.realPath)
      if (cur.exists) {
        cas.write(baselineChecked.realPath, cur.content)
      }
    }
  }
}

interface PlannedImportFile {
  readonly scope: 'agent' | 'shared'
  readonly srcRelSegments: readonly string[]
  readonly srcRealPath: string
  readonly destRelPosix: string
  readonly hint: 'atomic' | 'journal' | 'forgotten' | 'doc'
  readonly content: string
}

function assertSafeTargetMemorySubdirs(
  topology: MemoryStorageTopology,
  agentPaths: AgentMemoryPaths,
  includeShared: boolean,
): void {
  const agentTargetDirs = [
    agentPaths.agentDir,
    agentPaths.cognitionDir,
    agentPaths.relationsDir,
    agentPaths.itemsDir,
    agentPaths.archiveDir,
    agentPaths.journalDir,
    agentPaths.inboxDir,
    agentPaths.snapshotsDir,
    agentPaths.baselineDir,
    agentPaths.personaVersionsDir,
  ]
  for (const dir of agentTargetDirs) {
    const checked = resolveAllowedMemoryPath(topology.memoryRootDir, agentPaths.agentDir, dir)
    if (checked.exists && !checked.lstat?.isDirectory()) {
      throw makePathGuardError(
        'APSIS_PATH_FORBIDDEN',
        `[apsis-memory] Refusing non-directory memory path "${toPosixRelPath(topology.memoryRootDir, dir)}".`,
      )
    }
  }

  // `ensureAgentScaffold` also touches `sharedDir` / `shared/facts.md`, so validate `sharedDir`
  // unconditionally before scaffolding as well as when `includeShared` is explicitly opted in.
  const sharedDirChecked = resolveAllowedMemoryPath(
    topology.memoryRootDir,
    topology.sharedDir,
    topology.sharedDir,
  )
  if (sharedDirChecked.exists && !sharedDirChecked.lstat?.isDirectory()) {
    throw makePathGuardError(
      'APSIS_PATH_FORBIDDEN',
      `[apsis-memory] Refusing non-directory memory path "${toPosixRelPath(topology.memoryRootDir, topology.sharedDir)}".`,
    )
  }

  if (includeShared) {
    const sharedFactsChecked = resolveAllowedMemoryPath(
      topology.memoryRootDir,
      topology.sharedDir,
      topology.sharedFactsFile,
    )
    if (sharedFactsChecked.exists && !sharedFactsChecked.lstat?.isFile()) {
      throw makePathGuardError(
        'APSIS_PATH_FORBIDDEN',
        `[apsis-memory] Refusing non-file memory target "${toPosixRelPath(topology.memoryRootDir, topology.sharedFactsFile)}".`,
      )
    }
  }
}

function collectForgottenItemIds(
  memoryRootDir: string,
  allowedSubroot: string,
  localForgottenFile: string,
  cas: CasFileStore,
  incomingPlannedFiles: readonly PlannedImportFile[],
): {
  readonly combinedIds: Set<string>
  readonly incomingIds: Set<string>
} {
  const combinedIds = new Set<string>()
  const incomingIds = new Set<string>()

  const localChecked = resolveAllowedMemoryPath(memoryRootDir, allowedSubroot, localForgottenFile)
  if (localChecked.exists && localChecked.lstat?.isFile()) {
    for (const entry of readAgentTombstones(cas, localChecked.realPath)) {
      if (entry.itemId) combinedIds.add(entry.itemId)
    }
  }

  for (const planned of incomingPlannedFiles) {
    if (planned.hint !== 'forgotten') continue
    for (const entry of parseForgottenJsonl(planned.content)) {
      if (entry.itemId) {
        combinedIds.add(entry.itemId)
        incomingIds.add(entry.itemId)
      }
    }
  }

  return { combinedIds, incomingIds }
}

function stripForgottenItemsFromAtomicFile(
  memoryRootDir: string,
  allowedSubroot: string,
  filePath: string,
  cas: CasFileStore,
  forgottenIds: ReadonlySet<string>,
  todayDate: string,
): void {
  if (forgottenIds.size === 0) return
  const checked = resolveAllowedMemoryPath(memoryRootDir, allowedSubroot, filePath)
  if (!checked.exists || !checked.lstat?.isFile()) return
  const existing = cas.read(filePath)
  const relPosix = toPosixRelPath(memoryRootDir, filePath)
  const normalized = normalizeUntaggedBullets(parseAtomicDocument(existing.content), {
    defaultDate: todayDate,
    defaultSrc: 'manual',
    fileSeed: relPosix,
  })
  const filteredNodes = normalized.doc.nodes.filter(
    node => !(node.kind === 'atomic' && forgottenIds.has(node.item.id)),
  )
  if (filteredNodes.length === normalized.doc.nodes.length) return
  cas.write(
    filePath,
    serializeAtomicDocument({
      nodes: filteredNodes,
      trailingNewline: normalized.doc.trailingNewline,
    }),
    existing.sha256,
  )
}

/**
 * Safe zero-Token isomorphic import (`P1-9`):
 * - Validates slugs (`agentId` AND `options.sourceAgentId`), external path guards, overlap, symlinks,
 *   relative-path allowlist, directory/file/byte/depth bounds, and eagerly pre-reads all allowlisted
 *   source file contents into memory BEFORE any scaffold, backup, clear, or write;
 * - Verifies target agent/shared directory containment BEFORE calling `ensureAgentScaffold`;
 * - Refuses silent overwrite when target agent already holds memories unless `mode: 'merge' | 'replace'` is given;
 * - Protects `shared/` unless `includeShared: true` is explicitly opted in;
 * - Automatically snapshots existing files into `agents/<agentId>/.snapshots/pre-import-<ts>/` before writing,
 *   attaching `snapshotDir` onto any post-snapshot error for caller recovery;
 * - Enforces forgotten tombstones and preserves handwritten un-ID'd bullet items in `merge` mode;
 * - Refuses arbitrary directory guessing on multi-agent bundles.
 */
export function importIsomorphicBundle(
  topology: MemoryStorageTopology,
  cas: CasFileStore,
  sourceBundleDir: string,
  agentId: string,
  options: ImportIsomorphicOptions = {},
): ImportIsomorphicResult {
  const safeAgentId = assertSafeAgentSlug(agentId)
  const safeSourceAgentId =
    options.sourceAgentId !== undefined ? assertSafeAgentSlug(options.sourceAgentId) : undefined

  const srcCheck = validateExternalBundlePath(topology, sourceBundleDir, {
    mustExist: true,
    roleLabel: 'source bundle directory',
  })
  const realSrcRoot = srcCheck.realPath
  const includeShared = options.includeShared ?? false

  // 1. Validate & resolve source agent directory inside bundle BEFORE touching any live memory files
  let totalVisitedDirs = 0
  let srcAgentRelSegments: readonly string[] | null = null
  const agentsDirCheck = assertContainedExternalPath(
    realSrcRoot,
    ['agents'],
    'any',
    'source bundle',
  )
  if (agentsDirCheck.exists && !agentsDirCheck.lstat?.isDirectory()) {
    throw new InvalidMemoryBundleError(
      `[apsis-memory] Source bundle entry "agents" must be a directory.`,
    )
  }

  if (safeSourceAgentId !== undefined) {
    if (!agentsDirCheck.exists) {
      throw new InvalidMemoryBundleError(
        `[apsis-memory] Source bundle does not contain "agents/${safeSourceAgentId}".`,
      )
    }
    const explicitCandidate = assertContainedExternalPath(
      realSrcRoot,
      ['agents', safeSourceAgentId],
      'any',
      'source bundle',
    )
    if (!explicitCandidate.exists || !explicitCandidate.lstat?.isDirectory()) {
      throw new InvalidMemoryBundleError(
        `[apsis-memory] Requested sourceAgentId "${safeSourceAgentId}" was not found in bundle.`,
      )
    }
    srcAgentRelSegments = ['agents', safeSourceAgentId]
  } else if (agentsDirCheck.exists) {
    const directCandidate = assertContainedExternalPath(
      realSrcRoot,
      ['agents', safeAgentId],
      'any',
      'source bundle',
    )
    if (directCandidate.exists && directCandidate.lstat?.isDirectory()) {
      srcAgentRelSegments = ['agents', safeAgentId]
    } else if (directCandidate.exists && !directCandidate.lstat?.isDirectory()) {
      throw new InvalidMemoryBundleError(
        `[apsis-memory] Source bundle entry "agents/${safeAgentId}" must be a directory.`,
      )
    } else {
      const subdirs: string[] = []
      for (const entry of readdirSync(agentsDirCheck.realPath, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) {
          throw makePathGuardError(
            'APSIS_PATH_FORBIDDEN',
            `[apsis-memory] Refusing symlinked agent directory "agents/${entry.name}" inside source bundle.`,
          )
        }
        if (SKIP_DIRS.has(entry.name)) continue
        totalVisitedDirs += 1
        if (totalVisitedDirs > MAX_BUNDLE_SCAN_DIRS) {
          throw new InvalidMemoryBundleError(
            `[apsis-memory] Source bundle exceeds maximum directory count (${String(MAX_BUNDLE_SCAN_DIRS)}).`,
          )
        }
        const childCheck = assertContainedExternalPath(
          realSrcRoot,
          ['agents', entry.name],
          'any',
          'source bundle',
        )
        if (childCheck.exists && childCheck.lstat?.isDirectory()) {
          try {
            assertSafeAgentSlug(entry.name)
            subdirs.push(entry.name)
          } catch {
            // Skip non-slug junk directories (e.g. __MACOSX) so they never pollute agent selection
          }
        }
      }
      subdirs.sort()
      if (subdirs.length === 1) {
        srcAgentRelSegments = ['agents', subdirs[0]!]
      } else if (subdirs.length > 1) {
        throw new AmbiguousBundleAgentError(safeAgentId, subdirs)
      }
    }
  }

  // 2. Validate, scan & eagerly pre-load allowlisted files under `agents/<slug>/` and (if opted in) `shared/`
  const plannedAgentFiles: PlannedImportFile[] = []
  const plannedSharedFiles: PlannedImportFile[] = []
  let totalScannedEntries = 0
  let totalPlannedBytes = 0

  const scanBundleSubtree = (
    scope: 'agent' | 'shared',
    rootRelSegs: readonly string[],
    relParts: readonly string[],
    depth: number,
  ): void => {
    if (depth > MAX_BUNDLE_DIR_DEPTH) {
      throw new InvalidMemoryBundleError(
        `[apsis-memory] Source bundle directory depth exceeds limit (${String(MAX_BUNDLE_DIR_DEPTH)}).`,
      )
    }
    totalVisitedDirs += 1
    if (totalVisitedDirs > MAX_BUNDLE_SCAN_DIRS) {
      throw new InvalidMemoryBundleError(
        `[apsis-memory] Source bundle exceeds maximum directory count (${String(MAX_BUNDLE_SCAN_DIRS)}).`,
      )
    }
    const dirSegs = [...rootRelSegs, ...relParts]
    const dirCheck = assertContainedExternalPath(realSrcRoot, dirSegs, 'dir', 'source bundle')
    if (!dirCheck.exists) return

    for (const entry of readdirSync(dirCheck.realPath, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        throw makePathGuardError(
          'APSIS_PATH_FORBIDDEN',
          `[apsis-memory] Refusing symlink or junction "${[...dirSegs, entry.name].join('/')}" inside source bundle.`,
        )
      }
      if (SKIP_DIRS.has(entry.name)) continue

      const entrySegs = [...dirSegs, entry.name]
      const entryCheck = assertContainedExternalPath(realSrcRoot, entrySegs, 'any', 'source bundle')
      if (!entryCheck.exists || !entryCheck.lstat) continue

      if (entryCheck.lstat.isDirectory()) {
        scanBundleSubtree(scope, rootRelSegs, [...relParts, entry.name], depth + 1)
        continue
      }
      if (!entryCheck.lstat.isFile()) continue

      totalScannedEntries += 1
      if (totalScannedEntries > MAX_BUNDLE_FILE_COUNT) {
        throw new InvalidMemoryBundleError(
          `[apsis-memory] Source bundle exceeds maximum file count (${String(MAX_BUNDLE_FILE_COUNT)}).`,
        )
      }

      const relPosix = [...relParts, entry.name].join('/')
      const hint =
        scope === 'shared'
          ? classifyAllowedSharedBundleRelPath(relPosix)
          : classifyAllowedAgentBundleRelPath(relPosix)
      if (!hint) {
        // Strictly ignore non-allowlisted files (e.g. README, .DS_Store, conflict copies, arbitrary subdirs)
        continue
      }

      if (entryCheck.lstat.size > MAX_BUNDLE_FILE_BYTES) {
        throw new InvalidMemoryBundleError(
          `[apsis-memory] Bundle file "${entrySegs.join('/')}" exceeds maximum size of ${String(MAX_BUNDLE_FILE_BYTES)} bytes.`,
        )
      }
      if (totalPlannedBytes + entryCheck.lstat.size > MAX_BUNDLE_TOTAL_BYTES) {
        throw new InvalidMemoryBundleError(
          `[apsis-memory] Source bundle total payload exceeds maximum size of ${String(MAX_BUNDLE_TOTAL_BYTES)} bytes.`,
        )
      }

      // Eagerly read every allowlisted file into memory during pre-flight BEFORE mutating live files (`P1-02`)
      const rawText = readUtf8SyncWithRetry(entryCheck.realPath)
      const actualBytes = Buffer.byteLength(rawText, 'utf8')
      if (actualBytes > MAX_BUNDLE_FILE_BYTES) {
        throw new InvalidMemoryBundleError(
          `[apsis-memory] Bundle file "${entrySegs.join('/')}" exceeds maximum size of ${String(MAX_BUNDLE_FILE_BYTES)} bytes.`,
        )
      }
      totalPlannedBytes += Math.max(entryCheck.lstat.size, actualBytes)
      if (totalPlannedBytes > MAX_BUNDLE_TOTAL_BYTES) {
        throw new InvalidMemoryBundleError(
          `[apsis-memory] Source bundle total payload exceeds maximum size of ${String(MAX_BUNDLE_TOTAL_BYTES)} bytes.`,
        )
      }

      const targetList = scope === 'shared' ? plannedSharedFiles : plannedAgentFiles
      targetList.push({
        scope,
        srcRelSegments: entrySegs,
        srcRealPath: entryCheck.realPath,
        destRelPosix: relPosix,
        hint,
        content: normalizeLf(rawText),
      })
    }
  }

  if (includeShared) {
    const sharedCheck = assertContainedExternalPath(
      realSrcRoot,
      ['shared'],
      'any',
      'source bundle',
    )
    if (sharedCheck.exists) {
      if (!sharedCheck.lstat?.isDirectory()) {
        throw new InvalidMemoryBundleError(
          `[apsis-memory] Source bundle entry "shared" must be a directory.`,
        )
      }
      scanBundleSubtree('shared', ['shared'], [], 0)
    }
  }

  if (srcAgentRelSegments) {
    scanBundleSubtree('agent', srcAgentRelSegments, [], 0)
  }

  if (safeSourceAgentId !== undefined && plannedAgentFiles.length === 0) {
    throw new InvalidMemoryBundleError(
      `[apsis-memory] Requested sourceAgentId "${safeSourceAgentId}" contains no valid importable memory files.`,
    )
  }

  if (plannedAgentFiles.length + plannedSharedFiles.length === 0) {
    throw new InvalidMemoryBundleError(
      `[apsis-memory] Source bundle "${srcCheck.absPath}" contains no valid importable memory files.`,
    )
  }

  // 3. Validate target agent & shared directory containment BEFORE touching scaffold, backup, or live files (`P1-03`)
  const previewAgentPaths = topology.forAgent(safeAgentId)
  assertSafeTargetMemorySubdirs(topology, previewAgentPaths, includeShared)
  for (const item of [...plannedSharedFiles, ...plannedAgentFiles]) {
    const allowedDestSubroot =
      item.scope === 'shared' ? topology.sharedDir : previewAgentPaths.agentDir
    const destFull = join(allowedDestSubroot, ...item.destRelPosix.split('/'))
    const destChecked = resolveAllowedMemoryPath(topology.memoryRootDir, allowedDestSubroot, destFull)
    if (destChecked.exists && !destChecked.lstat?.isFile()) {
      throw makePathGuardError(
        'APSIS_PATH_FORBIDDEN',
        `[apsis-memory] Refusing non-file memory target "${toPosixRelPath(topology.memoryRootDir, destFull)}".`,
      )
    }
  }

  // 4. Check live target non-empty conflict BEFORE creating any scaffold, backup, or mutations (`P1-01`)
  const targetNonEmpty =
    plannedAgentFiles.length > 0 && hasNonEmptyAgentMemory(topology, cas, previewAgentPaths)
  const sharedNonEmpty =
    includeShared && plannedSharedFiles.length > 0 && hasNonEmptySharedMemory(cas, topology)

  if ((targetNonEmpty || sharedNonEmpty) && !options.mode) {
    throw new ImportTargetNotEmptyError(targetNonEmpty ? previewAgentPaths.agentId : 'shared')
  }

  const modeUsed: 'merge' | 'replace' = options.mode ?? 'replace'
  const agentPaths = topology.ensureAgentScaffold(safeAgentId)

  // 5. Create pre-import backup snapshot whenever target has existing content or shared files will be imported
  let snapshotDir: string | null = null
  if (targetNonEmpty || (includeShared && plannedSharedFiles.length > 0)) {
    const stamp = `${String(Date.now())}-${randomBytes(2).toString('hex')}`
    const candidateSnap = join(agentPaths.snapshotsDir, `pre-import-${stamp}`)
    let backedUp = 0
    if (plannedAgentFiles.length > 0) {
      backedUp += snapshotTreeBeforeImport(
        topology.memoryRootDir,
        agentPaths.agentDir,
        agentPaths.agentDir,
        agentPaths.snapshotsDir,
        join(candidateSnap, 'agent'),
      )
    }
    if (includeShared && plannedSharedFiles.length > 0) {
      backedUp += snapshotTreeBeforeImport(
        topology.memoryRootDir,
        topology.sharedDir,
        topology.sharedDir,
        agentPaths.snapshotsDir,
        join(candidateSnap, 'shared'),
      )
    }
    if (backedUp > 0) {
      snapshotDir = candidateSnap
    }
  }

  // Precompute combined local + incoming forgotten tombstones for merge mode (`P1-05`)
  const todayDate = computeJournalDate()
  const agentForgotten =
    modeUsed === 'merge'
      ? collectForgottenItemIds(
          topology.memoryRootDir,
          agentPaths.agentDir,
          agentPaths.forgottenFile,
          cas,
          plannedAgentFiles,
        )
      : { combinedIds: new Set<string>(), incomingIds: new Set<string>() }
  const sharedForgotten =
    modeUsed === 'merge' && includeShared
      ? collectForgottenItemIds(
          topology.memoryRootDir,
          topology.sharedDir,
          topology.sharedForgottenFile,
          cas,
          plannedSharedFiles,
        )
      : { combinedIds: new Set<string>(), incomingIds: new Set<string>() }

  const importedFiles: string[] = []
  const rewrittenAgentRelPaths = new Set<string>()
  const rewrittenSharedRelPaths = new Set<string>()

  const applyPlannedFile = (item: PlannedImportFile): void => {
    const allowedDestSubroot = item.scope === 'shared' ? topology.sharedDir : agentPaths.agentDir
    const destFull = join(allowedDestSubroot, ...item.destRelPosix.split('/'))
    const destRelFromMemRoot = toPosixRelPath(topology.memoryRootDir, destFull)

    // Verify destination containment & non-symlink status inside live memory root
    const destChecked = resolveAllowedMemoryPath(topology.memoryRootDir, allowedDestSubroot, destFull)
    if (destChecked.exists && !destChecked.lstat?.isFile()) {
      throw makePathGuardError(
        'APSIS_PATH_FORBIDDEN',
        `[apsis-memory] Refusing non-file memory target "${destRelFromMemRoot}".`,
      )
    }

    const incoming = item.content
    if (modeUsed === 'replace') {
      cas.write(destFull, incoming)
      importedFiles.push(destRelFromMemRoot)
      return
    }

    // Merge mode: atomic files ALWAYS normalize handwritten untagged bullets (`P1-06`)
    // and filter forgotten tombstones (`P1-05`), even when the destination file does not yet exist!
    if (item.hint === 'atomic') {
      const forgottenIds =
        item.scope === 'shared' ? sharedForgotten.combinedIds : agentForgotten.combinedIds
      const normalizedIncoming = normalizeUntaggedBullets(parseAtomicDocument(incoming), {
        defaultDate: todayDate,
        defaultSrc: 'manual',
        fileSeed: destRelFromMemRoot,
      })

      if (!destChecked.exists) {
        const filteredDoc: AtomicMarkdownDocument = {
          nodes: normalizedIncoming.doc.nodes.filter(
            n => !(n.kind === 'atomic' && forgottenIds.has(n.item.id)),
          ),
          trailingNewline: normalizedIncoming.doc.trailingNewline,
        }
        cas.write(destFull, serializeAtomicDocument(filteredDoc))
      } else {
        const existing = cas.read(destFull)
        const normalizedExisting = normalizeUntaggedBullets(parseAtomicDocument(existing.content), {
          defaultDate: todayDate,
          defaultSrc: 'manual',
          fileSeed: destRelFromMemRoot,
        })
        const cleanedExistingDoc: AtomicMarkdownDocument = {
          nodes: normalizedExisting.doc.nodes.filter(
            n => !(n.kind === 'atomic' && forgottenIds.has(n.item.id)),
          ),
          trailingNewline: normalizedExisting.doc.trailingNewline,
        }
        const incomingItems = extractAtomicItems(normalizedIncoming.doc, {
          includeInvalidated: true,
        }).filter(it => !forgottenIds.has(it.id))
        const mergedDoc = appendAtomicItems(cleanedExistingDoc, incomingItems)
        cas.write(destFull, serializeAtomicDocument(mergedDoc), existing.sha256)
      }

      importedFiles.push(destRelFromMemRoot)
      if (item.scope === 'shared') {
        rewrittenSharedRelPaths.add(item.destRelPosix)
      } else {
        rewrittenAgentRelPaths.add(item.destRelPosix)
      }
      return
    }

    if (!destChecked.exists) {
      cas.write(destFull, incoming)
      importedFiles.push(destRelFromMemRoot)
      return
    }

    const existing = cas.read(destFull)
    if (item.hint === 'forgotten') {
      const lines = new Set([
        ...existing.content.split('\n').map(l => l.trim()).filter(Boolean),
        ...incoming.split('\n').map(l => l.trim()).filter(Boolean),
      ])
      cas.write(destFull, lines.size > 0 ? `${[...lines].join('\n')}\n` : '', existing.sha256)
      importedFiles.push(destRelFromMemRoot)
    } else if (item.hint === 'journal') {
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
      importedFiles.push(destRelFromMemRoot)
    } else {
      // Derived/handoff docs in merge mode: only populate if existing file only had its empty header.
      // Do NOT record skipped existing non-empty docs in `importedFiles`.
      const stripped = existing.content.replace(/^#.*$/gm, '').trim()
      if (stripped.length === 0) {
        cas.write(destFull, incoming, existing.sha256)
        importedFiles.push(destRelFromMemRoot)
      }
    }
  }

  // 6. Apply pre-loaded shared & agent imports (if any write fails post-snapshot, attach `snapshotDir` for recovery)
  try {
    if (includeShared && plannedSharedFiles.length > 0) {
      if (modeUsed === 'replace') {
        clearPlaintextTreeForReplace(
          topology.memoryRootDir,
          topology.sharedDir,
          topology.sharedDir,
          cas,
        )
      }
      for (const item of plannedSharedFiles) {
        applyPlannedFile(item)
      }
      if (
        modeUsed === 'merge' &&
        sharedForgotten.incomingIds.size > 0 &&
        !rewrittenSharedRelPaths.has('facts.md')
      ) {
        stripForgottenItemsFromAtomicFile(
          topology.memoryRootDir,
          topology.sharedDir,
          topology.sharedFactsFile,
          cas,
          sharedForgotten.incomingIds,
          todayDate,
        )
      }
    }

    if (plannedAgentFiles.length > 0) {
      if (modeUsed === 'replace') {
        clearPlaintextTreeForReplace(
          topology.memoryRootDir,
          agentPaths.agentDir,
          agentPaths.agentDir,
          cas,
        )
      }
      for (const item of plannedAgentFiles) {
        applyPlannedFile(item)
      }
      if (modeUsed === 'merge' && agentForgotten.incomingIds.size > 0) {
        for (const itemsSubdir of [agentPaths.itemsDir, agentPaths.archiveDir]) {
          const dirChecked = resolveAllowedMemoryPath(
            topology.memoryRootDir,
            agentPaths.agentDir,
            itemsSubdir,
          )
          if (!dirChecked.exists || !dirChecked.lstat?.isDirectory()) continue
          for (const entry of readdirSync(dirChecked.realPath, { withFileTypes: true })) {
            if (!entry.isFile() || !isSafeBundleMdFilename(entry.name)) continue
            const full = join(itemsSubdir, entry.name)
            const relFromAgent = toPosixRelPath(agentPaths.agentDir, full)
            if (rewrittenAgentRelPaths.has(relFromAgent)) continue
            stripForgottenItemsFromAtomicFile(
              topology.memoryRootDir,
              agentPaths.agentDir,
              full,
              cas,
              agentForgotten.incomingIds,
              todayDate,
            )
          }
        }
      }
    }

    // 7. Re-seed any standard empty headers omitted by the bundle and sync derived baselines
    topology.ensureAgentScaffold(agentPaths.agentId)
    refreshDerivedBaselinesForAgent(agentPaths, cas, true, topology.memoryRootDir)
  } catch (err) {
    if (snapshotDir !== null && err && typeof err === 'object') {
      ;(err as { snapshotDir?: string }).snapshotDir = snapshotDir
    }
    throw err
  }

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
