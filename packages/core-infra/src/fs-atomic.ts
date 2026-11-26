import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

const WIN32_RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const DEFAULT_RENAME_BACKOFF_MS = [15, 30, 60, 120, 240, 480] as const
const DEFAULT_READ_BACKOFF_MS = [15, 40, 100] as const

const sharedSleepBuf = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
  if (ms <= 0) return
  try {
    Atomics.wait(sharedSleepBuf, 0, 0, ms)
  } catch {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      // Fallback spin only if Atomics.wait is ever restricted
    }
  }
}

export function isTransientFsLockError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' && WIN32_RETRYABLE_CODES.has(code)
}

export interface RetryFsOptions {
  /** Override platform check in unit tests to simulate Windows lock contention on any OS. */
  readonly forceRetryOnLock?: boolean
  readonly backoffScheduleMs?: readonly number[]
  readonly renameImpl?: (src: string, dest: string) => void
  readonly readImpl?: (filePath: string, encoding: BufferEncoding) => string
  /** Optional POSIX file mode passed to `writeFileSync` (e.g. `0o600` for private persona/cache files). */
  readonly mode?: number
}

/**
 * Rename `tmpPath -> targetPath` with bounded `graceful-fs`-style exponential backoff
 * on Windows when antivirus, cloud-sync clients (OneDrive/Nutstore), or editors briefly hold a handle.
 */
export function renameSyncWithRetry(
  tmpPath: string,
  targetPath: string,
  options: RetryFsOptions = {},
): void {
  const doRename = options.renameImpl ?? renameSync
  const shouldRetry = options.forceRetryOnLock ?? process.platform === 'win32'
  const schedule = options.backoffScheduleMs ?? DEFAULT_RENAME_BACKOFF_MS

  let attempt = 0
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      doRename(tmpPath, targetPath)
      return
    } catch (err) {
      if (!shouldRetry || !isTransientFsLockError(err) || attempt >= schedule.length) {
        throw err
      }
      sleepSync(schedule[attempt]!)
      attempt += 1
    }
  }
}

/**
 * Read UTF-8 text with brief retry on transient `EBUSY` / `EPERM` lock contention.
 */
export function readUtf8SyncWithRetry(filePath: string, options: RetryFsOptions = {}): string {
  const doRead = options.readImpl ?? readFileSync
  const shouldRetry = options.forceRetryOnLock ?? process.platform === 'win32'
  const schedule = options.backoffScheduleMs ?? DEFAULT_READ_BACKOFF_MS

  let attempt = 0
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      return doRead(filePath, 'utf8')
    } catch (err) {
      if (!shouldRetry || !isTransientFsLockError(err) || attempt >= schedule.length) {
        throw err
      }
      sleepSync(schedule[attempt]!)
      attempt += 1
    }
  }
}

/**
 * Atomically write UTF-8 content via same-directory `.tmp` + retryable `rename`.
 */
export function writeUtf8AtomicSync(
  filePath: string,
  content: string,
  options: RetryFsOptions = {},
): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const nonce = randomBytes(4).toString('hex')
  const tmpPath = `${filePath}.${process.pid}.${nonce}.tmp`
  try {
    writeFileSync(
      tmpPath,
      content,
      options.mode !== undefined ? { encoding: 'utf8', mode: options.mode } : 'utf8',
    )
    renameSyncWithRetry(tmpPath, filePath, options)
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // Never allow temporary file cleanup lock errors to shadow the primary failure
    }
    throw err
  }
}

export function writeJsonAtomicSync(
  filePath: string,
  payload: unknown,
  options: RetryFsOptions = {},
): void {
  writeUtf8AtomicSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, options)
}

const ASYNC_RENAME_RETRY_INITIAL_MS = 20
const ASYNC_RENAME_RETRY_MAX_MS = 200
const ASYNC_RENAME_RETRY_LIMIT = 8
const LOCK_RETRY_INITIAL_MS = 20
const LOCK_RETRY_MAX_MS = 200
const DEFAULT_FILE_LOCK_WAIT_MS = 10_000

export class ApsisFileLockTimeoutError extends Error {
  readonly code = 'APSIS_FILE_LOCK_TIMEOUT' as const
  readonly lockPath: string

  constructor(lockPath: string) {
    super(`Timed out waiting for writer lock at ${lockPath}`)
    this.name = 'ApsisFileLockTimeoutError'
    this.lockPath = lockPath
  }
}

export interface WriteUtf8AtomicAsyncOptions {
  /** POSIX file mode applied to the fresh temp inode before rename. @default 0o600 */
  readonly mode?: number
  /** Optional POSIX mode for created parent directories. */
  readonly dirMode?: number
  /** Override platform check in unit tests to simulate Windows lock contention on any OS. */
  readonly forceRetryOnLock?: boolean
  readonly renameImpl?: (src: string, dest: string) => Promise<void>
}

