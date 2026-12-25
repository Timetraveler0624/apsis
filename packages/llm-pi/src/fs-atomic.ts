/**
 * Cross-platform atomic JSON persistence with bounded Windows transient-lock retries
 * (`EBUSY` / `EPERM` / `EACCES`), matching Apsis workspace fs-atomic semantics.
 */

import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const WIN32_RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const ASYNC_RENAME_RETRY_INITIAL_MS = 20
const ASYNC_RENAME_RETRY_MAX_MS = 200
const ASYNC_RENAME_RETRY_LIMIT = 8

/** Per-canonical-path commit mutex so concurrent atomic renames never race in the OS kernel. */
const pathRenameQueues = new Map<string, Promise<void>>()

function normalizePathLockKey(filePath: string): string {
  const canonical = resolveCanonicalPath(filePath)
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical
}

async function withPathRenameLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizePathLockKey(filePath)
  const prev = pathRenameQueues.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  const tail = prev.then(() => gate, () => gate)
  pathRenameQueues.set(key, tail)
  await prev.catch(() => {})
  try {
    return await fn()
  } finally {
    release()
    if (pathRenameQueues.get(key) === tail) {
      pathRenameQueues.delete(key)
    }
  }
}

export function isTransientFsLockError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && WIN32_RETRYABLE_CODES.has(code)
}

export interface AtomicWriteOptions {
  readonly mode?: number
  readonly forceRetryOnLock?: boolean
  readonly renameImpl?: (src: string, dest: string) => Promise<void>
  /** Optional ownership predicate re-checked immediately before each rename attempt. */
  readonly shouldCommit?: () => boolean
}

/**
 * Atomically write UTF-8 text via exclusive `.tmp` creation (`wx`) + retryable `rename`.
 * Returns `false` (and removes the temp file) if `shouldCommit()` reports the write was superseded.
 */
export async function writeUtf8Atomic(
  filePath: string,
  content: string,
  options: AtomicWriteOptions = {},
): Promise<boolean> {
  if (options.shouldCommit && !options.shouldCommit()) return false
  await mkdir(dirname(filePath), { recursive: true })
  const doRename = options.renameImpl ?? rename
  const shouldRetry = options.forceRetryOnLock ?? process.platform === 'win32'
  const mode = options.mode ?? 0o600
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', mode, flag: 'wx' })
    let delay = ASYNC_RENAME_RETRY_INITIAL_MS
    for (let attempt = 0; ; attempt += 1) {
      let attemptOutcome: 'committed' | 'aborted' | 'retry'
      try {
        attemptOutcome = await withPathRenameLock(filePath, async () => {
          if (options.shouldCommit && !options.shouldCommit()) {
            return 'aborted'
          }
          await doRename(tmpPath, filePath)
          return 'committed'
        })
      } catch (error) {
        if (!shouldRetry || !isTransientFsLockError(error) || attempt >= ASYNC_RENAME_RETRY_LIMIT) {
          throw error
        }
        attemptOutcome = 'retry'
      }
      if (attemptOutcome === 'committed') return true
      if (attemptOutcome === 'aborted') {
        await rm(tmpPath, { force: true }).catch(() => {})
        return false
      }
      await sleep(delay)
      delay = Math.min(delay * 2, ASYNC_RENAME_RETRY_MAX_MS)
    }
  } catch (error) {
    try {
      await rm(tmpPath, { force: true })
    } catch {
      // Never mask the primary failure with cleanup noise.
    }
    throw error
  }
}

export async function writeJsonAtomic(
  filePath: string,
  payload: unknown,
  options: AtomicWriteOptions = {},
): Promise<boolean> {
  return writeUtf8Atomic(filePath, `${JSON.stringify(payload, null, 2)}\n`, options)
}

/**
 * Resolve a filesystem path to its canonical physical location even when trailing
 * path components do not yet exist: walks upward to the nearest existing ancestor,
 * resolves symlinks/junctions via `realpathSync`, then re-joins the non-existent tail.
 */
export function resolveCanonicalPath(targetPath: string): string {
  let current = resolve(targetPath)
  const missing: string[] = []
  for (;;) {
    try {
      const canonical = typeof realpathSync.native === 'function' ? realpathSync.native(current) : realpathSync(current)
      return missing.length === 0 ? canonical : join(canonical, ...missing.reverse())
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return missing.length === 0 ? current : join(current, ...missing.reverse())
      }
      const parent = dirname(current)
      if (parent === current) {
        return missing.length === 0 ? current : join(current, ...missing.reverse())
      }
      missing.push(basename(current))
      current = parent
    }
  }
}

/**
 * Assert that `candidatePath` resolves strictly inside `rootDir` (both lexically and
 * physically across symlinks/junctions), returning the canonical path.
 */
export function assertPathInsideDir(candidatePath: string, rootDir: string, label: string): string {
  const canonicalRoot = resolveCanonicalPath(rootDir)
  const canonicalCandidate = resolveCanonicalPath(candidatePath)
  const compareRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot
  const compareCandidate = process.platform === 'win32' ? canonicalCandidate.toLowerCase() : canonicalCandidate
  const rel = relative(compareRoot, compareCandidate)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`${label} must resolve inside "${canonicalRoot}"`)
  }
  return canonicalCandidate
}
