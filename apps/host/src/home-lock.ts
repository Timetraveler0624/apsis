import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveCanonicalPath, type ApsisHostMode } from './env.js'

export const HOST_HOME_LOCK_FILENAME = '.apsis-host.lock'

const DEFAULT_STALE_CORRUPT_AGE_MS = 5_000
const DEFAULT_EMPTY_RETRY_ATTEMPTS = 4
const DEFAULT_EMPTY_RETRY_SLEEP_MS = 25
const MAX_TAKEOVER_ROUNDS = 4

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

interface HostHomeLockPayload {
  readonly pid: number
  readonly token: string
  readonly mode?: ApsisHostMode
  readonly startedAt: string
  readonly homeDir: string
}

export class ApsisHostHomeLockError extends Error {
  readonly code = 'APSIS_HOST_HOME_LOCKED' as const
  readonly lockPath: string
  readonly homeDir: string
  readonly holderPid: number | undefined
  readonly holderMode: string | undefined

  constructor(options: {
    readonly lockPath: string
    readonly homeDir: string
    readonly holderPid?: number
    readonly holderMode?: string
  }) {
    const pidPart = options.holderPid !== undefined ? ` (PID ${String(options.holderPid)})` : ''
    const modePart = options.holderMode ? ` [mode=${options.holderMode}]` : ''
    super(
      `[apsis-host] Refusing to start: DSH_HOME "${options.homeDir}" is already locked by another active Apsis Host instance${pidPart}${modePart} (${options.lockPath}). ` +
        `Use a separate mode (--mode dev / --mode clean / --mode custom --home <dir>) or stop the existing instance first.`,
    )
    this.name = 'ApsisHostHomeLockError'
    this.lockPath = options.lockPath
    this.homeDir = options.homeDir
    this.holderPid = options.holderPid
    this.holderMode = options.holderMode
  }
}

export interface AcquireHostHomeLockOptions {
  readonly mode?: ApsisHostMode
  /** Treat unreadable/corrupt lockfiles older than this threshold as stale crash artifacts. @default 5000 */
  readonly staleCorruptAgeMs?: number
}

export interface HostHomeLockHandle {
  readonly lockPath: string
  readonly canonicalHomeDir: string
  readonly pid: number
  readonly token: string
  release(): void
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
    return false
  }
  if (pid === process.pid) {
    return true
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    // ESRCH means no such process; EPERM means the process exists under another privilege level.
    return code !== 'ESRCH'
  }
}

function isLockContentionError(error: unknown, lockPath: string): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'EEXIST') return true
  if (code !== 'EPERM') return false
  try {
    lstatSync(lockPath)
    return true
  } catch {
    return false
  }
}

function parseValidPidNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 && value <= 0x7fffffff ? value : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^\d+$/.test(trimmed)) return undefined
    const parsed = Number.parseInt(trimmed, 10)
    return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 0x7fffffff ? parsed : undefined
  }
  return undefined
}

function parseLockRecord(raw: string): { readonly pid: number; readonly token?: string; readonly mode?: string } | null {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return null
  if (/^\d+$/.test(trimmed)) {
    const pid = parseValidPidNumber(trimmed)
    return pid !== undefined ? { pid } : null
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    const pid = parseValidPidNumber(rec.pid)
    if (pid === undefined) return null
    const token = typeof rec.token === 'string' && rec.token.length > 0 ? rec.token : undefined
    const mode = typeof rec.mode === 'string' && rec.mode.length > 0 ? rec.mode : undefined
    return {
      pid,
      ...(token !== undefined ? { token } : {}),
      ...(mode !== undefined ? { mode } : {}),
    }
  } catch {
    return null
  }
}

function readOptionalLockRaw(lockPath: string): string | undefined {
  try {
    return readFileSync(lockPath, 'utf8')
  } catch {
    return undefined
  }
}

function tryRemoveStaleTakeoverClaim(claimPath: string, staleCorruptAgeMs: number): boolean {
  const claimRaw = readOptionalLockRaw(claimPath)
  if (claimRaw === undefined) {
    return true
  }
  const claimPid = parseValidPidNumber(claimRaw)
  if (claimPid !== undefined) {
    if (isPidAlive(claimPid)) {
      return false
    }
    try {
      rmSync(claimPath, { force: true })
      return true
    } catch {
      return false
    }
  }
  // Unparseable or empty claim: only reclaim after the stale threshold so an in-flight writer is not interrupted.
  try {
    const st = statSync(claimPath)
    if (Date.now() - st.mtimeMs < staleCorruptAgeMs) {
      return false
    }
    rmSync(claimPath, { force: true })
    return true
  } catch {
    return false
  }
}

