import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, type Stats } from 'node:fs'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { isWindowsReservedDeviceName } from '@apsis-ai/core-infra'
import { dshHomePath, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type { AtomicItemCategory } from './types.js'

const AGENT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

/**
 * Cloud sync conflict filename patterns (OneDrive, Nutstore/坚果云, Dropbox, iCloud, Syncthing).
 */
const SYNC_CONFLICT_PATTERNS: readonly RegExp[] = [
  /\(\d+\)\.md$/i,
  /\.conflict(?:ed)?(?:[-_.].*)?\.md$/i,
  /conflicted copy/i,
  /sync-conflict-/i,
  /[-_.\s]冲突[-_.\s]/u,
  /^~\$.*\.md$/i,
]

export function assertSafeAgentSlug(agentId: string): string {
  const trimmed = agentId.trim()
  if (!AGENT_SLUG_RE.test(trimmed) || isWindowsReservedDeviceName(trimmed)) {
    throw Object.assign(
      new Error(
        `[apsis-memory] Invalid agent_id slug "${agentId}". Must match /^[a-z0-9][a-z0-9_-]{0,63}$/ and not be a Windows reserved device name.`,
      ),
      { statusCode: 400, code: 'APSIS_MEMORY_BAD_REQUEST' },
    )
  }
  return trimmed
}

export function isSyncConflictFilename(fileName: string): boolean {
  return SYNC_CONFLICT_PATTERNS.some(re => re.test(fileName))
}

export function toPosixRelPath(rootDir: string, targetPath: string): string {
  const rel = relative(rootDir, targetPath)
  return sep === '/' ? rel : rel.split(sep).join(posix.sep)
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

function nativeRealpath(targetPath: string): string {
  const raw =
    typeof realpathSync.native === 'function'
      ? realpathSync.native(targetPath)
      : realpathSync(targetPath)
  return stripNativeExtendedPathPrefix(raw)
}

function isParentTraversalRelPath(rel: string): boolean {
  if (rel === '..') return true
  if (process.platform === 'win32') {
    return rel.startsWith('..\\') || rel.startsWith('../')
  }
  return rel.startsWith('../')
}

function splitNativePathSegments(relPath: string): string[] {
  if (!relPath) return []
  return (process.platform === 'win32' ? relPath.split(/[\\/]+/) : relPath.split(/\/+/)).filter(
    Boolean,
  )
}

function isStrictSubpathOrSamePath(parentPath: string, candidatePath: string): boolean {
  const isWin = process.platform === 'win32'
  const p = isWin ? resolve(parentPath).toLowerCase() : resolve(parentPath)
  const c = isWin ? resolve(candidatePath).toLowerCase() : resolve(candidatePath)
  if (p === c) return true
  const rel = relative(p, c)
  return rel.length > 0 && !isParentTraversalRelPath(rel) && !isAbsolute(rel)
}

function sameCanonicalPath(a: string, b: string): boolean {
  const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin'
  const na = resolve(a)
  const nb = resolve(b)
  return caseInsensitive ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

function memoryPathPermissionError(message: string): Error {
  return Object.assign(new Error(message), {
    statusCode: 403,
    code: 'APSIS_MEMORY_PERMISSION_DENIED',
  })
}

export interface AllowedMemoryPathResult {
  readonly absPath: string
  readonly realPath: string
  readonly exists: boolean
  readonly lstat: Stats | null
}

/**
 * Strictly validate that `targetPath` lies within `allowedSubrootDir` (which itself lies within `rootDir`),
 * resolving `realpath` of the trusted `rootDir` AND inspecting EVERY existing path component below `rootDir`
 * via `lstatSync` + `realpathSync.native` so symlinks, Windows directory junctions, or reparse points anywhere
 * in the ancestor chain or leaf target are unconditionally refused with `403 APSIS_MEMORY_PERMISSION_DENIED`.
 */
export function resolveAllowedMemoryPath(
  rootDir: string,
  allowedSubrootDir: string,
  targetPath: string,
): AllowedMemoryPathResult {
  if (!rootDir || !allowedSubrootDir || !targetPath || targetPath.includes('\0')) {
    throw memoryPathPermissionError('[apsis-memory] Refusing empty or NUL-containing memory path.')
  }

  const lexRoot = resolve(rootDir)
  const lexSubroot = resolve(allowedSubrootDir)
  const lexTarget = resolve(targetPath)

  if (!isStrictSubpathOrSamePath(lexRoot, lexSubroot)) {
    throw memoryPathPermissionError(
      `[apsis-memory] Allowed subroot "${allowedSubrootDir}" escapes memory root "${rootDir}".`,
    )
  }
  if (!isStrictSubpathOrSamePath(lexSubroot, lexTarget)) {
    throw memoryPathPermissionError(
      `[apsis-memory] Target path "${targetPath}" escapes allowed memory subtree "${allowedSubrootDir}".`,
    )
  }

  let realRoot: string
  try {
    realRoot = nativeRealpath(lexRoot)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return {
        absPath: lexTarget,
        realPath: lexTarget,
        exists: false,
        lstat: null,
      }
    }
    throw err
  }

  const relSubroot = relative(lexRoot, lexSubroot)
  const subrootSegments = splitNativePathSegments(relSubroot)
  const expectedRealSubroot =
    subrootSegments.length > 0 ? join(realRoot, ...subrootSegments) : realRoot

  const relTarget = relative(lexRoot, lexTarget)
  const targetSegments = splitNativePathSegments(relTarget)

  if (targetSegments.length === 0) {
    const rootLst = lstatSync(realRoot)
    return {
      absPath: lexTarget,
      realPath: realRoot,
      exists: true,
      lstat: rootLst,
    }
  }

  let cur = realRoot
  let finalLstat: Stats | null = null
  let finalRealPath = join(realRoot, ...targetSegments)

  for (let i = 0; i < targetSegments.length; i += 1) {
    const seg = targetSegments[i]!
    cur = join(cur, seg)
    let lst: Stats
    try {
      lst = lstatSync(cur)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return {
          absPath: lexTarget,
          realPath: join(realRoot, ...targetSegments),
          exists: false,
          lstat: null,
        }
      }
      throw err
    }

    if (lst.isSymbolicLink()) {
      throw memoryPathPermissionError(
        `[apsis-memory] Refusing symlink or junction at "${toPosixRelPath(realRoot, cur)}" inside memory root.`,
      )
    }

    let realCur: string
    try {
      realCur = nativeRealpath(cur)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT') {
        return {
          absPath: lexTarget,
          realPath: join(realRoot, ...targetSegments),
          exists: false,
          lstat: null,
        }
      }
      throw err
    }

    if (!isStrictSubpathOrSamePath(realRoot, realCur)) {
      throw memoryPathPermissionError(
        `[apsis-memory] Canonical path "${realCur}" escapes trusted memory root.`,
      )
    }
    if (i + 1 >= subrootSegments.length && !isStrictSubpathOrSamePath(expectedRealSubroot, realCur)) {
      throw memoryPathPermissionError(
        `[apsis-memory] Canonical path "${realCur}" escapes allowed memory subtree.`,
      )
    }
    if (!sameCanonicalPath(realCur, cur)) {
      throw memoryPathPermissionError(
        `[apsis-memory] Refusing redirected or reparse-point memory path "${toPosixRelPath(realRoot, cur)}".`,
      )
    }

    finalLstat = lst
    finalRealPath = realCur
  }

  return {
    absPath: lexTarget,
    realPath: finalRealPath,
    exists: true,
    lstat: finalLstat,
  }
}

