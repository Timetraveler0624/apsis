import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export interface ScriptProbeExecutionInput {
  readonly ruleId: string
  readonly runtime: 'node' | 'python'
  readonly scriptPath: string
  readonly probeDir: string
  readonly stateFilePath: string
  readonly cwd?: string
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}

export interface ScriptProbeExecutionResult {
  readonly ok: boolean
  readonly triggered: boolean
  readonly aborted?: boolean
  readonly summary?: string
  readonly payload?: unknown
  readonly error?: string
  readonly exitCode?: number | null
}

const MAX_PROBE_OUTPUT_BYTES = 256 * 1024

/**
 * Minimal cross-platform OS environment allowlist for isolated probe subprocesses.
 * Prevents leaking host API keys, auth tokens, or secret credentials from `process.env`.
 */
const SAFE_PROBE_ENV_KEYS: readonly string[] = [
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'ComSpec',
  'WINDIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
]

export function buildIsolatedProbeEnv(options: {
  readonly ruleId: string
  readonly stateFilePath: string
  readonly probeDir: string
  readonly cwd: string
  readonly sourceEnv?: NodeJS.ProcessEnv
  readonly isElectronHost?: boolean
}): NodeJS.ProcessEnv {
  const src = options.sourceEnv ?? process.env
  const env: NodeJS.ProcessEnv = {}

  if (process.platform === 'win32') {
    const allowedUpper = new Set(SAFE_PROBE_ENV_KEYS.map(k => k.toUpperCase()))
    for (const [k, v] of Object.entries(src)) {
      if (v !== undefined && allowedUpper.has(k.toUpperCase())) {
        env[k] = v
      }
    }
  } else {
    for (const key of SAFE_PROBE_ENV_KEYS) {
      const v = src[key]
      if (v !== undefined) {
        env[key] = v
      }
    }
  }

  env.APSIS_TRIGGER_RULE_ID = options.ruleId
  env.APSIS_TRIGGER_STATE_FILE = resolve(options.stateFilePath)
  env.APSIS_TRIGGER_PROBE_DIR = resolve(options.probeDir)
  env.APSIS_TRIGGER_CWD = resolve(options.cwd)

  const electronHost = options.isElectronHost ?? Boolean(process.versions.electron)
  if (electronHost) {
    env.ELECTRON_RUN_AS_NODE = '1'
  }

  return env
}

function canonicalProbePath(rawPath: string): string {
  const abs = resolve(rawPath)
  const trailing: string[] = []
  let current = abs
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) break
    trailing.push(basename(current))
    current = parent
  }
  let realBase = current
  try {
    realBase = realpathSync(current)
  } catch {
    realBase = current
  }
  const rebuilt = trailing.length > 0 ? join(realBase, ...trailing.reverse()) : realBase
  return process.platform === 'win32' ? rebuilt.toLowerCase() : rebuilt
}

function resolveSafeProbeFilePath(probeDir: string, scriptPathOrName: string): string {
  const absProbeDir = resolve(probeDir)
  const candidate = isAbsolute(scriptPathOrName)
    ? resolve(scriptPathOrName)
    : resolve(absProbeDir, scriptPathOrName)

  const normDir = canonicalProbePath(absProbeDir)
  const normCandidate = canonicalProbePath(candidate)
  const rel = relative(normDir, normCandidate)
  if (
    !rel ||
    isAbsolute(rel) ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../')
  ) {
    throw new Error(`Probe script path "${scriptPathOrName}" must stay strictly inside "${absProbeDir}"`)
  }
  return candidate
}

/**
 * Persist a custom probe script strictly inside the rule's dedicated probe directory
 * (`$DSH_HOME/storages/apsis-triggers/probes/<ruleId>/`).
 */
