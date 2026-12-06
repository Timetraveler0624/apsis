import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { TriggerPolicy } from './types.js'

export type TriggerApprovalOutcome = 'allowed-once' | 'rejected' | 'delegate'

export interface TriggerPolicyEvaluationInput {
  readonly policy: TriggerPolicy
  readonly ruleCwd?: string
  readonly toolName: string
  readonly toolArgs?: Readonly<Record<string, unknown>>
  readonly reason?: string
}

export interface TriggerPreExecuteDecision {
  readonly denied: boolean
  readonly reason?: string
}

const FS_READ_TOOLS = new Set([
  'read_file',
  'read',
  'list_dir',
  'ls',
  'glob',
  'grep',
  'search_files',
  'fs_read',
  'fs_list',
  'fs_search',
])

const NON_FS_SAFE_READ_TOOLS = new Set([
  'web_search',
  'web_fetch',
  'trigger_control',
  'trigger_list',
  'trigger_logs',
  'memory_search',
  'memory_read',
])

const WORKSPACE_WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'str_replace_editor',
  'fs_write',
  'fs_edit',
  'patch_file',
  'apply_patch',
  'create_file',
])

const PRIVILEGED_TRIGGER_MUTATION_TOOLS = new Set([
  'trigger_write_probe',
  'trigger_create',
  'trigger_update',
  'trigger_delete',
])

const SHELL_TOOLS = new Set([
  'bash',
  'pwsh',
  'powershell',
  'shell',
  'run_command',
  'exec',
  'terminal',
])

const DESTRUCTIVE_COMMAND_PATTERNS: readonly RegExp[] = [
  /\brm\s+-[^\s]*[rf]/i,
  /\bdel\s+\/[sqf]/i,
  /\brmdir\s+\/s/i,
  /\bremove-item\b[^\n]*-recurse/i,
  /\bformat\s+[a-z]:/i,
  /\bshutdown\b/i,
  /\bmkfs\b/i,
]

const SHELL_CHAINING_RE = /(?:&&|\|\||[;|`\r\n]|\$\()/

/**
 * Resolve a path through its deepest existing ancestor via `realpathSync` so
 * symlink escapes and non-existent leaf targets are normalized consistently.
 * Preserves case sensitivity on POSIX and folds case only on `win32`.
 */
export function resolveCanonicalPolicyPath(rawPath: string, baseCwd?: string): string {
  const trimmed = rawPath.trim()
  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseCwd ?? process.cwd(), trimmed)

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

function isContainedInNormalizedRoot(normTarget: string, normRoot: string): boolean {
  if (normTarget === normRoot) return true
  const rel = relative(normRoot, normTarget)
  if (!rel || isAbsolute(rel)) return false
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) return false
  return true
}

export function isPathWithinAnyRoot(
  targetPath: string,
  roots: readonly string[],
  baseCwd?: string,
): boolean {
  if (roots.length === 0) return false
  const normTarget = resolveCanonicalPolicyPath(targetPath, baseCwd)
  for (const root of roots) {
    if (!root || !root.trim()) continue
    const normRoot = resolveCanonicalPolicyPath(root, baseCwd)
    if (isContainedInNormalizedRoot(normTarget, normRoot)) {
      return true
    }
  }
  return false
}

function normalizeForPlatformMatch(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

function matchesToolPattern(toolName: string, patterns: readonly string[] | undefined): boolean {
  if (!patterns || patterns.length === 0) return false
  const normTool = normalizeForPlatformMatch(toolName.trim())
  for (const raw of patterns) {
    const p = normalizeForPlatformMatch(raw.trim())
    if (!p) continue
    if (p === '*' || p === normTool) return true
    if (p.endsWith('*') && normTool.startsWith(p.slice(0, -1))) return true
  }
  return false
}

function matchesSingleCommandPattern(
  command: string,
  patterns: readonly string[] | undefined,
): boolean {
  if (!patterns || patterns.length === 0) return false
  const normCmd = normalizeForPlatformMatch(command.trim())
  if (!normCmd) return false
  for (const raw of patterns) {
    const p = normalizeForPlatformMatch(raw.trim())
    if (!p) continue
    if (p === '*') return true
    if (p.endsWith('*')) {
      const prefix = p.slice(0, -1)
      if (normCmd.startsWith(prefix)) return true
    } else if (normCmd === p) {
      return true
    }
  }
  return false
}

/**
 * Split a compound shell command into individual sub-command segments, unwrapping
 * common shell invocation wrappers (`cmd /c`, `sh -c`, `bash -c`, `pwsh -c`, `powershell -Command`)
 * so `denyCommands` catches chained/wrapped commands reliably.
 */
function splitShellSubCommands(command: string): string[] {
  const results = new Set<string>()
  const queue: string[] = [command.trim()]

  const unwrapWrapper = (segment: string): string | null => {
    const match =
      /^(?:cmd(?:\.exe)?\s+\/[ck]|(?:ba|z|da|a)?sh\s+-[a-z]*c|pwsh(?:\.exe)?\s+-(?:c|command)|powershell(?:\.exe)?\s+-(?:c|command))\s+(.+)$/i.exec(
        segment,
      )
    if (!match?.[1]) return null
    let inner = match[1].trim()
    if (
      (inner.startsWith('"') && inner.endsWith('"')) ||
      (inner.startsWith("'") && inner.endsWith("'"))
    ) {
      inner = inner.slice(1, -1).trim()
    }
    return inner || null
  }

  while (queue.length > 0 && results.size < 32) {
    const cur = queue.shift()!
    if (!cur) continue
    results.add(cur)

    const unwrapped = unwrapWrapper(cur)
    if (unwrapped && !results.has(unwrapped)) {
      queue.push(unwrapped)
    }

    // Extract `$(...)` and backtick substitutions
    for (const m of cur.matchAll(/\$\(([^)]+)\)/g)) {
      const sub = m[1]?.trim()
      if (sub && !results.has(sub)) queue.push(sub)
    }
    for (const m of cur.matchAll(/`([^`]+)`/g)) {
      const sub = m[1]?.trim()
      if (sub && !results.has(sub)) queue.push(sub)
    }

    // Split on top-level command chain separators
    const parts = cur
      .split(/\s*(?:&&|\|\||;|\||\r?\n)\s*/)
      .map(s => s.trim())
      .filter(Boolean)
    if (parts.length > 1) {
      for (const part of parts) {
        if (!results.has(part)) queue.push(part)
      }
    }
  }

  return [...results]
}