export interface StorageRootContainmentSpec {
  readonly trustBaseDir?: string
  readonly pinnedRealRoot?: string | null
}

/**
 * Verify that a storage root directory itself (`memory/`, `cache/memory-index/`, or custom configured root)
 * is NOT a symlink / Windows junction / redirected reparse point:
 * - When `trustBaseDir` (e.g. `$DSH_HOME`) is supplied and contains `rootDir`, every path segment from
 *   `realpath(trustBaseDir)` down to `rootDir` is checked via `lstatSync` + `realpathSync.native`.
 * - When `pinnedRealRoot` is supplied (explicit custom root), `rootDir` must not be a symlink and its
 *   current `realpath` must match the pinned physical directory recorded at initialization.
 */
export function assertStorageRootUnredirected(
  rootDir: string,
  spec?: StorageRootContainmentSpec,
): void {
  const lexRoot = resolve(rootDir)
  let rootLstat: Stats
  try {
    rootLstat = lstatSync(lexRoot)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      // Even if the final leaf does not exist yet, verify existing ancestors below trustBaseDir.
      if (spec?.trustBaseDir && isStrictSubpathOrSamePath(spec.trustBaseDir, lexRoot)) {
        const checked = resolveAllowedMemoryPath(spec.trustBaseDir, spec.trustBaseDir, lexRoot)
        if (checked.exists && checked.lstat?.isSymbolicLink()) {
          throw memoryPathPermissionError(
            `[apsis-memory] Refusing symlinked storage root "${rootDir}".`,
          )
        }
      }
      return
    }
    throw err
  }

  if (rootLstat.isSymbolicLink()) {
    throw memoryPathPermissionError(
      `[apsis-memory] Refusing symlink or junction at storage root "${rootDir}".`,
    )
  }
  if (!rootLstat.isDirectory()) {
    throw memoryPathPermissionError(
      `[apsis-memory] Storage root "${rootDir}" is not a directory.`,
    )
  }

  if (spec?.trustBaseDir && isStrictSubpathOrSamePath(spec.trustBaseDir, lexRoot)) {
    resolveAllowedMemoryPath(spec.trustBaseDir, spec.trustBaseDir, lexRoot)
  }

  if (spec?.pinnedRealRoot) {
    const currentReal = nativeRealpath(lexRoot)
    if (!sameCanonicalPath(currentReal, spec.pinnedRealRoot)) {
      throw memoryPathPermissionError(
        `[apsis-memory] Storage root "${rootDir}" physical identity changed ("${currentReal}" !== "${spec.pinnedRealRoot}"); refusing purge.`,
      )
    }
  }
}

