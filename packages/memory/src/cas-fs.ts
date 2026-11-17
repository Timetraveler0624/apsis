import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs'
import { dirname, extname, resolve } from 'node:path'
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

export function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, '\n')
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

/**
 * Coordinates atomic `.tmp` + `rename` Compare-and-Swap writes and tracks content hashes
 * so `MemoryFileWatcher` deterministically ignores self-triggered bounce events without relying on mtime.
 */
export class CasFileStore {
  private readonly knownHashes = new Map<string, string>()

  read(filePath: string): CasReadResult {
    const abs = resolve(filePath)
    if (!existsSync(abs)) {
      return { exists: false, content: '', sha256: null }
    }
    const raw = readFileSync(abs, 'utf8')
    const content = normalizeLf(raw)
    const sha256 = sha256Utf8(content)
    this.knownHashes.set(abs, sha256)
    return { exists: true, content, sha256 }
  }

  /**
   * Atomically write UTF-8 text (normalized to LF) if the current disk content matches `expectedSha256`.
   * Pass `expectedSha256 = undefined` for unconditional atomic write; pass `null` to require non-existence.
   */
  write(filePath: string, nextContent: string, expectedSha256?: string | null): string {
    const abs = resolve(filePath)
    const normalizedNext = normalizeLf(nextContent)

    if (expectedSha256 !== undefined) {
      const current = existsSync(abs) ? sha256Utf8(normalizeLf(readFileSync(abs, 'utf8'))) : null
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
      renameSync(tmpPath, abs)
      this.knownHashes.set(abs, nextHash)
      return nextHash
    } catch (err) {
      rmSync(tmpPath, { force: true })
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

    const content = normalizeLf(readFileSync(abs, 'utf8'))
    const diskHash = sha256Utf8(content)
    if (diskHash === prevHash) {
      return { changed: false }
    }

    this.knownHashes.set(abs, diskHash)
    return { changed: true, deleted: false, content, sha256: diskHash }
  }

  rememberHash(filePath: string, sha256: string): void {
    this.knownHashes.set(resolve(filePath), sha256)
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
}

export class MemoryFileWatcher {
  private readonly watchers: FSWatcher[] = []
  private readonly pendingTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly debounceMs: number
  private disposed = false

  constructor(private readonly options: MemoryFileWatcherOptions) {
    this.debounceMs = options.debounceMs ?? 1500
  }

  start(): void {
    if (this.disposed || this.watchers.length > 0) return

    for (const dir of this.options.watchDirs) {
      const absDir = resolve(dir)
      mkdirSync(absDir, { recursive: true })
      try {
        const watcher = watch(absDir, { recursive: true }, (_eventType, relFilename) => {
          if (this.disposed || !relFilename) return
          const relStr = String(relFilename)
          // Ignore internal snapshot directory and atomic temp files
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
        watcher.on('error', () => {
          // Tolerate transient OS watch errors
        })
        this.watchers.push(watcher)
      } catch {
        // Fallback silently on platforms/filesystems without recursive fs.watch
      }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const timer of this.pendingTimers.values()) {
      clearTimeout(timer)
    }
    this.pendingTimers.clear()
    while (this.watchers.length > 0) {
      try {
        this.watchers.pop()?.close()
      } catch {
        // Ignore close errors
      }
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

      const baseName = relStr.split(/[/\\]/).pop() ?? relStr
      if (isSyncConflictFilename(baseName)) {
        if (existsSync(absPath)) {
          void this.options.onExternalChange({
            filePath: absPath,
            deleted: false,
            isConflictCopy: true,
          })
        }
        return
      }

      const diff = this.options.cas.inspectExternalChange(absPath)
      if (!diff.changed) return

      if (diff.deleted) {
        void this.options.onExternalChange({
          filePath: absPath,
          deleted: true,
          isConflictCopy: false,
        })
      } else {
        void this.options.onExternalChange({
          filePath: absPath,
          deleted: false,
          content: diff.content,
          sha256: diff.sha256,
          isConflictCopy: false,
        })
      }
    }, this.debounceMs)
    timer.unref?.()
    this.pendingTimers.set(absPath, timer)
  }
}