function matchesDenyCommand(command: string, patterns: readonly string[] | undefined): boolean {
  if (!patterns || patterns.length === 0) return false
  const segments = splitShellSubCommands(command)
  for (const seg of segments) {
    if (matchesSingleCommandPattern(seg, patterns)) return true
    // Also match first token / prefix when deny entry is a bare command name (e.g. `rm` denies `rm -rf /`)
    const normSeg = normalizeForPlatformMatch(seg.trim())
    for (const raw of patterns) {
      const p = normalizeForPlatformMatch(raw.trim())
      if (!p || p.endsWith('*')) continue
      if (normSeg.startsWith(`${p} `) || normSeg.startsWith(`${p}\t`)) {
        return true
      }
    }
  }
  return false
}

function matchesAllowCommand(command: string, patterns: readonly string[] | undefined): boolean {
  if (!patterns || patterns.length === 0) return false
  const trimmed = command.trim()
  if (!trimmed) return false
  // Never allow chained/subshell commands via `allowCommands`
  if (SHELL_CHAINING_RE.test(trimmed)) {
    return false
  }
  return matchesSingleCommandPattern(trimmed, patterns)
}

function extractCandidatePaths(args: Readonly<Record<string, unknown>> | undefined): string[] {
  if (!args) return []
  const paths: string[] = []
  const keys = [
    'path',
    'Path',
    'file_path',
    'filePath',
    'targetPath',
    'target_path',
    'dir',
    'directory',
    'cwd',
    'destination',
    'src',
  ]
  for (const k of keys) {
    const v = args[k]
    if (typeof v === 'string' && v.trim().length > 0) {
      paths.push(v.trim())
    }
  }
  if (Array.isArray(args.paths)) {
    for (const item of args.paths) {
      if (typeof item === 'string' && item.trim().length > 0) paths.push(item.trim())
    }
  }
  return paths
}

function extractCandidateCommand(args: Readonly<Record<string, unknown>> | undefined): string | null {
  if (!args) return null
  for (const k of ['command', 'cmd', 'script', 'commandLine', 'CommandLine']) {
    const v = args[k]
    if (typeof v === 'string' && v.trim().length > 0) return v.trim()
  }
  return null
}

function classifyTool(toolName: string): {
  readonly isFsReadTool: boolean
  readonly isNonFsSafeReadTool: boolean
  readonly isWriteTool: boolean
  readonly isShellTool: boolean
  readonly isPrivilegedTriggerMutation: boolean
} {
  const lowerTool = toolName.trim().toLowerCase()
  const isPrivilegedTriggerMutation = PRIVILEGED_TRIGGER_MUTATION_TOOLS.has(lowerTool)
  const isShellTool = SHELL_TOOLS.has(lowerTool)
  const isWriteTool =
    !isPrivilegedTriggerMutation &&
    (WORKSPACE_WRITE_TOOLS.has(lowerTool) ||
      lowerTool.includes('write') ||
      lowerTool.includes('edit') ||
      lowerTool.includes('patch'))
  const isNonFsSafeReadTool = NON_FS_SAFE_READ_TOOLS.has(lowerTool)
  const isFsReadTool =
    !isNonFsSafeReadTool &&
    !isWriteTool &&
    !isPrivilegedTriggerMutation &&
    (FS_READ_TOOLS.has(lowerTool) ||
      lowerTool.includes('read') ||
      lowerTool.includes('list') ||
      lowerTool.includes('search'))
  return {
    isFsReadTool,
    isNonFsSafeReadTool,
    isWriteTool,
    isShellTool,
    isPrivilegedTriggerMutation,
  }
}