/**
 * Recursively verify that `targetDir` (and every descendant inside it) stays strictly within
 * `allowedSubrootDir <= rootDir` with ZERO symlinks, Windows junctions, or reparse points.
 * Returns `{ exists: false }` if `targetDir` does not exist; throws `403 APSIS_MEMORY_PERMISSION_DENIED`
 * if any ancestor (including storage root redirects when `rootSpec` is supplied) or descendant is a
 * symlink/junction or escapes the allowed subtree.
 */
export function assertNoSymlinksInMemorySubtree(
  rootDir: string,
  allowedSubrootDir: string,
  targetDir: string,
  rootSpec?: StorageRootContainmentSpec,
): { readonly exists: boolean; readonly realPath: string } {
  assertStorageRootUnredirected(rootDir, rootSpec)
  const checked = resolveAllowedMemoryPath(rootDir, allowedSubrootDir, targetDir)
  if (!checked.exists) {
    return { exists: false, realPath: checked.realPath }
  }
  if (!checked.lstat?.isDirectory()) {
    throw memoryPathPermissionError(
      `[apsis-memory] Refusing to purge non-directory memory path "${toPosixRelPath(rootDir, targetDir)}".`,
    )
  }

  const stack: string[] = [checked.realPath]
  while (stack.length > 0) {
    const dir = stack.pop()!
    const entries = readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const child = join(dir, entry.name)
      const lst = lstatSync(child)
      if (lst.isSymbolicLink()) {
        throw memoryPathPermissionError(
          `[apsis-memory] Refusing symlink or junction at "${toPosixRelPath(rootDir, child)}" during memory purge.`,
        )
      }
      const realChild = nativeRealpath(child)
      if (!sameCanonicalPath(realChild, child) || !isStrictSubpathOrSamePath(checked.realPath, realChild)) {
        throw memoryPathPermissionError(
          `[apsis-memory] Refusing redirected or escaped path "${toPosixRelPath(rootDir, child)}" during memory purge.`,
        )
      }
      if (lst.isDirectory()) {
        stack.push(realChild)
      }
    }
  }

  return { exists: true, realPath: checked.realPath }
}

/**
 * Strictly validate and recursively delete a contained memory or external-index directory tree.
 * Fails closed with `403` before touching disk if any symlink, junction, or path escape is detected.
 */
export function removeContainedMemoryDirSync(
  rootDir: string,
  allowedSubrootDir: string,
  targetDir: string,
  rootSpec?: StorageRootContainmentSpec,
): boolean {
  const verified = assertNoSymlinksInMemorySubtree(rootDir, allowedSubrootDir, targetDir, rootSpec)
  if (!verified.exists) return false
  rmSync(verified.realPath, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 60,
  })
  return true
}

