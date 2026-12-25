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
  'write',
  'edit',
  'multi_edit',
  'write_file',
  'edit_file',
  'str_replace_editor',
  'fs_write',
  'fs_edit',
  'patch_file',
  'apply_patch',
  'create_file',
  'delete_file',
  'remove_file',
  'rm_file',
  'move_file',
  'rename_file',
  'mkdir',
  'make_directory',
])

const PRIVILEGED_TRIGGER_MUTATION_TOOLS = new Set([
  'trigger_write_probe',
  'trigger_create',
  'trigger_update',
  'trigger_delete',
])

export function isPrivilegedTriggerMutationTool(toolName: string): boolean {
  return PRIVILEGED_TRIGGER_MUTATION_TOOLS.has(toolName.trim().toLowerCase())
}

const SANDBOX_ESCALATION_REASON_RE = /\bescalat(?:e|ing)\s+sandbox\b|\bsandbox_permissions\b/i

/**
 * Detect any `sandbox_permissions` escalation request carried in tool arguments
 * (or surfaced via DSH `approval/request` reason text). Background trigger runs
 * must hard-deny sandbox escalations across ALL modes (`convenient`/`strict`/`custom`).
 */
export function hasSandboxEscalationRequest(
  args: Readonly<Record<string, unknown>> | undefined,
  reason?: string,
): boolean {
  if (args) {
    for (const key of ['sandbox_permissions', 'sandboxPermissions'] as const) {
      if (!(key in args)) continue
      const val = args[key]
      if (val === undefined || val === null || val === false) continue
      if (typeof val === 'string') {
        if (val.trim().length > 0) return true
        continue
      }
      return true
    }
  }
  if (typeof reason === 'string' && SANDBOX_ESCALATION_REASON_RE.test(reason)) {
    return true
  }
  return false
}

const SHELL_TOOLS = new Set([
  'bash',
  'pwsh',
  'powershell',
  'shell',
  'run_command',
  'exec',
  'terminal',
  'cmd',
  'sh',
  'zsh',
])

const DESTRUCTIVE_COMMAND_PATTERNS: readonly RegExp[] = [
  /\brm\s+-[^\s]*[rf]/i,
  /\bdel\s+\/[sqf]/i,
  /\brmdir\s+\/s/i,
  /\bremove-item\b[^\n]*-(?:recurse|force)/i,
  /\bformat\s+[a-z]:/i,
  /\bshutdown\b/i,
  /\breboot\b/i,
  /\bpoweroff\b/i,
  /\bstop-computer\b/i,
  /\brestart-computer\b/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
  /\bdiskpart\b/i,
  /\bbcdedit\b/i,
  /\breg\s+(?:delete|add)\b/i,
  /\b(?:sudo|doas|runas)\b/i,
  /\bsu\s+(?:-|root\b)/i,
  /\b(?:chmod\s+(?:-R\b|[^\n]*\b777\b)|chown\b|icacls\b|takeown\b)/i,
  /\bgit\s+(?:push\s+[^\n]*(?:--force\b|-f\b)|reset\s+--hard\b|clean\s+-[^\s]*f)/i,
  /\b(?:invoke-expression|iex)\b/i,
  /\b(?:curl|wget|irm|iwr|invoke-webrequest|invoke-restmethod)\b[^\n|]*\|\s*(?:ba|z|da|a)?sh\b/i,
  /\b(?:curl|wget|irm|iwr|invoke-webrequest|invoke-restmethod)\b[^\n|]*\|\s*(?:pwsh|powershell|iex|invoke-expression)\b/i,
  /\b(?:kill\s+-9|pkill|taskkill\s+\/f)\b/i,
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

function extractApplyPatchPaths(patchText: string): string[] {
  const paths: string[] = []
  const re = /^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.+)$/gim
  for (const match of patchText.matchAll(re)) {
    const p = match[1]?.trim()
    if (p) paths.push(p)
  }
  return paths
}

function extractCandidatePaths(
  args: Readonly<Record<string, unknown>> | undefined,
  toolName?: string,
): string[] {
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
    'workdir',
    'workingDirectory',
    'destination',
    'dest',
    'src',
    'source',
    'target',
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
  const lowerTool = toolName?.trim().toLowerCase() ?? ''
  if (lowerTool === 'apply_patch' || lowerTool === 'patch_file' || lowerTool.includes('patch')) {
    for (const patchKey of ['input', 'patch'] as const) {
      const raw = args[patchKey]
      if (typeof raw === 'string' && raw.trim().length > 0) {
        paths.push(...extractApplyPatchPaths(raw))
      }
    }
  }
  return paths
}

function extractExplicitShellWorkdirs(
  args: Readonly<Record<string, unknown>> | undefined,
): string[] {
  if (!args) return []
  const dirs: string[] = []
  for (const k of ['workdir', 'cwd', 'workingDirectory'] as const) {
    const v = args[k]
    if (typeof v === 'string' && v.trim().length > 0) {
      dirs.push(v.trim())
    }
  }
  return dirs
}

