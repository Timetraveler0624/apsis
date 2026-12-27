import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs'
import { dirname, extname, relative, resolve } from 'node:path'
import {
  readUtf8SyncWithRetry,
  renameSyncWithRetry,
  type RetryFsOptions,
} from '@apsis-ai/core-infra'
import { isSyncConflictFilename } from './layout.js'

export class CasConflictError extends Error {
  readonly code = 'APSIS_MEMORY_CAS_CONFLICT' as const
  readonly filePath: string
  readonly expectedSha256: string | null
  readonly actualSha256: string | null

  constructor(filePath: string, expectedSha256: string | null, actualSha256: string | null) {
    super(
      `CAS conflict on "${filePath}": expected sha256=${String(expectedSha256)}, actual disk sha256=${String(actualSha256)}.`,
    )
    this.name = 'CasConflictError'
    this.filePath = filePath
    this.expectedSha256 = expectedSha256
    this.actualSha256 = actualSha256
  }
}

/**
 * Strip optional UTF-8 BOM (`\uFEFF`, e.g. from Windows Notepad) and normalize CRLF -> LF.
 */
export function normalizeLf(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
}

export function sha256Utf8(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export interface CasReadResult {
  readonly exists: boolean
  readonly content: string
  /** Normalized LF SHA-256 (`null` when file does not exist). */
  readonly sha256: string | null
}

export interface ReadOnlyFileSnapshot extends CasReadResult {
  readonly mtimeMs: number
}

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'ENOENT')
}

/**
 * Pure read-only file snapshot (normalized LF content, SHA-256, and `mtimeMs`) that NEVER mutates
 * `CasFileStore.knownHashes`, preventing UI browsing/searching from masking external edits from `MemoryFileWatcher`.
 */
export function readFileWithShaReadOnly(
  filePath: string,
  retryOptions: RetryFsOptions = {},
): ReadOnlyFileSnapshot {
  const abs = resolve(filePath)
  if (!existsSync(abs)) {
    return { exists: false, content: '', sha256: null, mtimeMs: 0 }
  }
  try {
    const raw = readUtf8SyncWithRetry(abs, retryOptions)
    let mtimeMs = 0
    try {
      mtimeMs = Math.trunc(statSync(abs).mtimeMs)
    } catch {
      mtimeMs = 0
    }
    const content = normalizeLf(raw)
    const sha256 = sha256Utf8(content)
    return { exists: true, content, sha256, mtimeMs }
  } catch (err) {
    if (isEnoent(err)) {
      return { exists: false, content: '', sha256: null, mtimeMs: 0 }
    }
    throw err
  }
}

/**
 * Coordinates atomic `.tmp` + retryable `rename` Compare-and-Swap writes and tracks content hashes
 * so `MemoryFileWatcher` deterministically ignores self-triggered bounce events without relying on mtime.
 */
export class CasFileStore {
  private readonly knownHashes = new Map<string, string>()

  constructor(private readonly retryOptions: RetryFsOptions = {}) {}

  read(filePath: string): CasReadResult {
    const abs = resolve(filePath)
    if (!existsSync(abs)) {
      return { exists: false, content: '', sha256: null }
    }
    try {
      const raw = readUtf8SyncWithRetry(abs, this.retryOptions)
      const content = normalizeLf(raw)
      const sha256 = sha256Utf8(content)
      this.knownHashes.set(abs, sha256)
      return { exists: true, content, sha256 }
    } catch (err) {
      if (isEnoent(err)) {
        this.knownHashes.delete(abs)
        return { exists: false, content: '', sha256: null }
      }
      throw err
    }
  }

  /**
   * Read UTF-8 text and compute its SHA-256 WITHOUT mutating `knownHashes`, so read-only
   * inspections (such as cold-partner initial hydration) never swallow pending external edits
   * before `MemoryFileWatcher`'s debounce timer fires (`P2-06`).
   */
  peek(filePath: string): CasReadResult {
    const abs = resolve(filePath)
    if (!existsSync(abs)) {
      return { exists: false, content: '', sha256: null }
    }
    try {
      const raw = readUtf8SyncWithRetry(abs, this.retryOptions)
      const content = normalizeLf(raw)
      const sha256 = sha256Utf8(content)
      return { exists: true, content, sha256 }
    } catch (err) {
      if (isEnoent(err)) {
        return { exists: false, content: '', sha256: null }
      }
      throw err
    }
  }