export interface AgentMemoryPaths {
  readonly agentId: string
  readonly agentDir: string
  readonly coreFile: string
  readonly handoffFile: string
  readonly forgottenFile: string
  readonly itemsDir: string
  readonly archiveDir: string
  readonly itemFiles: Readonly<Record<Exclude<AtomicItemCategory, 'shared_facts'>, string>>
  readonly cognitionDir: string
  readonly selfCognitionFile: string
  readonly worldviewFile: string
  readonly relationsDir: string
  readonly journalDir: string
  readonly inboxDir: string
  readonly growthProposalsFile: string
  readonly quickNotesFile: string
  readonly snapshotsDir: string
  readonly baselineDir: string
  readonly personaVersionsDir: string
  readonly suppressedDerivedFile: string
  readonly dreamingStateFile: string
  /** Strictly externalized SQLite shadow index inside `$DSH_HOME/cache/memory-index/<agent_id>/index.sqlite`. */
  readonly sqliteIndexFile: string
}

export type ResolvedMemoryFileTarget =
  | { readonly kind: 'shared'; readonly relPath: string }
  | { readonly kind: 'agent'; readonly agentId: string; readonly agentRelPath: string }
  | { readonly kind: 'other' }

export interface MemoryStorageTopology {
  readonly dshHome?: string
  readonly memoryRootDir: string
  readonly configFile: string
  readonly sessionLineageFile: string
  readonly sharedDir: string
  readonly sharedFactsFile: string
  readonly sharedForgottenFile: string
  readonly agentsRootDir: string
  readonly externalIndexRootDir: string
  /** Strictly externalized local ONNX model cache (`$DSH_HOME/cache/models`), never inside `$DSH_HOME/memory/`. */
  readonly externalModelsCacheDir: string
  /** Strictly externalized diagnostic flight-recorder JSONL (`$DSH_HOME/logs/memory-trace.jsonl`), never inside `$DSH_HOME/memory/`. */
  readonly externalTraceLogFile: string
  readonly memoryRootContainmentSpec: StorageRootContainmentSpec
  readonly externalIndexRootContainmentSpec: StorageRootContainmentSpec
  forAgent(agentId: string): AgentMemoryPaths
  ensureAgentScaffold(agentId: string): AgentMemoryPaths
  forgetScaffoldedAgent(agentId: string): void
  listAgentIds(): string[]
  listExternalIndexAgentIds(): string[]
  resolveFileTarget(filePath: string): ResolvedMemoryFileTarget
  scanConflictFiles(agentId?: string): string[]
}

export interface CreateTopologyOptions {
  /** Custom plain-text memory directory (defaults to `$DSH_HOME/memory`). */
  readonly memoryRootDir?: string
  /** External cache root directory (defaults to `$DSH_HOME/cache/memory-index`). */
  readonly externalIndexRootDir?: string
  /** External ONNX models cache directory (defaults to `$DSH_HOME/cache/models`). */
  readonly externalModelsCacheDir?: string
  /** External diagnostic trace log file (defaults to `$DSH_HOME/logs/memory-trace.jsonl`). */
  readonly externalTraceLogFile?: string
}

const INITIAL_FILE_HEADERS: Readonly<Record<string, string>> = {
  sharedFacts: '# Shared Facts\n',
  core: '# Core Memory Snapshot\n',
  handoff: '# Multi-Session Handoff\n',
  factsAndPrefs: '# Facts & Preferences\n',
  experiences: '# Experiences\n',
  observations: '# Pending Observations\n',
  passersby: '# Passersby (Tier 2)\n',
  selfCognition: '# Self Cognition\n',
  worldview: '# Worldview & Craft\n',
  growthProposals: '# Growth Proposals\n',
  quickNotes: '# Quick Inbox Notes\n',
}