export function writeProbeScriptFile(options: {
  readonly probeDir: string
  readonly runtime: 'node' | 'python'
  readonly content: string
  readonly filename?: string
}): { readonly scriptPath: string; readonly stateFilePath: string } {
  const absProbeDir = resolve(options.probeDir)
  mkdirSync(absProbeDir, { recursive: true })
  const defaultName = options.runtime === 'python' ? 'probe.py' : 'probe.mjs'
  let safeName = defaultName
  if (options.filename !== undefined && options.filename.trim().length > 0) {
    const trimmed = options.filename.trim()
    if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
      throw new Error(`Probe filename "${trimmed}" must be a plain filename without path separators or traversal.`)
    }
    const cleaned = basename(trimmed).replace(/[^A-Za-z0-9._-]/g, '_')
    if (!cleaned || cleaned === '.' || cleaned === '..') {
      throw new Error(`Invalid probe filename "${trimmed}".`)
    }
    safeName = cleaned
  }
  const scriptPath = resolveSafeProbeFilePath(absProbeDir, safeName)
  writeFileSync(scriptPath, options.content, 'utf8')
  const stateFilePath = join(absProbeDir, 'state.json')
  if (!existsSync(stateFilePath)) {
    writeFileSync(stateFilePath, '{}\n', 'utf8')
  }
  return { scriptPath, stateFilePath }
}

/**
 * Parse the probe script's stdout JSON contract:
 * - `{ trigger: false }` -> 0-token no-op
 * - `{ trigger: true, summary?: string, payload?: unknown }` -> wake AI with incremental payload
 * Tolerates preceding log lines by parsing either the whole stdout or the last non-empty JSON line.
 */
export function parseProbeStdout(stdout: string): {
  readonly ok: true
  readonly triggered: boolean
  readonly summary?: string
  readonly payload?: unknown
} | { readonly ok: false; readonly error: string } {
  const trimmed = stdout.trim()
  if (!trimmed) {
    return { ok: false, error: 'Probe produced empty stdout (expected JSON with boolean "trigger" field).' }
  }

  const candidates: string[] = [trimmed]
  const lines = trimmed
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  if (lines.length > 1) {
    candidates.push(lines[lines.length - 1]!)
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>
        if (typeof record.trigger === 'boolean') {
          const summary =
            typeof record.summary === 'string' && record.summary.trim().length > 0
              ? record.summary.trim()
              : undefined
          return {
            ok: true,
            triggered: record.trigger,
            ...(summary !== undefined ? { summary } : {}),
            ...(record.payload !== undefined ? { payload: record.payload } : {}),
          }
        }
      }
    } catch {
      // Try next candidate
    }
  }

  return {
    ok: false,
    error: `Probe stdout is not valid JSON with a boolean "trigger" field: ${trimmed.slice(0, 180)}`,
  }
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (process.platform === 'win32') {
    if (typeof pid === 'number' && pid > 0) {
      try {
        const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
          stdio: 'ignore',
          windowsHide: true,
        })
        killer.unref?.()
      } catch {
        // Fallback below
      }
    }
    try {
      child.kill()
    } catch {
      // Ignore already exited
    }
    return
  }

  // POSIX: kill entire detached process group first (`-pid`)
  if (typeof pid === 'number' && pid > 0) {
    try {
      process.kill(-pid, 'SIGTERM')
    } catch {
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore
      }
    }
    const forceTimer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {
          // Ignore
        }
      }
    }, 400)
    forceTimer.unref?.()
  } else {
    try {
      child.kill('SIGKILL')
    } catch {
      // Ignore
    }
  }
}

