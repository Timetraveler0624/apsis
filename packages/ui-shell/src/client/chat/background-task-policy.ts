import type { ApsisShellLocaleKey, ShellTranslate } from '../i18n.js'

export type ApsisBackgroundTaskVisibilityLike = 'user' | 'internal'

export interface BackgroundTaskPolicyInput {
  readonly kind?: string | null
  readonly label?: string | null
  readonly visibility?: ApsisBackgroundTaskVisibilityLike | string | null
}

/**
 * Defense-in-depth set of mechanical internal housekeeping / synchronous CRUD mutex
 * task kinds that must stay silent in everyday user-facing surfaces even if a snapshot
 * arrives without an explicit `visibility` flag.
 */
const INTERNAL_BACKGROUND_TASK_KINDS: ReadonlySet<string> = new Set([
  'memory:normalize-tags',
  'memory:handoff',
  'memory:derived-repair',
  'memory:archive-expired',
  'memory:turn-replacement',
  'memory:quick-note',
  'memory:remember',
  'memory:remember-shared',
  'memory:update-item',
  'memory:forget-item',
  'memory:delete-session',
  'memory:import-bundle',
  'memory:review-growth-proposal',
  'memory:evaluate-growth-proposal',
  'memory:propose-growth-draft',
  'memory:rollback-persona-version',
])

const KNOWN_TASK_KIND_LOCALE_KEYS: Readonly<Record<string, ApsisShellLocaleKey>> = {
  dreaming: 'settings.budget.category.memoryDreaming',
  'memory:dreaming': 'settings.budget.category.memoryDreaming',
  'memory.dreaming': 'settings.budget.category.memoryDreaming',
  'memory:normalize-tags': 'settings.budget.taskKind.memoryNormalizeTags',
  'memory:handoff': 'settings.budget.taskKind.memoryHandoff',
  'memory:derived-repair': 'settings.budget.taskKind.memoryDerivedRepair',
  'memory:archive-expired': 'settings.budget.taskKind.memoryArchiveExpired',
  'memory:turn-replacement': 'settings.budget.taskKind.memoryTurnReplacement',
  'memory:quick-note': 'settings.budget.taskKind.memoryQuickNote',
  'memory:remember': 'settings.budget.taskKind.memoryRemember',
  'memory:remember-shared': 'settings.budget.taskKind.memoryRememberShared',
  'memory:update-item': 'settings.budget.taskKind.memoryUpdateItem',
  'memory:forget-item': 'settings.budget.taskKind.memoryForgetItem',
  'memory:delete-session': 'settings.budget.taskKind.memoryDeleteSession',
  'memory:import-bundle': 'settings.budget.taskKind.memoryImportBundle',
  'memory:review-growth-proposal': 'settings.budget.taskKind.memoryReviewGrowth',
  'memory:evaluate-growth-proposal': 'settings.budget.taskKind.memoryEvaluateGrowth',
  'memory:propose-growth-draft': 'settings.budget.taskKind.memoryProposeGrowth',
  'memory:rollback-persona-version': 'settings.budget.taskKind.memoryRollbackPersona',
}

/**
 * Returns `true` for internal mechanical maintenance / mutex tasks that should never
 * surface in everyday Home / Header / Wing / Presence notifications.
 */
export function isInternalBackgroundTask(
  task: BackgroundTaskPolicyInput | null | undefined,
): boolean {
  if (!task) return true
  if (task.visibility === 'internal') return true
  if (task.visibility === 'user') return false
  const normalizedKind = typeof task.kind === 'string' ? task.kind.trim().toLowerCase() : ''
  return INTERNAL_BACKGROUND_TASK_KINDS.has(normalizedKind)
}

/**
 * Returns `true` if the scheduler task kind represents a memory Dreaming consolidation run.
 */
export function isDreamingTaskKind(kind: string | null | undefined): boolean {
  if (typeof kind !== 'string') return false
  const lower = kind.trim().toLowerCase()
  return (
    lower === 'dreaming' ||
    lower === 'memory:dreaming' ||
    lower === 'memory.dreaming' ||
    lower.includes('dream')
  )
}

/**
 * Formats a scheduler task into a natural localized label when its `kind` is a known
 * system/memory task kind (preventing raw English developer labels from leaking into UI),
 * while preserving caller-authored labels for custom or scheduled user tasks.
 */
export function formatBackgroundTaskLabel(
  task: Pick<BackgroundTaskPolicyInput, 'kind' | 'label'>,
  t: ShellTranslate,
): string {
  const normalizedKind = typeof task.kind === 'string' ? task.kind.trim().toLowerCase() : ''
  const localeKey = KNOWN_TASK_KIND_LOCALE_KEYS[normalizedKind]
  if (localeKey) {
    return t(localeKey)
  }
  const rawLabel = typeof task.label === 'string' ? task.label.trim() : ''
  if (rawLabel.length > 0) return rawLabel
  return typeof task.kind === 'string' ? task.kind.trim() : ''
}

/**
 * Resolves a localized category label for known scheduler task kinds, returning `null`
 * if the kind is not in the known task-kind table.
 */
export function resolveKnownTaskKindLabel(
  kind: string | null | undefined,
  t: ShellTranslate,
): string | null {
  if (typeof kind !== 'string') return null
  const localeKey = KNOWN_TASK_KIND_LOCALE_KEYS[kind.trim().toLowerCase()]
  return localeKey ? t(localeKey) : null
}