export function createMemoryTopology(
  options: CreateTopologyOptions = {},
  writeInitialFile?: (filePath: string, content: string) => void,
): MemoryStorageTopology {
  const dshHome = resolveDshHome()
  const rawMemRoot = options.memoryRootDir?.trim()
  const memoryRootDir = rawMemRoot ? resolve(rawMemRoot) : dshHomePath('memory')
  const rawExtIdxRoot = options.externalIndexRootDir?.trim()
  const externalIndexRootDir = rawExtIdxRoot
    ? resolve(rawExtIdxRoot)
    : dshHomePath('cache', 'memory-index')

  const pinRealRootIfPresent = (dirPath: string): string | null => {
    try {
      const lst = lstatSync(dirPath)
      if (lst.isSymbolicLink() || !lst.isDirectory()) return null
      return nativeRealpath(dirPath)
    } catch {
      return null
    }
  }
  const memoryRootContainmentSpec: StorageRootContainmentSpec =
    !rawMemRoot || isStrictSubpathOrSamePath(dshHome, memoryRootDir)
      ? { trustBaseDir: dshHome }
      : { pinnedRealRoot: pinRealRootIfPresent(memoryRootDir) }
  const externalIndexRootContainmentSpec: StorageRootContainmentSpec =
    !rawExtIdxRoot || isStrictSubpathOrSamePath(dshHome, externalIndexRootDir)
      ? { trustBaseDir: dshHome }
      : { pinnedRealRoot: pinRealRootIfPresent(externalIndexRootDir) }
  const externalModelsCacheDir = options.externalModelsCacheDir?.trim()
    ? resolve(options.externalModelsCacheDir.trim())
    : dshHomePath('cache', 'models')
  const externalTraceLogFile = options.externalTraceLogFile?.trim()
    ? resolve(options.externalTraceLogFile.trim())
    : options.externalIndexRootDir?.trim()
      ? join(dirname(externalIndexRootDir), 'logs', 'memory-trace.jsonl')
      : dshHomePath('logs', 'memory-trace.jsonl')

  const configFile = join(memoryRootDir, 'memory.config.json')
  const sessionLineageFile = join(memoryRootDir, '.session-lineage.json')
  const sharedDir = join(memoryRootDir, 'shared')
  const sharedFactsFile = join(sharedDir, 'facts.md')
  const sharedForgottenFile = join(sharedDir, '.forgotten.jsonl')
  const agentsRootDir = join(memoryRootDir, 'agents')

  const cachedPaths = new Map<string, AgentMemoryPaths>()
  const scaffoldedAgents = new Set<string>()

  function forAgent(rawAgentId: string): AgentMemoryPaths {
    const agentId = assertSafeAgentSlug(rawAgentId)
    const cached = cachedPaths.get(agentId)
    if (cached) return cached

    const agentDir = join(agentsRootDir, agentId)
    const itemsDir = join(agentDir, 'items')
    const archiveDir = join(itemsDir, 'archive')
    const cognitionDir = join(agentDir, 'cognition')
    const relationsDir = join(cognitionDir, 'relations')
    const journalDir = join(agentDir, 'journal')
    const inboxDir = join(agentDir, 'inbox')
    const snapshotsDir = join(agentDir, '.snapshots')
    const baselineDir = join(snapshotsDir, 'baseline')
    const personaVersionsDir = join(snapshotsDir, 'persona-versions')
    const suppressedDerivedFile = join(snapshotsDir, 'suppressed_derived.json')
    const dreamingStateFile = join(snapshotsDir, 'dreaming_state.json')
    const sqliteIndexFile = join(externalIndexRootDir, agentId, 'index.sqlite')

    const paths: AgentMemoryPaths = {
      agentId,
      agentDir,
      coreFile: join(agentDir, 'CORE.md'),
      handoffFile: join(agentDir, 'HANDOFF.md'),
      forgottenFile: join(agentDir, '.forgotten.jsonl'),
      itemsDir,
      archiveDir,
      itemFiles: {
        facts_and_prefs: join(itemsDir, 'facts_and_prefs.md'),
        experiences: join(itemsDir, 'experiences.md'),
        observations: join(itemsDir, 'observations.md'),
        passersby: join(itemsDir, 'passersby.md'),
      },
      cognitionDir,
      selfCognitionFile: join(cognitionDir, 'self.md'),
      worldviewFile: join(cognitionDir, 'worldview.md'),
      relationsDir,
      journalDir,
      inboxDir,
      growthProposalsFile: join(inboxDir, 'growth_proposals.md'),
      quickNotesFile: join(inboxDir, 'quick_notes.md'),
      snapshotsDir,
      baselineDir,
      personaVersionsDir,
      suppressedDerivedFile,
      dreamingStateFile,
      sqliteIndexFile,
    }
    cachedPaths.set(agentId, paths)
    return paths
  }

  function ensureAgentScaffold(rawAgentId: string): AgentMemoryPaths {
    const paths = forAgent(rawAgentId)
    const indexDir = join(externalIndexRootDir, paths.agentId)
    if (
      scaffoldedAgents.has(paths.agentId) &&
      existsSync(paths.agentDir) &&
      existsSync(paths.coreFile) &&
      existsSync(paths.itemFiles.facts_and_prefs) &&
      existsSync(indexDir) &&
      existsSync(sharedFactsFile)
    ) {
      return paths
    }

    const memoryDirs = [
      sharedDir,
      paths.agentDir,
      paths.itemsDir,
      paths.archiveDir,
      paths.cognitionDir,
      paths.relationsDir,
      paths.journalDir,
      paths.inboxDir,
      paths.snapshotsDir,
      paths.baselineDir,
      paths.personaVersionsDir,
    ]
    // Fail closed BEFORE creating any subdirectory or template file if an existing ancestor/subdir
    // inside `memoryRootDir` is a symlink/junction or non-directory (`P1-03`).
    for (const dir of memoryDirs) {
      const checked = resolveAllowedMemoryPath(memoryRootDir, memoryRootDir, dir)
      if (checked.exists && !checked.lstat?.isDirectory()) {
        throw memoryPathPermissionError(
          `[apsis-memory] Refusing non-directory memory path "${toPosixRelPath(memoryRootDir, dir)}".`,
        )
      }
    }
    for (const dir of [...memoryDirs, indexDir]) {
      mkdirSync(dir, { recursive: true })
    }
    for (const dir of memoryDirs) {
      const checked = resolveAllowedMemoryPath(memoryRootDir, memoryRootDir, dir)
      if (!checked.exists || !checked.lstat?.isDirectory()) {
        throw memoryPathPermissionError(
          `[apsis-memory] Failed to verify canonical memory directory "${toPosixRelPath(memoryRootDir, dir)}".`,
        )
      }
    }

    if (writeInitialFile) {
      const seedPairs: readonly [string, string, string][] = [
        [sharedDir, sharedFactsFile, INITIAL_FILE_HEADERS.sharedFacts!],
        [paths.agentDir, paths.coreFile, INITIAL_FILE_HEADERS.core!],
        [paths.agentDir, paths.handoffFile, INITIAL_FILE_HEADERS.handoff!],
        [paths.agentDir, paths.itemFiles.facts_and_prefs, INITIAL_FILE_HEADERS.factsAndPrefs!],
        [paths.agentDir, paths.itemFiles.experiences, INITIAL_FILE_HEADERS.experiences!],
        [paths.agentDir, paths.itemFiles.observations, INITIAL_FILE_HEADERS.observations!],
        [paths.agentDir, paths.itemFiles.passersby, INITIAL_FILE_HEADERS.passersby!],
        [paths.agentDir, paths.selfCognitionFile, INITIAL_FILE_HEADERS.selfCognition!],
        [paths.agentDir, paths.worldviewFile, INITIAL_FILE_HEADERS.worldview!],
        [paths.agentDir, paths.growthProposalsFile, INITIAL_FILE_HEADERS.growthProposals!],
        [paths.agentDir, paths.quickNotesFile, INITIAL_FILE_HEADERS.quickNotes!],
      ]
      for (const [subroot, filePath, initialText] of seedPairs) {
        const checked = resolveAllowedMemoryPath(memoryRootDir, subroot, filePath)
        if (!checked.exists) {
          writeInitialFile(filePath, initialText)
        } else if (!checked.lstat?.isFile()) {
          throw memoryPathPermissionError(
            `[apsis-memory] Refusing non-file memory target "${toPosixRelPath(memoryRootDir, filePath)}".`,
          )
        }
      }
    }

    scaffoldedAgents.add(paths.agentId)
    return paths
  }

  function listAgentIds(): string[] {
    if (!existsSync(agentsRootDir)) return []
    const ids: string[] = []
    for (const entry of readdirSync(agentsRootDir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink() && AGENT_SLUG_RE.test(entry.name)) {
        ids.push(entry.name)
      }
    }
    return ids.sort()
  }

  function listExternalIndexAgentIds(): string[] {
    if (!existsSync(externalIndexRootDir)) return []
    const ids: string[] = []
    for (const entry of readdirSync(externalIndexRootDir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink() && AGENT_SLUG_RE.test(entry.name)) {
        ids.push(entry.name)
      }
    }
    return ids.sort()
  }

  function forgetScaffoldedAgent(rawAgentId: string): void {
    const agentId = assertSafeAgentSlug(rawAgentId)
    scaffoldedAgents.delete(agentId)
  }

  function resolveFileTarget(filePath: string): ResolvedMemoryFileTarget {
    const abs = resolve(filePath)
    const relFromRoot = toPosixRelPath(memoryRootDir, abs)
    if (relFromRoot === '..' || relFromRoot.startsWith('../') || isAbsolute(relFromRoot)) {
      return { kind: 'other' }
    }
    if (relFromRoot === 'shared' || relFromRoot.startsWith('shared/')) {
      return { kind: 'shared', relPath: relFromRoot }
    }
    if (relFromRoot.startsWith('agents/')) {
      const rest = relFromRoot.slice('agents/'.length)
      const slashIdx = rest.indexOf('/')
      const slug = slashIdx === -1 ? rest : rest.slice(0, slashIdx)
      const agentRelPath = slashIdx === -1 ? '' : rest.slice(slashIdx + 1)
      if (AGENT_SLUG_RE.test(slug)) {
        return { kind: 'agent', agentId: slug, agentRelPath }
      }
    }
    return { kind: 'other' }
  }

  function scanConflictFiles(agentId?: string): string[] {
    const conflicts: string[] = []
    const walk = (dir: string, allowedSubroot: string): void => {
      let checked: AllowedMemoryPathResult
      try {
        checked = resolveAllowedMemoryPath(memoryRootDir, allowedSubroot, dir)
      } catch {
        return
      }
      if (!checked.exists || !checked.lstat?.isDirectory()) return
      let entries
      try {
        entries = readdirSync(checked.realPath, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (entry.name === '.snapshots' || entry.isSymbolicLink()) continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(full, allowedSubroot)
        } else if (entry.isFile() && isSyncConflictFilename(entry.name)) {
          try {
            const fileChecked = resolveAllowedMemoryPath(memoryRootDir, allowedSubroot, full)
            if (fileChecked.exists && fileChecked.lstat?.isFile()) {
              conflicts.push(toPosixRelPath(memoryRootDir, full))
            }
          } catch {
            // Skip symlinked/escaped conflict file candidates
          }
        }
      }
    }
    walk(sharedDir, sharedDir)
    if (agentId) {
      const targetAgentDir = forAgent(agentId).agentDir
      walk(targetAgentDir, targetAgentDir)
    } else {
      walk(agentsRootDir, agentsRootDir)
    }
    return conflicts.sort()
  }

  return {
    dshHome,
    memoryRootDir,
    configFile,
    sessionLineageFile,
    sharedDir,
    sharedFactsFile,
    sharedForgottenFile,
    agentsRootDir,
    externalIndexRootDir,
    externalModelsCacheDir,
    externalTraceLogFile,
    memoryRootContainmentSpec,
    externalIndexRootContainmentSpec,
    forAgent,
    ensureAgentScaffold,
    forgetScaffoldedAgent,
    listAgentIds,
    listExternalIndexAgentIds,
    resolveFileTarget,
    scanConflictFiles,
  }
}

/**
 * Compute logical journal date (`YYYY-MM-DD`) honoring the daily rollover hour (default `04:00` local/zone time).
 * E.g. `2026-11-18 02:30` with `rolloverHour=4` belongs to logical day `2026-11-17`.
 */
export function computeJournalDate(
  timestampMs: number = Date.now(),
  rolloverHour = 4,
  timeZone?: string,
): string {
  const safeRollover = Math.max(0, Math.min(12, Math.floor(rolloverHour)))
  const shiftedMs = timestampMs - safeRollover * 3_600_000
  const date = new Date(shiftedMs)

  const formatter = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  })
  const parts = formatter.formatToParts(date)
  const y = parts.find(p => p.type === 'year')?.value ?? '1970'
  const m = parts.find(p => p.type === 'month')?.value ?? '01'
  const d = parts.find(p => p.type === 'day')?.value ?? '01'
  return `${y}-${m}-${d}`
}
