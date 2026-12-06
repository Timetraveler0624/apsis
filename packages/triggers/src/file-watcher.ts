import { existsSync, realpathSync, watch, type FSWatcher } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export interface FileWatchBatchEvent {
  readonly ruleId: string
  readonly watchRoot: string
  readonly changedPaths: readonly string[]
  readonly detectedAt: number
}

export interface FileWatchGuardOptions {
  readonly dshHomeDir: string
  readonly outputDirExclude?: readonly string[]
  /** Base directory used to resolve relative `watchPath` or relative `outputDirExclude` entries. */
  readonly baseDir?: string
}

const DEFAULT_IGNORE_SEGMENTS = new Set(['.git', 'node_modules', '.DS_Store', 'Thumbs.db'])

/**
 * Walk up to the deepest existing ancestor for `realpathSync` and re-join remaining
 * non-existent segments so transient `ENOENT` files (atomic `.tmp` writes/deletes/renames)
 * through symlinks or junctions still resolve identically to existing blocked roots.
 */
function canonicalRealPath(rawPath: string, baseDir?: string): string {
  const trimmed = rawPath.trim()
  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseDir ?? process.cwd(), trimmed)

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

export function isPathInsideOrEqual(
  candidatePath: string,
  blockedRoot: string,
  baseDir?: string,
): boolean {
  const normCandidate = canonicalRealPath(candidatePath, baseDir)
  const normBlocked = canonicalRealPath(blockedRoot, baseDir)
  if (normCandidate === normBlocked) return true
  const rel = relative(normBlocked, normCandidate)
  if (!rel || isAbsolute(rel)) return false
  // Full path-segment boundary check (never misclassify `..cache` as parent escape)
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) return false
  return true
}

/**
 * Mandatory Guardrail #4 (anti-self-loop): block watching `$DSH_HOME` (or any child of `$DSH_HOME`)
 * as well as any directory inside `outputDirExclude`.
 */
export function validateWatchPathAgainstSelfLoop(
  watchPath: string,
  guard: FileWatchGuardOptions,
): { readonly allowed: true; readonly resolvedPath: string } | { readonly allowed: false; readonly reason: string } {
  const trimmed = watchPath.trim()
  if (!trimmed) {
    return { allowed: false, reason: 'Watch path cannot be empty.' }
  }
  const resolvedPath = isAbsolute(trimmed)
    ? resolve(trimmed)
    : resolve(guard.baseDir ?? process.cwd(), trimmed)

  if (isPathInsideOrEqual(resolvedPath, guard.dshHomeDir)) {
    return {
      allowed: false,
      reason: `Refusing to watch "${resolvedPath}": watching inside $DSH_HOME ("${guard.dshHomeDir}") is blocked to prevent self-triggering loops.`,
    }
  }
  const excludeBase = guard.baseDir ?? resolvedPath
  for (const excluded of guard.outputDirExclude ?? []) {
    if (!excluded.trim()) continue
    if (isPathInsideOrEqual(resolvedPath, excluded, excludeBase)) {
      return {
        allowed: false,
        reason: `Refusing to watch "${resolvedPath}": directory overlaps rule outputDirExclude ("${excluded}").`,
      }
    }
  }
  return { allowed: true, resolvedPath }
}

function matchesIgnorePattern(relPath: string, patterns: readonly string[] | undefined): boolean {
  const normalized = relPath.replace(/\\/g, '/')
  const segments = normalized.split('/').filter(Boolean)
  for (const seg of segments) {
    if (DEFAULT_IGNORE_SEGMENTS.has(seg)) return true
  }
  if (!patterns || patterns.length === 0) return false
  for (const raw of patterns) {
    const p = raw.trim().replace(/\\/g, '/')
    if (!p) continue
    if (p.startsWith('*.')) {
      if (normalized.toLowerCase().endsWith(p.slice(1).toLowerCase())) return true
    } else if (p.endsWith('*')) {
      const prefix = p.slice(0, -1).toLowerCase()
      if (normalized.toLowerCase().startsWith(prefix) || segments.some(s => s.toLowerCase().startsWith(prefix))) {
        return true
      }
    } else if (segments.includes(p) || normalized === p || normalized.includes(`/${p}/`)) {
      return true
    }
  }
  return false
}

export interface ManagedRuleFileWatchers {
  syncRule(options: {
    readonly ruleId: string
    readonly enabled: boolean
    readonly watchPaths: readonly string[]
    readonly ignorePatterns?: readonly string[]
    readonly debounceMs: number
    readonly outputDirExclude?: readonly string[]
    readonly ruleCwd?: string
  }): { readonly warnings: readonly string[] }
  unwatchRule(ruleId: string): void
  dispose(): void
}

/**
 * Cross-platform debounced `fs.watch` manager with hard `$DSH_HOME` & `outputDirExclude` anti-self-loop filtering.
 */