function spawnOnce(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string
    readonly env: NodeJS.ProcessEnv
    readonly timeoutMs: number
    readonly signal?: AbortSignal
  },
): Promise<{
  readonly spawnErrorCode?: string
  readonly error?: string
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  readonly aborted: boolean
}> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      error: 'Probe aborted',
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      aborted: true,
    })
  }

  return new Promise(resolvePromise => {
    let settled = false
    let timedOut = false
    let aborted = false
    let terminationError: string | undefined
    let killFallbackTimer: ReturnType<typeof setTimeout> | undefined
    let stdoutBytes = 0
    let stderrBytes = 0
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // On POSIX create a dedicated process group so tree-kills reap grandchildren cleanly
      detached: process.platform !== 'win32',
    })

    const finish = (result: {
      readonly spawnErrorCode?: string
      readonly error?: string
      readonly exitCode: number | null
    }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killFallbackTimer !== undefined) {
        clearTimeout(killFallbackTimer)
        killFallbackTimer = undefined
      }
      options.signal?.removeEventListener('abort', onAbort)
      resolvePromise({
        ...result,
        ...(terminationError && !result.error ? { error: terminationError } : {}),
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        aborted,
      })
    }

    const requestTermination = (reason: string): void => {
      if (terminationError) return
      terminationError = reason
      killProcessTree(child)
      // Wait for child exit/close before resolving, bounded by safety deadline
      killFallbackTimer = setTimeout(() => {
        finish({ exitCode: child.exitCode, error: reason })
      }, 2_000)
      killFallbackTimer.unref?.()
    }

    const onAbort = (): void => {
      aborted = true
      requestTermination('Probe aborted')
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      requestTermination(`Probe timed out after ${String(options.timeoutMs)}ms`)
    }, Math.max(500, options.timeoutMs))
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= MAX_PROBE_OUTPUT_BYTES) return
      const remaining = MAX_PROBE_OUTPUT_BYTES - stdoutBytes
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
      stdoutChunks.push(slice)
      stdoutBytes += slice.byteLength
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_PROBE_OUTPUT_BYTES) return
      const remaining = MAX_PROBE_OUTPUT_BYTES - stderrBytes
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
      stderrChunks.push(slice)
      stderrBytes += slice.byteLength
    })

    child.once('error', (err: NodeJS.ErrnoException) => {
      finish({
        ...(err.code ? { spawnErrorCode: err.code } : {}),
        error: terminationError ?? err.message,
        exitCode: null,
      })
    })

    child.once('close', code => {
      finish({
        exitCode: code,
        ...(terminationError ? { error: terminationError } : {}),
      })
    })
  })
}

/**
 * Execute a custom Node or Python probe script in isolation with persistent `state.json`.
 */
export async function runScriptProbe(
  input: ScriptProbeExecutionInput,
): Promise<ScriptProbeExecutionResult> {
  const absProbeDir = resolve(input.probeDir)
  mkdirSync(absProbeDir, { recursive: true })
  if (!existsSync(input.stateFilePath)) {
    writeFileSync(input.stateFilePath, '{}\n', 'utf8')
  }

  let resolvedScript: string
  try {
    resolvedScript = resolveSafeProbeFilePath(absProbeDir, input.scriptPath)
  } catch (err) {
    return {
      ok: false,
      triggered: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }

  if (!existsSync(resolvedScript)) {
    return {
      ok: false,
      triggered: false,
      error: `Probe script not found: ${resolvedScript}`,
    }
  }

  const execCwd = input.cwd && existsSync(input.cwd) ? input.cwd : absProbeDir
  const env = buildIsolatedProbeEnv({
    ruleId: input.ruleId,
    stateFilePath: input.stateFilePath,
    probeDir: absProbeDir,
    cwd: execCwd,
  })

  const commandsToTry: readonly string[] =
    input.runtime === 'node'
      ? [process.execPath]
      : process.platform === 'win32'
        ? ['python', 'python3']
        : ['python3', 'python']

  let lastResult: Awaited<ReturnType<typeof spawnOnce>> | undefined
  for (const bin of commandsToTry) {
    const res = await spawnOnce(bin, [resolvedScript], {
      cwd: execCwd,
      env,
      timeoutMs: input.timeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
    })
    lastResult = res
    if (res.spawnErrorCode === 'ENOENT' && !res.aborted) {
      continue
    }
    break
  }

  if (!lastResult) {
    return { ok: false, triggered: false, error: `No executable available for runtime "${input.runtime}"` }
  }

  if (lastResult.error) {
    return {
      ok: false,
      triggered: false,
      ...(lastResult.aborted ? { aborted: true } : {}),
      exitCode: lastResult.exitCode,
      error: lastResult.error,
    }
  }

  if (lastResult.exitCode !== 0) {
    const detail = lastResult.stderr.trim() || lastResult.stdout.trim() || `exit code ${String(lastResult.exitCode)}`
    return {
      ok: false,
      triggered: false,
      exitCode: lastResult.exitCode,
      error: `Probe exited with code ${String(lastResult.exitCode)}: ${detail.slice(0, 240)}`,
    }
  }

  const parsed = parseProbeStdout(lastResult.stdout)
  if (!parsed.ok) {
    return {
      ok: false,
      triggered: false,
      exitCode: lastResult.exitCode,
      error: parsed.error,
    }
  }

  return {
    ok: true,
    triggered: parsed.triggered,
    exitCode: lastResult.exitCode,
    ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
    ...(parsed.payload !== undefined ? { payload: parsed.payload } : {}),
  }
}