function isHighRiskShellCommand(command: string): boolean {
  return splitShellSubCommands(command).some(seg =>
    DESTRUCTIVE_COMMAND_PATTERNS.some(re => re.test(seg)),
  )
}

function evaluateWritePathBoundary(
  policy: TriggerPolicy,
  ruleCwd: string | undefined,
  toolName: string,
  candidatePaths: readonly string[],
): { readonly allowed: boolean; readonly reason?: string } {
  const explicitAllowWriteRoots =
    policy.allowWritePaths && policy.allowWritePaths.length > 0 ? policy.allowWritePaths : undefined
  const trimmedCwd = ruleCwd?.trim() || undefined
  const allowedRoots = explicitAllowWriteRoots ?? (trimmedCwd ? [trimmedCwd] : [])

  if (allowedRoots.length === 0) {
    return {
      allowed: false,
      reason: `Trigger rule policy blocks local file write tool "${toolName}" because neither rule workspace (cwd) nor policy.allowWritePaths is configured.`,
    }
  }
  if (candidatePaths.length === 0) {
    return {
      allowed: false,
      reason: `Trigger rule policy requires explicit target paths inside ${explicitAllowWriteRoots ? 'policy.allowWritePaths' : `rule workspace "${trimmedCwd}"`} for write tool "${toolName}".`,
    }
  }
  if (!candidatePaths.every(p => isPathWithinAnyRoot(p, allowedRoots, trimmedCwd))) {
    return {
      allowed: false,
      reason: explicitAllowWriteRoots
        ? `Trigger rule policy restricts write tool "${toolName}" to configured allowWritePaths.`
        : `Trigger rule policy restricts write tool "${toolName}" to rule workspace "${trimmedCwd}" (paths outside workspace must be explicitly listed in allowWritePaths).`,
    }
  }
  return { allowed: true }
}