/**
 * Look up the tool call arguments for `callId` from a session's event log
 * (reverse scan so the matching `tool/call` event is found in O(tail)).
 */
export function findToolCallArgsByCallId(
  events: readonly SessionEvent[],
  callId: string | undefined,
): Record<string, unknown> | undefined {
  if (!callId) return undefined
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (!ev || ev.type !== 'tool/call') continue
    const data = ev.data as { callId?: unknown; arguments?: unknown } | undefined
    if (data?.callId !== callId) continue
    if (typeof data.arguments === 'string') {
      try {
        const parsed = JSON.parse(data.arguments) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        return undefined
      }
    }
    return undefined
  }
  return undefined
}

/**
 * Evaluate hard policy denials for DSH `tools/pre-execute`.
 * Enforces explicit deny rules (`denyTools`, `denyPaths`, `denyCommands`),
 * path boundaries (`allowReadPaths`, `allowWritePaths`, fail-closed `ruleCwd` writes),
 * and `strict` mode boundaries BEFORE DSH can auto-allow workspace tools.
 */
export function evaluateTriggerPreExecutePolicy(
  input: TriggerPolicyEvaluationInput,
): TriggerPreExecuteDecision {
  const { policy, ruleCwd, toolName, toolArgs } = input
  const candidatePaths = extractCandidatePaths(toolArgs)
  const candidateCommand = extractCandidateCommand(toolArgs)
  const cls = classifyTool(toolName)

  // 1. Explicit deny rules ALWAYS block
  if (matchesToolPattern(toolName, policy.denyTools)) {
    return { denied: true, reason: `Trigger rule policy denies tool "${toolName}".` }
  }
  if (policy.denyPaths && policy.denyPaths.length > 0 && candidatePaths.length > 0) {
    for (const p of candidatePaths) {
      if (isPathWithinAnyRoot(p, policy.denyPaths, ruleCwd)) {
        return { denied: true, reason: `Trigger rule policy denies path "${p}".` }
      }
    }
  }
  if (candidateCommand !== null && matchesDenyCommand(candidateCommand, policy.denyCommands)) {
    return { denied: true, reason: `Trigger rule policy denies shell command "${candidateCommand.slice(0, 120)}".` }
  }

  // 2. Explicit allowReadPaths / allowWritePaths hard boundaries (symmetrical across all modes)
  if (cls.isFsReadTool && policy.allowReadPaths && policy.allowReadPaths.length > 0) {
    if (
      candidatePaths.length === 0 ||
      !candidatePaths.every(p => isPathWithinAnyRoot(p, policy.allowReadPaths!, ruleCwd))
    ) {
      return {
        denied: true,
        reason: `Trigger rule policy restricts read tool "${toolName}" to configured allowReadPaths.`,
      }
    }
  }
  if (cls.isWriteTool && policy.allowWritePaths && policy.allowWritePaths.length > 0) {
    if (
      candidatePaths.length === 0 ||
      !candidatePaths.every(p => isPathWithinAnyRoot(p, policy.allowWritePaths!, ruleCwd))
    ) {
      return {
        denied: true,
        reason: `Trigger rule policy restricts write tool "${toolName}" to configured allowWritePaths.`,
      }
    }
  }

  // 3. Fail-closed write path check when `ruleCwd` is set without explicit `allowWritePaths`
  if (cls.isWriteTool && ruleCwd && (!policy.allowWritePaths || policy.allowWritePaths.length === 0)) {
    if (
      candidatePaths.length === 0 ||
      !candidatePaths.every(p => isPathWithinAnyRoot(p, [ruleCwd], ruleCwd))
    ) {
      return {
        denied: true,
        reason: `Trigger rule policy restricts write tool "${toolName}" to rule workspace "${ruleCwd}" (paths must be explicit and inside workspace).`,
      }
    }
  }

  // 4. Destructive shell commands in `convenient` mode
  if (
    cls.isShellTool &&
    candidateCommand !== null &&
    !matchesAllowCommand(candidateCommand, policy.allowCommands) &&
    splitShellSubCommands(candidateCommand).some(seg =>
      DESTRUCTIVE_COMMAND_PATTERNS.some(re => re.test(seg)),
    )
  ) {
    return {
      denied: true,
      reason: `Trigger rule policy blocks destructive shell command "${candidateCommand.slice(0, 120)}".`,
    }
  }

  // 5. In `strict` or `custom` mode, block disallowed tools up-front even if DSH would auto-allow
  if (policy.mode === 'strict' || policy.mode === 'custom') {
    const decision = evaluateTriggerApprovalPolicy(input)
    if (decision === 'rejected') {
      return {
        denied: true,
        reason: `Trigger rule policy (${policy.mode}) does not permit tool "${toolName}".`,
      }
    }
  }

  return { denied: false }
}