export function createRuleFileWatchManager(options: {
  readonly dshHomeDir: string
  readonly onBatch: (event: FileWatchBatchEvent) => void
  readonly warn?: (message: string) => void
}): ManagedRuleFileWatchers {
  interface RuleWatchEntry {
    readonly watchers: FSWatcher[]
    readonly pendingPaths: Set<string>
    timer?: ReturnType<typeof setTimeout>
  }

  const byRule = new Map<string, RuleWatchEntry>()

  const unwatchRule = (ruleId: string): void => {
    const existing = byRule.get(ruleId)
    if (!existing) return
    if (existing.timer !== undefined) clearTimeout(existing.timer)
    for (const w of existing.watchers) {
      try {
        w.close()
      } catch {
        // Ignore close errors
      }
    }
    byRule.delete(ruleId)
  }

  const syncRule: ManagedRuleFileWatchers['syncRule'] = cfg => {
    unwatchRule(cfg.ruleId)
    const warnings: string[] = []
    if (!cfg.enabled || cfg.watchPaths.length === 0) {
      return { warnings }
    }

    const entry: RuleWatchEntry = {
      watchers: [],
      pendingPaths: new Set<string>(),
    }
    const guard: FileWatchGuardOptions = {
      dshHomeDir: options.dshHomeDir,
      ...(cfg.outputDirExclude ? { outputDirExclude: cfg.outputDirExclude } : {}),
      ...(cfg.ruleCwd ? { baseDir: cfg.ruleCwd } : {}),
    }
    const debounceMs = Math.max(100, cfg.debounceMs)

    for (const rawPath of cfg.watchPaths) {
      const check = validateWatchPathAgainstSelfLoop(rawPath, guard)
      if (!check.allowed) {
        warnings.push(check.reason)
        options.warn?.(`[apsis-triggers] ${check.reason}`)
        continue
      }
      if (!existsSync(check.resolvedPath)) {
        const msg = `Watch path does not exist: ${check.resolvedPath}`
        warnings.push(msg)
        options.warn?.(`[apsis-triggers] ${msg}`)
        continue
      }

      const watchRoot = check.resolvedPath
      const excludeBase = cfg.ruleCwd ?? watchRoot
      const handleFsEvent = (_eventType: string, filename: string | Buffer | null): void => {
        const rel = filename ? String(filename) : ''
        const fullPath = rel ? join(watchRoot, rel) : watchRoot
        if (isPathInsideOrEqual(fullPath, options.dshHomeDir)) return
        if (
          cfg.outputDirExclude?.some(
            excluded =>
              excluded.trim().length > 0 &&
              (isPathInsideOrEqual(fullPath, excluded, watchRoot) ||
                (excludeBase !== watchRoot && isPathInsideOrEqual(fullPath, excluded, excludeBase))),
          )
        ) {
          return
        }
        if (rel && matchesIgnorePattern(rel, cfg.ignorePatterns)) return

        entry.pendingPaths.add(fullPath)
        if (entry.timer !== undefined) clearTimeout(entry.timer)
        entry.timer = setTimeout(() => {
          entry.timer = undefined
          const batch = [...entry.pendingPaths].slice(0, 50)
          entry.pendingPaths.clear()
          if (batch.length === 0) return
          options.onBatch({
            ruleId: cfg.ruleId,
            watchRoot,
            changedPaths: batch,
            detectedAt: Date.now(),
          })
        }, debounceMs)
        entry.timer.unref?.()
      }

      try {
        const watcher = watch(watchRoot, { recursive: true }, handleFsEvent)
        watcher.on('error', err => {
          options.warn?.(`[apsis-triggers] File watcher error on "${watchRoot}": ${String(err)}`)
        })
        entry.watchers.push(watcher)
      } catch {
        // Fallback for Linux filesystems / older runtimes where recursive watch throws ERR_FEATURE_UNAVAILABLE_ON_PLATFORM
        try {
          const watcher = watch(watchRoot, { recursive: false }, handleFsEvent)
          watcher.on('error', err => {
            options.warn?.(`[apsis-triggers] File watcher error on "${watchRoot}": ${String(err)}`)
          })
          entry.watchers.push(watcher)
        } catch (fallbackErr) {
          const msg = `Failed to watch "${watchRoot}": ${String(fallbackErr)}`
          warnings.push(msg)
          options.warn?.(`[apsis-triggers] ${msg}`)
        }
      }
    }

    if (entry.watchers.length > 0) {
      byRule.set(cfg.ruleId, entry)
    }
    return { warnings }
  }

  return {
    syncRule,
    unwatchRule,
    dispose() {
      for (const ruleId of [...byRule.keys()]) {
        unwatchRule(ruleId)
      }
    },
  }
}
