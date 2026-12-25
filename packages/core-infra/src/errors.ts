import type { UsageBudgetClass } from './types.js'

/**
 * Structured error classes for background task scheduling, generation fencing, and auxiliary model calls.
 */

export class PreemptedByForegroundError extends Error {
  readonly code = 'APSIS_PREEMPTED_BY_FOREGROUND' as const
  constructor(taskId: string) {
    super(`Background task "${taskId}" yielded to active foreground conversation.`)
    this.name = 'PreemptedByForegroundError'
  }
}

export class StaleGenerationError extends Error {
  readonly code = 'APSIS_STALE_GENERATION' as const
  readonly scopeKey: string
  readonly expectedGeneration: number
  readonly actualGeneration: number

  constructor(scopeKey: string, expectedGeneration: number, actualGeneration: number) {
    super(
      `Stale generation for scope "${scopeKey}": task expected gen=${String(expectedGeneration)}, current gen=${String(actualGeneration)}.`,
    )
    this.name = 'StaleGenerationError'
    this.scopeKey = scopeKey
    this.expectedGeneration = expectedGeneration
    this.actualGeneration = actualGeneration
  }
}

export class TaskCancelledError extends Error {
  readonly code = 'APSIS_TASK_CANCELLED' as const
  constructor(taskId: string, reason?: string) {
    super(reason ? `Background task "${taskId}" cancelled: ${reason}` : `Background task "${taskId}" cancelled.`)
    this.name = 'TaskCancelledError'
  }
}

export class SchedulerDisposedError extends Error {
  readonly code = 'APSIS_SCHEDULER_DISPOSED' as const
  constructor() {
    super('Background task scheduler has been disposed.')
    this.name = 'SchedulerDisposedError'
  }
}

export class AuxiliaryModelUnconfiguredError extends Error {
  readonly code = 'APSIS_AUX_MODEL_UNCONFIGURED' as const
  constructor(slotLabel: string) {
    super(
      `Auxiliary model slot "${slotLabel}" is not configured and no default agent model fallback is available.`,
    )
    this.name = 'AuxiliaryModelUnconfiguredError'
  }
}

export class DailyBackgroundBudgetExceededError extends Error {
  readonly code = 'APSIS_DAILY_BUDGET_EXCEEDED' as const
  readonly usedTokens: number
  readonly budgetTokens: number
  readonly budgetClass: UsageBudgetClass
  readonly budgetUnknown: boolean

  constructor(
    usedTokens: number,
    budgetTokens: number,
    budgetClass: UsageBudgetClass = 'background',
    options?: { readonly budgetUnknown?: boolean },
  ) {
    const label = budgetClass === 'foreground' ? 'foreground auxiliary' : 'background'
    const budgetUnknown = options?.budgetUnknown === true
    super(
      budgetUnknown
        ? `Daily ${label} token budget conservatively blocked because usage ledger health is degraded (budget unknown; cap=${String(budgetTokens)} tokens).`
        : `Daily ${label} token budget exceeded (${String(usedTokens)} / ${String(budgetTokens)} tokens used today).`,
    )
    this.name = 'DailyBackgroundBudgetExceededError'
    this.usedTokens = usedTokens
    this.budgetTokens = budgetTokens
    this.budgetClass = budgetClass
    this.budgetUnknown = budgetUnknown
  }
}