function evaluateShellWorkdirBoundary(
  policy: TriggerPolicy,
  ruleCwd: string | undefined,
  toolName: string,
  shellWorkdirs: readonly string[],
): { readonly allowed: boolean; readonly reason?: string } {
  if (shellWorkdirs.length === 0) return { allowed: true }
  const trimmedCwd = ruleCwd?.trim() || undefined
  const allowedRoots: string[] = [
    ...(trimmedCwd ? [trimmedCwd] : []),
    ...(policy.allowWritePaths ?? []),
    ...(policy.allowReadPaths ?? []),
  ]
  if (allowedRoots.length === 0) {
    return {
      allowed: false,
      reason: `Trigger rule policy blocks shell tool "${toolName}" workdir outside configured workspace (no cwd or allow paths configured).`,
    }
  }
  if (!shellWorkdirs.every(d => isPathWithinAnyRoot(d, allowedRoots, trimmedCwd))) {
    return {
      allowed: false,
      reason: `Trigger rule policy blocks shell tool "${toolName}" workdir outside allowed workspace paths.`,
    }
  }
  return { allowed: true }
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
    } else if (data.arguments && typeof data.arguments === 'object' && !Array.isArray(data.arguments)) {
      return data.arguments as Record<string, unknown>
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
  const { policy, ruleCwd, toolName, toolArgs, reason } = input
  const candidatePaths = extractCandidatePaths(toolArgs, toolName)
  const candidateCommand = extractCandidateCommand(toolArgs)
  const shellWorkdirs = extractExplicitShellWorkdirs(toolArgs)
  const cls = classifyTool(toolName)

  // 1. Privileged trigger mutation tools are NEVER permitted in background trigger runs
  // across ALL modes (including default `convenient`), regardless of `policy.allowTools`.
  if (cls.isPrivilegedTriggerMutation) {
    return {
      denied: true,
      reason: `Background trigger runs cannot invoke privileged trigger mutation tool "${toolName}" or modify trigger policies/probe scripts.`,
    }
  }

  // 1b. Sandbox permission escalation (`sandbox_permissions`) is NEVER permitted in background
  // trigger runs across ALL modes (`convenient`, `strict`, `custom`), even with `allowTools: ['*']`.
  if (hasSandboxEscalationRequest(toolArgs, reason)) {
    return {
      denied: true,
      reason: `Background trigger runs cannot request sandbox_permissions escalation for tool "${toolName}".`,
    }
  }

  // 2. Explicit deny rules ALWAYS block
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

  // 3. Explicit allowReadPaths hard boundary (symmetrical across all modes)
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

  // 4. Hard write-path boundary across ALL modes (including `convenient` and `allowTools`):
  // writes must stay inside `policy.allowWritePaths` (if configured) or `ruleCwd`.
  // When NEITHER `ruleCwd` NOR `policy.allowWritePaths` is configured, block all local file writes!
  if (cls.isWriteTool) {
    const writeBoundary = evaluateWritePathBoundary(policy, ruleCwd, toolName, candidatePaths)
    if (!writeBoundary.allowed) {
      return {
        denied: true,
        ...(writeBoundary.reason ? { reason: writeBoundary.reason } : {}),
      }
    }
  }

  // 5. Shell tool guardrails (high-risk commands, missing command, out-of-scope workdir)
  if (cls.isShellTool) {
    const workdirBoundary = evaluateShellWorkdirBoundary(policy, ruleCwd, toolName, shellWorkdirs)
    if (!workdirBoundary.allowed) {
      return {
        denied: true,
        ...(workdirBoundary.reason ? { reason: workdirBoundary.reason } : {}),
      }
    }
    if (candidateCommand === null) {
      return {
        denied: true,
        reason: `Trigger rule policy blocks shell tool "${toolName}" without an explicit command string.`,
      }
    }
    if (
      !matchesAllowCommand(candidateCommand, policy.allowCommands) &&
      isHighRiskShellCommand(candidateCommand)
    ) {
      return {
        denied: true,
        reason: `Trigger rule policy blocks high-risk/destructive shell command "${candidateCommand.slice(0, 120)}".`,
      }
    }
  }

  // 6. In `strict` or `custom` mode, block disallowed tools up-front even if DSH would auto-allow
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
 * Explicit deny rules, privileged tool blocks, sandbox escalation blocks, and write-path
 * boundaries always win before allow/mode defaults. Fails closed (`'rejected'`) on unknown
 * or privileged approval requests in ALL modes including `convenient`.
 */
export function evaluateTriggerApprovalPolicy(
  input: TriggerPolicyEvaluationInput,
): TriggerApprovalOutcome {
  const { policy, ruleCwd, toolName, toolArgs, reason } = input
  const candidatePaths = extractCandidatePaths(toolArgs, toolName)
  const candidateCommand = extractCandidateCommand(toolArgs)
  const shellWorkdirs = extractExplicitShellWorkdirs(toolArgs)
  const cls = classifyTool(toolName)

  // 1. Privileged trigger mutation tools are NEVER auto-approved in background trigger runs
  // across ALL modes, even if `policy.allowTools` includes them or `*`.
  if (cls.isPrivilegedTriggerMutation) {
    return 'rejected'
  }

  // 1b. Sandbox permission escalation (`sandbox_permissions`) is NEVER auto-approved
  // across ALL modes, even if `policy.allowTools` or `policy.allowCommands` includes `*`.
  if (hasSandboxEscalationRequest(toolArgs, reason)) {
    return 'rejected'
  }

  // 2. Explicit deny rules ALWAYS take precedence across all modes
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

  // 3. Hard path boundary checks (symmetrical for read & write across ALL modes, BEFORE allowTools!)
  if (cls.isFsReadTool && policy.allowReadPaths && policy.allowReadPaths.length > 0) {
    if (
      candidatePaths.length > 0 &&
      candidatePaths.every(p => isPathWithinAnyRoot(p, policy.allowReadPaths!, ruleCwd))
    ) {
      return 'allowed-once'
    }
    return 'rejected'
  }
  if (cls.isWriteTool) {
    const writeBoundary = evaluateWritePathBoundary(policy, ruleCwd, toolName, candidatePaths)
    if (!writeBoundary.allowed) {
      return 'rejected'
    }
    if (policy.allowWritePaths && policy.allowWritePaths.length > 0) {
      return 'allowed-once'
    }
  }
  if (cls.isShellTool) {
    const workdirBoundary = evaluateShellWorkdirBoundary(policy, ruleCwd, toolName, shellWorkdirs)
    if (!workdirBoundary.allowed) {
      return 'rejected'
    }
  }

  // 4. Explicit allow rules
  const explicitlyAllowedTool = matchesToolPattern(toolName, policy.allowTools)
  const explicitlyAllowedCommand =
    candidateCommand !== null && matchesAllowCommand(candidateCommand, policy.allowCommands)

  if (explicitlyAllowedTool) {
    if (cls.isShellTool) {
      if (candidateCommand === null) return 'rejected'
      if (policy.allowCommands && policy.allowCommands.length > 0 && !explicitlyAllowedCommand) {
        return 'rejected'
      }
      if (!explicitlyAllowedCommand && isHighRiskShellCommand(candidateCommand)) {
        return 'rejected'
      }
    }
    return 'allowed-once'
  }
  if (cls.isShellTool && explicitlyAllowedCommand) {
    return 'allowed-once'
  }

  // 5. Mode-specific defaults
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
    if (cls.isWriteTool) {
      // `evaluateWritePathBoundary` above already verified explicit paths inside `ruleCwd` / `allowWritePaths`.
      return 'allowed-once'
    }
    return 'rejected'
  }

  // `convenient` (default): frictionless for safe reads, in-workspace writes (already verified above),
  // and non-high-risk workspace shell commands; fails closed (`'rejected'`) on missing-command shell,
  // high-risk shell, out-of-scope writes, sandbox escalations, and uncategorized/privileged tools!
  if (cls.isNonFsSafeReadTool || cls.isFsReadTool) {
    return 'allowed-once'
  }
  if (cls.isWriteTool) {
    return 'allowed-once'
  }
  if (cls.isShellTool) {
    if (candidateCommand === null || isHighRiskShellCommand(candidateCommand)) {
      return 'rejected'
    }
    return 'allowed-once'
  }

  return 'rejected'
}