/**
 * Evaluate a trigger rule's structured `TriggerPolicy` for a DSH `approval/request` event.
 * Explicit deny rules always win before allow/mode defaults.
 */
export function evaluateTriggerApprovalPolicy(
  input: TriggerPolicyEvaluationInput,
): TriggerApprovalOutcome {
  const { policy, ruleCwd, toolName, toolArgs } = input
  const candidatePaths = extractCandidatePaths(toolArgs)
  const candidateCommand = extractCandidateCommand(toolArgs)
  const cls = classifyTool(toolName)

  // 1. Explicit deny rules ALWAYS take precedence across all modes
  if (matchesToolPattern(toolName, policy.denyTools)) {
    return 'rejected'
  }
  if (policy.denyPaths && policy.denyPaths.length > 0 && candidatePaths.length > 0) {
    for (const p of candidatePaths) {
      if (isPathWithinAnyRoot(p, policy.denyPaths, ruleCwd)) {
        return 'rejected'
      }
    }
  }
  if (candidateCommand !== null && matchesDenyCommand(candidateCommand, policy.denyCommands)) {
    return 'rejected'
  }

  // 2. Hard path boundary checks (symmetrical for read & write across ALL modes!)
  if (cls.isFsReadTool && policy.allowReadPaths && policy.allowReadPaths.length > 0) {
    if (
      candidatePaths.length > 0 &&
      candidatePaths.every(p => isPathWithinAnyRoot(p, policy.allowReadPaths!, ruleCwd))
    ) {
      return 'allowed-once'
    }
    return 'rejected'
  }
  if (cls.isWriteTool && policy.allowWritePaths && policy.allowWritePaths.length > 0) {
    if (
      candidatePaths.length > 0 &&
      candidatePaths.every(p => isPathWithinAnyRoot(p, policy.allowWritePaths!, ruleCwd))
    ) {
      return 'allowed-once'
    }
    return 'rejected'
  }

  // 3. Explicit allow rules
  const explicitlyAllowedTool = matchesToolPattern(toolName, policy.allowTools)
  const explicitlyAllowedCommand =
    candidateCommand !== null && matchesAllowCommand(candidateCommand, policy.allowCommands)

  if (explicitlyAllowedTool) {
    if (cls.isShellTool && policy.allowCommands && policy.allowCommands.length > 0 && !explicitlyAllowedCommand) {
      return 'rejected'
    }
    return 'allowed-once'
  }
  if (cls.isShellTool && explicitlyAllowedCommand) {
    return 'allowed-once'
  }

  // Privileged trigger-mutation tools (`trigger_write_probe`, etc.) are NEVER silently auto-approved
  // in background wake runs unless explicitly listed in `policy.allowTools`.
  if (cls.isPrivilegedTriggerMutation) {
    return 'rejected'
  }

  // 4. Mode-specific defaults
  if (policy.mode === 'strict') {
    return 'rejected'
  }

  if (policy.mode === 'custom') {
    if (cls.isNonFsSafeReadTool) {
      return 'allowed-once'
    }
    if (cls.isFsReadTool) {
      return 'allowed-once'
    }
    if (cls.isWriteTool && ruleCwd && !policy.allowWritePaths) {
      if (candidatePaths.length === 0) return 'rejected'
      return candidatePaths.every(p => isPathWithinAnyRoot(p, [ruleCwd], ruleCwd))
        ? 'allowed-once'
        : 'rejected'
    }
    return 'rejected'
  }

  // `convenient` (default): frictionless for chat + workspace read/write, rejects destructive shell & pathless out-of-scope writes
  if (cls.isNonFsSafeReadTool || cls.isFsReadTool) {
    return 'allowed-once'
  }
  if (cls.isWriteTool) {
    if (!ruleCwd) return 'allowed-once'
    if (candidatePaths.length === 0) return 'rejected'
    return candidatePaths.every(p => isPathWithinAnyRoot(p, [ruleCwd], ruleCwd))
      ? 'allowed-once'
      : 'rejected'
  }
  if (cls.isShellTool) {
    if (
      candidateCommand &&
      splitShellSubCommands(candidateCommand).some(seg =>
        DESTRUCTIVE_COMMAND_PATTERNS.some(re => re.test(seg)),
      )
    ) {
      return 'rejected'
    }
    return 'allowed-once'
  }

  return 'allowed-once'
}