  /**
   * Atomically write UTF-8 text (BOM-free, normalized to LF) if disk content matches `expectedSha256`.
   * Pass `expectedSha256 = undefined` for unconditional atomic write; pass `null` to require non-existence.
   */
  write(filePath: string, nextContent: string, expectedSha256?: string | null): string {
    const abs = resolve(filePath)
    const normalizedNext = normalizeLf(nextContent)

    if (expectedSha256 !== undefined) {
      let current: string | null = null
      if (existsSync(abs)) {
        try {
          current = sha256Utf8(normalizeLf(readUtf8SyncWithRetry(abs, this.retryOptions)))
        } catch (err) {
          if (!isEnoent(err)) throw err
          current = null
        }
      }
      if (current !== expectedSha256) {
        throw new CasConflictError(abs, expectedSha256, current)
      }
    }

    const nextHash = sha256Utf8(normalizedNext)
    mkdirSync(dirname(abs), { recursive: true })
    const nonce = randomBytes(4).toString('hex')
    const tmpPath = `${abs}.${process.pid}.${nonce}.tmp`

    try {
      writeFileSync(tmpPath, normalizedNext, 'utf8')
      renameSyncWithRetry(tmpPath, abs, this.retryOptions)
      this.knownHashes.set(abs, nextHash)
      return nextHash
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true })
      } catch {
        // Never allow temporary file cleanup lock errors to shadow the primary failure
      }
      throw err
    }
  }

  /** Compare the normalized file under the same synchronous write barrier as CAS writes. */
  remove(filePath: string, expectedSha256: string): void {
    const abs = resolve(filePath)
    const current = this.peek(abs)
    if (current.sha256 !== expectedSha256) {
      throw new CasConflictError(abs, expectedSha256, current.sha256)
    }
    rmSync(abs)
    this.knownHashes.delete(abs)
  }

  /**
   * Read an external file verbatim (preserving original CRLF/LF and whitespace without `normalizeLf`),
   * used for external user persona files like `<profile>/AGENTS.md` (`R3-P3-02`).
   */
  readVerbatim(filePath: string): CasReadResult {
    const abs = resolve(filePath)
    if (!existsSync(abs)) {
      return { exists: false, content: '', sha256: null }
    }
    try {
      const raw = readUtf8SyncWithRetry(abs, this.retryOptions).replace(/^\uFEFF/, '')
      const sha256 = sha256Utf8(raw)
      this.knownHashes.set(abs, sha256Utf8(normalizeLf(raw)))
      return { exists: true, content: raw, sha256 }
    } catch (err) {
      if (isEnoent(err)) {
        this.knownHashes.delete(abs)
        return { exists: false, content: '', sha256: null }
      }
      throw err
    }
  }

  /**
   * Atomically write an external file verbatim (preserving exact CRLF/LF line endings) with CAS hash verification (`R3-P3-02`).
   */
  writeVerbatim(filePath: string, nextContent: string, expectedSha256?: string | null): string {
    const abs = resolve(filePath)
    const cleanNext = nextContent.replace(/^\uFEFF/, '')

    if (expectedSha256 !== undefined) {
      let current: string | null = null
      if (existsSync(abs)) {
        try {
          current = sha256Utf8(
            readUtf8SyncWithRetry(abs, this.retryOptions).replace(/^\uFEFF/, ''),
          )
        } catch (err) {
          if (!isEnoent(err)) throw err
          current = null
        }
      }
      if (current !== expectedSha256) {
        throw new CasConflictError(abs, expectedSha256, current)
      }
    }

    const rawHash = sha256Utf8(cleanNext)
    mkdirSync(dirname(abs), { recursive: true })
    const nonce = randomBytes(4).toString('hex')
    const tmpPath = `${abs}.${process.pid}.${nonce}.tmp`

    try {
      writeFileSync(tmpPath, cleanNext, 'utf8')
      renameSyncWithRetry(tmpPath, abs, this.retryOptions)
      this.knownHashes.set(abs, sha256Utf8(normalizeLf(cleanNext)))
      return rawHash
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true })
      } catch {
        // Ignore cleanup error
      }
      throw err
    }
  }

  /**
   * Check whether a disk file genuinely changed compared to the last known self-written or scanned hash.
   */
  inspectExternalChange(filePath: string):
    | { readonly changed: false }
    | { readonly changed: true; readonly deleted: true }
    | { readonly changed: true; readonly deleted: false; readonly content: string; readonly sha256: string } {
    const abs = resolve(filePath)
    const prevHash = this.knownHashes.get(abs)

    if (!existsSync(abs)) {
      if (prevHash === undefined) {
        return { changed: false }
      }
      this.knownHashes.delete(abs)
      return { changed: true, deleted: true }
    }

    let raw: string
    try {
      raw = readUtf8SyncWithRetry(abs, this.retryOptions)
    } catch (err) {
      if (isEnoent(err)) {
        if (prevHash === undefined) return { changed: false }
        this.knownHashes.delete(abs)
        return { changed: true, deleted: true }
      }
      throw err
    }

    const content = normalizeLf(raw)
    const diskHash = sha256Utf8(content)
    if (diskHash === prevHash) {
      return { changed: false }
    }

    this.knownHashes.set(abs, diskHash)
    return { changed: true, deleted: false, content, sha256: diskHash }
  }

  getKnownHash(filePath: string): string | undefined {
    return this.knownHashes.get(resolve(filePath))
  }

  rememberHash(filePath: string, sha256: string): void {
    this.knownHashes.set(resolve(filePath), sha256)
  }

  /**
   * Seed a baseline hash ONLY when no hash is currently tracked for `filePath`,
   * establishing deletion/change detection at watcher startup without ever overwriting
   * an existing hash or swallowing a pending external edit (`R5-P1-06`).
   */
  seedKnownHashIfAbsent(filePath: string, sha256: string): void {
    const abs = resolve(filePath)
    if (!this.knownHashes.has(abs)) {
      this.knownHashes.set(abs, sha256)
    }
  }

  forgetHash(filePath: string): void {
    this.knownHashes.delete(resolve(filePath))
  }

  /**
   * Drop all tracked CAS hashes inside `dirPath` (used when purging an agent's entire memory partition).
   */
  forgetDirectoryPrefix(dirPath: string): void {
    const isWin = process.platform === 'win32'
    const normalizedRoot = isWin ? resolve(dirPath).toLowerCase() : resolve(dirPath)
    const sep = isWin ? '\\' : '/'
    const prefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`
    for (const key of [...this.knownHashes.keys()]) {
      const cmp = isWin ? key.toLowerCase() : key
      if (cmp === normalizedRoot || cmp.startsWith(prefix)) {
        this.knownHashes.delete(key)
      }
    }
  }
}

export interface ExternalFileChangeEvent {
  readonly filePath: string
  readonly deleted: boolean
  readonly content?: string
  readonly sha256?: string
  readonly isConflictCopy: boolean
}

export interface MemoryFileWatcherOptions {
  readonly watchDirs: readonly string[]
  readonly cas: CasFileStore
  /** Debounce interval in milliseconds (default `1500ms` per spec §3.2). */
  readonly debounceMs?: number
  readonly onExternalChange: (event: ExternalFileChangeEvent) => void | Promise<void>
  readonly onError?: (where: string, err: unknown) => void
}

export class MemoryFileWatcher {
  private readonly watchers: FSWatcher[] = []
  private readonly linuxDirWatchers = new Map<string, FSWatcher>()
  private readonly pendingTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly debounceMs: number
  private disposed = false
  private watchSupported = false

  constructor(private readonly options: MemoryFileWatcherOptions) {
    this.debounceMs = options.debounceMs ?? 1500
  }

  get isActive(): boolean {
    return !this.disposed && this.watchSupported && (this.watchers.length > 0 || this.linuxDirWatchers.size > 0)
  }

  private seedExistingBaselines(rootDir: string): void {
    const walk = (dir: string): void => {
      let entries: import('node:fs').Dirent[]
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (entry.name === '.snapshots' || entry.name.endsWith('.tmp')) continue
        const full = resolve(dir, entry.name)
        if (entry.isDirectory()) {
          walk(full)
        } else if (
          entry.isFile() &&
          (extname(entry.name).toLowerCase() === '.md' || entry.name.endsWith('.forgotten.jsonl'))
        ) {
          try {
            const snap = this.options.cas.peek(full)
            if (snap.exists && snap.sha256) {
              this.options.cas.seedKnownHashIfAbsent(full, snap.sha256)
            }
          } catch {
            // Skip transient unreadable files during baseline scan
          }
        }
      }
    }
    walk(rootDir)
  }

  /**
   * On Linux, avoid Node's JS `fs.watch(..., { recursive: true })` polyfill (`node:internal/fs/recursive_watch`),
   * which throws uncaught `ENOTDIR` exceptions under rapid snapshot/file mutations. Instead watch real
   * non-`.snapshots` directories individually with `{ recursive: false }` and attach new subdirs dynamically.
   */
  private watchLinuxDirectoryTree(rootDir: string, dirPath: string, notifyExistingFiles = false): void {
    if (this.disposed || this.linuxDirWatchers.has(dirPath)) return
    const relDir = relative(rootDir, dirPath)
    if (relDir.split('/').includes('.snapshots')) return

    let watcher: FSWatcher
    try {
      watcher = watch(dirPath, { recursive: false }, (_eventType, rawName) => {
        if (this.disposed || !rawName) return
        const name = String(rawName)
        if (!name || name === '.snapshots' || name.endsWith('.tmp')) return
        const targetAbs = resolve(dirPath, name)
        const relFromRoot = relative(rootDir, targetAbs)
        if (relFromRoot.split('/').includes('.snapshots')) return

        try {
          const st = lstatSync(targetAbs)
          if (st.isDirectory()) {
            this.watchLinuxDirectoryTree(rootDir, targetAbs, true)
            return
          }
        } catch {
          // Entry vanished (deleted file or directory)
          this.pruneLinuxWatchersPrefix(targetAbs)
        }

        if (extname(name).toLowerCase() === '.md' || name.endsWith('.forgotten.jsonl')) {
          this.scheduleCheck(targetAbs, relFromRoot)
        }
      })
    } catch (err) {
      this.options.onError?.('memory:watcher-start', err)
      return
    }
    watcher.on('error', err => {
      this.options.onError?.('memory:watcher-stream', err)
      this.pruneLinuxWatchersPrefix(dirPath)
    })
    this.linuxDirWatchers.set(dirPath, watcher)

    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(dirPath, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === '.snapshots' || entry.name.endsWith('.tmp')) continue
      const childAbs = resolve(dirPath, entry.name)
      if (entry.isDirectory()) {
        this.watchLinuxDirectoryTree(rootDir, childAbs, notifyExistingFiles)
      } else if (
        notifyExistingFiles &&
        entry.isFile() &&
        (extname(entry.name).toLowerCase() === '.md' || entry.name.endsWith('.forgotten.jsonl'))
      ) {
        this.scheduleCheck(childAbs, relative(rootDir, childAbs))
      }
    }
  }

  private pruneLinuxWatchersPrefix(dirPath: string): void {
    const normalizedRoot = resolve(dirPath)
    const prefix = normalizedRoot.endsWith('/') ? normalizedRoot : `${normalizedRoot}/`
    for (const [watchedDir, watcher] of [...this.linuxDirWatchers.entries()]) {
      if (watchedDir === normalizedRoot || watchedDir.startsWith(prefix)) {
        this.linuxDirWatchers.delete(watchedDir)
        try {
          watcher.close()
        } catch {
          // Ignore close errors
        }
      }
    }
  }

  start(): void {
    if (this.disposed || this.watchers.length > 0 || this.linuxDirWatchers.size > 0) return

    let succeeded = 0
    for (const dir of this.options.watchDirs) {
      const absDir = resolve(dir)
      try {
        mkdirSync(absDir, { recursive: true })
        this.seedExistingBaselines(absDir)
        if (process.platform === 'linux') {
          this.watchLinuxDirectoryTree(absDir, absDir, false)
          if (this.linuxDirWatchers.has(absDir)) {
            succeeded += 1
          }
          continue
        }
        const watcher = watch(absDir, { recursive: true }, (_eventType, relFilename) => {
          if (this.disposed || !relFilename) return
          const relStr = String(relFilename)
          if (
            relStr.includes('.snapshots') ||
            relStr.endsWith('.tmp') ||
            (extname(relStr).toLowerCase() !== '.md' && !relStr.endsWith('.forgotten.jsonl'))
          ) {
            return
          }
          const targetAbs = resolve(absDir, relStr)
          this.scheduleCheck(targetAbs, relStr)
        })
        watcher.on('error', err => {
          this.options.onError?.('memory:watcher-stream', err)
        })
        this.watchers.push(watcher)
        succeeded += 1
      } catch (err) {
        this.options.onError?.('memory:watcher-start', err)
      }
    }
    this.watchSupported = succeeded === this.options.watchDirs.length && succeeded > 0
  }

  /**
   * Cancel any pending debounced external-change checks targeting files inside `dirPath`
   * (prevents post-purge OS deletion events from triggering stale index reconciliation).
   */
  cancelPendingPrefix(dirPath: string): void {
    if (this.linuxDirWatchers.size > 0) {
      this.pruneLinuxWatchersPrefix(dirPath)
    }
    const isWin = process.platform === 'win32'
    const normalizedRoot = isWin ? resolve(dirPath).toLowerCase() : resolve(dirPath)
    const sep = isWin ? '\\' : '/'
    const prefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`
    for (const [absPath, timer] of [...this.pendingTimers.entries()]) {
      const cmp = isWin ? absPath.toLowerCase() : absPath
      if (cmp === normalizedRoot || cmp.startsWith(prefix)) {
        clearTimeout(timer)
        this.pendingTimers.delete(absPath)
      }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.watchSupported = false
    for (const timer of this.pendingTimers.values()) {
      clearTimeout(timer)
    }
    this.pendingTimers.clear()
    for (const watcher of this.linuxDirWatchers.values()) {
      try {
        watcher.close()
      } catch {
        // Ignore close errors
      }
    }
    this.linuxDirWatchers.clear()
    while (this.watchers.length > 0) {
      try {
        this.watchers.pop()?.close()
      } catch {
        // Ignore close errors
      }
    }
  }

  private dispatchSafe(ev: ExternalFileChangeEvent): void {
    try {
      Promise.resolve(this.options.onExternalChange(ev)).catch(err => {
        this.options.onError?.('memory:watcher-handler', err)
      })
    } catch (err) {
      this.options.onError?.('memory:watcher-handler', err)
    }
  }

  private scheduleCheck(absPath: string, relStr: string): void {
    const existing = this.pendingTimers.get(absPath)
    if (existing !== undefined) {
      clearTimeout(existing)
    }
    const timer = setTimeout(() => {
      this.pendingTimers.delete(absPath)
      if (this.disposed) return

      try {
        const baseName = relStr.split(/[/\\]/).pop() ?? relStr
        if (isSyncConflictFilename(baseName)) {
          if (existsSync(absPath)) {
            this.dispatchSafe({
              filePath: absPath,
              deleted: false,
              isConflictCopy: true,
            })
          }
          return
        }

        const diff = this.options.cas.inspectExternalChange(absPath)
        if (!diff.changed) {
          // Even if CAS lacked a prior hash for an existing file loaded via read-only `peek()`,
          // an OS deletion event on a tracked `.md` / `.forgotten.jsonl` file must still reconcile SQLite (`R5-P1-06`).
          if (!existsSync(absPath)) {
            this.dispatchSafe({
              filePath: absPath,
              deleted: true,
              isConflictCopy: false,
            })
          }
          return
        }

        if (diff.deleted) {
          this.dispatchSafe({
            filePath: absPath,
            deleted: true,
            isConflictCopy: false,
          })
        } else {
          this.dispatchSafe({
            filePath: absPath,
            deleted: false,
            content: diff.content,
            sha256: diff.sha256,
            isConflictCopy: false,
          })
        }
      } catch (err) {
        // Strictly contain sync FS lock / race errors inside background timer (`installFailLoud` safety)
        this.options.onError?.('memory:watcher-inspect', err)
      }
    }, this.debounceMs)
    timer.unref?.()
    this.pendingTimers.set(absPath, timer)
  }
}