function tryTakeOverStaleLock(
  lockPath: string,
  expectedRaw: string,
  isStillStale: (raw: string) => boolean,
  staleCorruptAgeMs: number,
): boolean {
  const digest = createHash('sha256').update(expectedRaw).digest('hex').slice(0, 16)
  const claimPath = `${lockPath}.takeover-${digest}`
  let acquiredClaim = false
  for (let claimAttempt = 0; claimAttempt < 2; claimAttempt += 1) {
    try {
      writeFileSync(claimPath, `${String(process.pid)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      acquiredClaim = true
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code === 'EEXIST' || code === 'EPERM') {
        if (claimAttempt === 0 && tryRemoveStaleTakeoverClaim(claimPath, staleCorruptAgeMs)) {
          continue
        }
        return false
      }
      throw error
    }
  }
  if (!acquiredClaim) {
    return false
  }
  try {
    const currentRaw = readOptionalLockRaw(lockPath)
    if (currentRaw === undefined) {
      return true
    }
    if (currentRaw !== expectedRaw || !isStillStale(currentRaw)) {
      return false
    }
    try {
      rmSync(lockPath, { force: true })
      return true
    } catch {
      return false
    }
  } finally {
    try {
      rmSync(claimPath, { force: true })
    } catch {
      // Best-effort takeover claim cleanup
    }
  }
}

/**
 * Acquire a cross-platform exclusive Host lock inside the canonical physical `$DSH_HOME`
 * directory using atomic `O_EXCL` (`wx`) file creation.
 *
 * - Blocks concurrent launches targeting the same physical `$DSH_HOME` across `prod`, `dev`,
 *   `custom`, symlink/junction aliases, Electron Desktop, and standalone CLI Host.
 * - Automatically reclaims stale locks left behind by dead PIDs (e.g., after `SIGKILL`).
 * - Releases cleanly on explicit `release()` as well as synchronous `process` `'exit'`.
 */
export function acquireHostHomeLock(
  homeDir: string,
  options: AcquireHostHomeLockOptions = {},
): HostHomeLockHandle {
  const canonicalHomeDir = resolveCanonicalPath(homeDir)
  mkdirSync(canonicalHomeDir, { recursive: true })

  const lockPath = join(canonicalHomeDir, HOST_HOME_LOCK_FILENAME)
  const token = randomBytes(16).toString('hex')
  const staleCorruptAgeMs = options.staleCorruptAgeMs ?? DEFAULT_STALE_CORRUPT_AGE_MS
  const payload: HostHomeLockPayload = {
    pid: process.pid,
    token,
    ...(options.mode !== undefined ? { mode: options.mode } : {}),
    startedAt: new Date().toISOString(),
    homeDir: canonicalHomeDir,
  }
  const serialized = `${JSON.stringify(payload, null, 2)}\n`

  for (let round = 0; round < MAX_TAKEOVER_ROUNDS; round += 1) {
    try {
      writeFileSync(lockPath, serialized, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      break
    } catch (error) {
      if (!isLockContentionError(error, lockPath)) {
        throw error
      }

      // Brief retry loop in case a concurrent creator opened `wx` and has not finished flushing bytes yet.
      let existingRaw = readOptionalLockRaw(lockPath)
      let parsed = existingRaw !== undefined ? parseLockRecord(existingRaw) : null
      for (let probe = 0; probe < DEFAULT_EMPTY_RETRY_ATTEMPTS && parsed === null; probe += 1) {
        if (existingRaw === undefined) {
          break
        }
        sleepSync(DEFAULT_EMPTY_RETRY_SLEEP_MS)
        existingRaw = readOptionalLockRaw(lockPath)
        parsed = existingRaw !== undefined ? parseLockRecord(existingRaw) : null
      }

      // Lock file vanished while inspecting -> retry acquisition directly.
      if (existingRaw === undefined) {
        continue
      }

      if (parsed?.pid !== undefined) {
        if (isPidAlive(parsed.pid)) {
          throw new ApsisHostHomeLockError({
            lockPath,
            homeDir: canonicalHomeDir,
            holderPid: parsed.pid,
            ...(parsed.mode !== undefined ? { holderMode: parsed.mode } : {}),
          })
        }
        // Holder PID is confirmed dead (ESRCH) -> race-safe stale lock takeover.
        const tookOver = tryTakeOverStaleLock(
          lockPath,
          existingRaw,
          (raw) => {
            const rechecked = parseLockRecord(raw)
            return rechecked !== null && !isPidAlive(rechecked.pid)
          },
          staleCorruptAgeMs,
        )
        if (tookOver) {
          continue
        }
        throw new ApsisHostHomeLockError({
          lockPath,
          homeDir: canonicalHomeDir,
          holderPid: parsed.pid,
          ...(parsed.mode !== undefined ? { holderMode: parsed.mode } : {}),
        })
      }

      // Unparseable / corrupt / PID-less lockfile: reclaim only if older than stale threshold.
      let isAgedCorrupt = false
      try {
        const st = statSync(lockPath)
        isAgedCorrupt = Date.now() - st.mtimeMs >= staleCorruptAgeMs
      } catch {
        continue
      }

      if (isAgedCorrupt) {
        const tookOver = tryTakeOverStaleLock(
          lockPath,
          existingRaw,
          (raw) => parseLockRecord(raw) === null,
          staleCorruptAgeMs,
        )
        if (tookOver) {
          continue
        }
      }

      throw new ApsisHostHomeLockError({
        lockPath,
        homeDir: canonicalHomeDir,
      })
    }
  }

  // Final ownership check in case all takeover rounds exhausted without acquiring.
  const verifyRaw = readOptionalLockRaw(lockPath)
  const verifyParsed = verifyRaw !== undefined ? parseLockRecord(verifyRaw) : null
  if (verifyParsed?.token !== token) {
    throw new ApsisHostHomeLockError({
      lockPath,
      homeDir: canonicalHomeDir,
      ...(verifyParsed?.pid !== undefined ? { holderPid: verifyParsed.pid } : {}),
      ...(verifyParsed?.mode !== undefined ? { holderMode: verifyParsed.mode } : {}),
    })
  }

  let released = false
  const release = (): void => {
    if (released) return
    released = true
    process.off('exit', onProcessExit)
    try {
      const currentRaw = readOptionalLockRaw(lockPath)
      if (currentRaw === undefined) return
      const currentParsed = parseLockRecord(currentRaw)
      if (currentParsed?.token === token && currentParsed.pid === process.pid) {
        rmSync(lockPath, { force: true })
      }
    } catch {
      // Best-effort cleanup during shutdown/exit
    }
  }

  const onProcessExit = (): void => {
    release()
  }
  process.once('exit', onProcessExit)

  return {
    lockPath,
    canonicalHomeDir,
    pid: process.pid,
    token,
    release,
  }
}
