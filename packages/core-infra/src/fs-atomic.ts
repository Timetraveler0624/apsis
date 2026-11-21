import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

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