/**
 * Atomically write UTF-8 content asynchronously using `wx` exclusive temp file creation
 * plus Windows-retryable `rename`, matching `@deepseek-ai/dsh-atomic-write`'s semantics.
 */
export async function writeUtf8Atomic(
  filePath: string,
  content: string,
  options: WriteUtf8AtomicAsyncOptions = {},
): Promise<void> {
  await mkdir(dirname(filePath), {
    recursive: true,
    ...(options.dirMode === undefined ? {} : { mode: options.dirMode }),
  })
  const doRename = options.renameImpl ?? rename
  const shouldRetry = options.forceRetryOnLock ?? process.platform === 'win32'
  const mode = options.mode ?? 0o600
  const tmpPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', mode, flag: 'wx' })
    let delay = ASYNC_RENAME_RETRY_INITIAL_MS
    for (let retries = 0; ; retries += 1) {
      try {
        await doRename(tmpPath, filePath)
        return
      } catch (err) {
        if (!shouldRetry || !isTransientFsLockError(err) || retries >= ASYNC_RENAME_RETRY_LIMIT) {
          throw err
        }
      }
      await wait(delay)
      delay = Math.min(delay * 2, ASYNC_RENAME_RETRY_MAX_MS)
    }
  } catch (err) {
    try {
      await rm(tmpPath, { force: true })
    } catch {
      // Never allow temporary file cleanup lock errors to shadow the primary failure
    }
    throw err
  }
}

async function isLockContention(error: unknown, lockPath: string): Promise<boolean> {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'EEXIST') return true
  if (code !== 'EPERM') return false
  try {
    await lstat(lockPath)
    return true
  } catch {
    return false
  }
}

function lockHolderExited(record: string): boolean {
  if (!/^\d+\n$/.test(record)) return false
  const pid = Number(record.trim())
  if (pid === 0 || pid > 0x7fffffff) return false
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

async function readLockRecord(lockPath: string): Promise<string | undefined> {
  try {
    return await readFile(lockPath, 'utf8')
  } catch {
    return undefined
  }
}

async function takeOverExitedLock(lockPath: string): Promise<boolean> {
  const record = await readLockRecord(lockPath)
  if (record === undefined || !lockHolderExited(record)) return false
  const claim = `${lockPath}.takeover-${createHash('sha256').update(record).digest('hex').slice(0, 16)}`
  try {
    await writeFile(claim, `${process.pid}\n`, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST' || code === 'EPERM') return false
    throw error
  }
  try {
    if ((await readLockRecord(lockPath)) !== record || !lockHolderExited(record)) return false
    try {
      await rm(lockPath, { force: true })
    } catch {
      return false
    }
    return true
  } finally {
    await rm(claim, { force: true }).catch(() => {})
  }
}

export interface FileLockOptions {
  /** Abort acquisition and contention waits before the operation starts. */
  readonly signal?: AbortSignal
  /** Maximum time to wait for the writer lock in milliseconds. @default 10000 */
  readonly waitMs?: number
}

/**
 * Cross-process writer lock wire-compatible with `@deepseek-ai/dsh-atomic-write`'s `withFileLock`
 * (`<filename>.lock` carrying `<pid>\n`, with dead-holder takeover via `.takeover-<hash>` claim).
 */
export async function withFileLock<T>(
  filename: string,
  operation: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const lockPath = `${filename}.lock`
  await mkdir(dirname(lockPath), { recursive: true })
  const deadline = Date.now() + (options.waitMs ?? DEFAULT_FILE_LOCK_WAIT_MS)
  let delay = LOCK_RETRY_INITIAL_MS
  let retriedUnconfirmedPermissionError = false

  for (;;) {
    options.signal?.throwIfAborted()
    try {
      await writeFile(lockPath, `${process.pid}\n`, { mode: 0o600, flag: 'wx' })
      break
    } catch (error) {
      if (!(await isLockContention(error, lockPath))) {
        if (
          process.platform !== 'win32' ||
          (error as NodeJS.ErrnoException | null)?.code !== 'EPERM' ||
          retriedUnconfirmedPermissionError
        ) {
          throw error
        }
        retriedUnconfirmedPermissionError = true
      } else if (await takeOverExitedLock(lockPath)) {
        continue
      }
    }
    if (Date.now() >= deadline) {
      throw new ApsisFileLockTimeoutError(lockPath)
    }
    await wait(delay, undefined, { signal: options.signal })
    delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS)
  }

  try {
    options.signal?.throwIfAborted()
    return await operation()
  } finally {
    await rm(lockPath, { force: true })
  }
}
