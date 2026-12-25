import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  TriggersError,
  type CreateTriggerRuleInput,
  type TriggerChannelId,
  type TriggerContextMode,
  type TriggerKind,
  type TriggerMemoryMode,
  type TriggerPolicy,
  type TriggerRuleView,
  type TriggerRunLogEntry,
  type TriggerSessionMode,
  type UpdateTriggerRuleInput,
} from './types.js'

export type PrivilegedTriggerMutationToolName =
  | 'trigger_create'
  | 'trigger_update'
  | 'trigger_delete'
  | 'trigger_write_probe'

export interface TriggerRunNowToolOutcome {
  readonly queued: boolean
  readonly run?: TriggerRunLogEntry
}

export interface TriggerToolsBackend {
  listRules(): readonly TriggerRuleView[]
  createRule(input: CreateTriggerRuleInput): { readonly rule: TriggerRuleView; readonly webhookToken?: string }
  updateRule(ruleId: string, patch: UpdateTriggerRuleInput): TriggerRuleView
  deleteRule(ruleId: string): boolean
  authorizeTriggerMutation(input: {
    readonly toolName: PrivilegedTriggerMutationToolName
    readonly ruleId?: string
    readonly ruleName?: string
    readonly filename?: string
    readonly agent?: Agent
    readonly callId?: string
    readonly signal?: AbortSignal
  }): Promise<void>
  writeProbeScript(options: {
    readonly ruleId: string
    readonly content: string
    readonly runtime?: 'node' | 'python'
    readonly filename?: string
  }): { readonly ruleId: string; readonly scriptPath: string; readonly stateFilePath: string }
  runNowFromTool(
    ruleId: string,
    options?: {
      readonly callerSessionId?: string
      readonly summary?: string
      readonly payload?: unknown
      readonly triggeredByTool?: boolean
    },
  ): Promise<TriggerRunNowToolOutcome>
  listRuns(ruleId?: string, limit?: number): readonly TriggerRunLogEntry[]
  handleTriggerControl(input: {
    readonly sessionId: string
    readonly action: 'silent' | 'tune_interval' | 'home_summary'
    readonly nextIntervalMs?: number
    readonly summary?: string
    readonly reason?: string
  }): { readonly ok: boolean; readonly message: string; readonly appliedIntervalMs?: number }
}

function parseToolJsonObject<T>(raw: string, fieldName: string): T {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'Malformed JSON'
    throw new TriggersError('INVALID_TOOL_JSON', `Invalid JSON in "${fieldName}": ${detail}`, 400)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TriggersError('INVALID_TOOL_JSON', `"${fieldName}" must be a JSON object.`, 400)
  }
  return parsed as T
}

const RULE_VIEW_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    name: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    enabled: { type: 'boolean', required: true },
    agentId: { type: 'string', required: true },
    mode: { type: 'string', required: true },
    memoryMode: { type: 'string', required: true },
    contextMode: { type: 'string', required: true },
    sessionId: { type: 'string' },
    running: { type: 'boolean', required: true },
    nextRunAt: { type: 'integer' },
    lastOutcome: { type: 'string' },
    lastSummary: { type: 'string' },
    policyMode: { type: 'string', required: true },
    webhookEndpoint: { type: 'string' },
  },
} as const

const RUN_LOG_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    runId: { type: 'string', required: true },
    ruleId: { type: 'string', required: true },
    ruleName: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    outcome: { type: 'string', required: true },
    startedAt: { type: 'integer', required: true },
    finishedAt: { type: 'integer' },
    sessionId: { type: 'string' },
    summary: { type: 'string' },
    error: { type: 'string' },
    silent: { type: 'boolean' },
  },
} as const

function toToolRuleSummary(rule: TriggerRuleView) {
  return {
    id: rule.id,
    name: rule.name,
    kind: rule.kind,
    enabled: rule.enabled,
    agentId: rule.agentId,
    mode: rule.mode,
    memoryMode: rule.memoryMode,
    contextMode: rule.contextMode,
    ...(rule.sessionId ? { sessionId: rule.sessionId } : {}),
    running: rule.running,
    ...(rule.nextRunAt !== undefined ? { nextRunAt: rule.nextRunAt } : {}),
    ...(rule.lastOutcome ? { lastOutcome: rule.lastOutcome } : {}),
    ...(rule.lastSummary ? { lastSummary: rule.lastSummary } : {}),
    policyMode: rule.policy.mode,
    ...(rule.webhook ? { webhookEndpoint: rule.webhook.endpointPath } : {}),
  }
}

function toToolRunSummary(run: TriggerRunLogEntry) {
  return {
    runId: run.runId,
    ruleId: run.ruleId,
    ruleName: run.ruleName,
    kind: run.kind,
    outcome: run.outcome,
    startedAt: run.startedAt,
    ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
    ...(run.sessionId ? { sessionId: run.sessionId } : {}),
    ...(run.summary ? { summary: run.summary } : {}),
    ...(run.error ? { error: run.error } : {}),
    ...(run.silent !== undefined ? { silent: run.silent } : {}),
  }
}

/**
 * Register the conversational trigger management tools (`trigger_control`, `trigger_list`,
 * `trigger_create`, `trigger_update`, `trigger_delete`, `trigger_write_probe`, `trigger_run_now`,
 * `trigger_logs`) on `ctx.tools`.
 */
export function registerTriggerTools(ctx: Context, backend: TriggerToolsBackend): () => void {
  const disposers: Array<() => void> = []

  const toolsSvc = (
    ctx as unknown as {
      get(k: 'tools'): { register(tool: unknown): () => void } | undefined
    }
  ).get('tools')

  if (!toolsSvc) {
    return () => {}
  }

  const register = (tool: unknown): void => {
    disposers.push(toolsSvc.register(tool))
  }

  // 1. `trigger_control` — for awakened partners inside a trigger session
  register(
    defineTool({
      name: 'trigger_control',
      description:
        'Control the current background trigger wake: mark this run as a silent no-op (no notification or unread badge), gently tune the next heartbeat interval within rule bounds, or provide a concise 1-line summary for the Home "While You Were Away" strip.',
      parameters: {
        action: {
          type: 'string',
          enum: ['silent', 'tune_interval', 'home_summary'],
          required: true,
          description: 'Control action: "silent", "tune_interval", or "home_summary".',
        },
        nextIntervalMs: {
          type: 'integer',
          description: 'Desired next heartbeat interval in milliseconds (used with "tune_interval"; clamped to rule min/max bounds).',
        },
        summary: {
          type: 'string',
          description: 'Concise single-line summary for the Home away strip (used with "home_summary").',
        },
        reason: {
          type: 'string',
          description: 'Optional brief note explaining why this run is silent or adjusted.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            message: { type: 'string', required: true },
            appliedIntervalMs: { type: 'integer' },
          },
        },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value) }]
        },
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const sessionId = exec.agent ? String(exec.agent.id) : ''
        if (!sessionId) {
          return { ok: false, message: 'trigger_control can only be called inside a trigger session.' }
        }
        return backend.handleTriggerControl({
          sessionId,
          action: args.action as 'silent' | 'tune_interval' | 'home_summary',
          ...(args.nextIntervalMs !== undefined ? { nextIntervalMs: args.nextIntervalMs } : {}),
          ...(args.summary !== undefined ? { summary: args.summary } : {}),
          ...(args.reason !== undefined ? { reason: args.reason } : {}),
        })
      },
    }),
  )

  // 2. `trigger_list`
  register(
    defineTool({
      name: 'trigger_list',
      description:
        'List all configured Apsis background trigger rules (schedules, heartbeats, script probes, file watchers, webhooks, and presence return rules) along with status, policy, and dedicated session IDs.',
      parameters: {
        agentId: {
          type: 'string',
          description: 'Optional agentId filter.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            count: { type: 'integer', required: true },
            rules: { type: 'array', required: true, items: RULE_VIEW_OUTPUT_SCHEMA },
          },
        },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      isConcurrencySafe: () => true,
      async execute(args) {
        const all = backend.listRules()
        const filtered = args.agentId ? all.filter(r => r.agentId === args.agentId) : all
        return {
          count: filtered.length,
          rules: filtered.map(toToolRuleSummary),
        }
      },
    }),
  )

  // 3. `trigger_create`
  register(
    defineTool({
      name: 'trigger_create',
      description:
        'Create a new Apsis background trigger rule (schedule, heartbeat, script_probe, file_watch, webhook, or presence_return) with partner binding, memory mode, context mode, delivery channels, and optional structured permission policy.',
      parameters: {
        name: { type: 'string', required: true, description: 'Short descriptive rule name.' },
        kind: {
          type: 'string',
          enum: ['schedule', 'heartbeat', 'script_probe', 'file_watch', 'webhook', 'presence_return'],
          required: true,
          description: 'Trigger source primitive.',
        },
        prompt: { type: 'string', required: true, description: 'Task instructions given when woken.' },
        agentId: { type: 'string', description: 'Bound partner agentId (defaults to active partner).' },
        mode: {
          type: 'string',
          enum: ['chat', 'task', 'creator', 'custom'],
          description: 'Session mode preset (default: chat for heartbeat, task otherwise).',
        },
        memoryMode: {
          type: 'string',
          enum: ['write', 'readonly', 'incognito'],
          description: 'Memory mode for the dedicated session.',
        },
        contextMode: {
          type: 'string',
          enum: ['continuous', 'stateless'],
          description: 'Context mode: continuous (KV-cache friendly, default) or stateless (fresh per wake).',
        },
        cwd: { type: 'string', description: 'Optional workspace directory path.' },
        channels: {
          type: 'array',
          items: { type: 'string' },
          description: 'Delivery channels (e.g. ["session", "home-away", "desktop-os"]).',
        },
        cron: { type: 'string', description: '5-field cron expression (for kind="schedule").' },
        intervalMs: { type: 'integer', description: 'Polling/schedule interval in ms (for schedule or script_probe).' },
        minIntervalMs: { type: 'integer', description: 'Minimum heartbeat interval in ms (for kind="heartbeat").' },
        maxIntervalMs: { type: 'integer', description: 'Maximum heartbeat interval in ms (for kind="heartbeat").' },
        probeRuntime: { type: 'string', enum: ['node', 'python'], description: 'Runtime for script_probe.' },
        watchPaths: { type: 'array', items: { type: 'string' }, description: 'Directories to watch (for file_watch).' },
        outputDirExclude: { type: 'array', items: { type: 'string' }, description: 'Directories excluded from file_watch.' },
        presenceReturn: {
          type: 'object',
          additionalProperties: false,
          description: 'Presence return settings (for kind="presence_return").',
          properties: {
            minAwayMs: {
              type: 'integer',
              description: 'Minimum absence duration in ms before waking upon return.',
            },
            cooldownMs: {
              type: 'integer',
              description: 'Minimum cooldown interval in ms between presence_return wakes.',
            },
          },
        },
        policyJson: {
          type: 'string',
          description: 'Optional JSON string of structured TriggerPolicy ({ mode, allowTools, denyTools, allowReadPaths, allowWritePaths, denyPaths, allowCommands, denyCommands, notes }).',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            rule: { ...RULE_VIEW_OUTPUT_SCHEMA, required: true },
            webhookToken: { type: 'string' },
          },
        },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        let parsedPolicy: Partial<TriggerPolicy> | undefined
        if (typeof args.policyJson === 'string' && args.policyJson.trim()) {
          parsedPolicy = parseToolJsonObject<Partial<TriggerPolicy>>(args.policyJson, 'policyJson')
        }
        await backend.authorizeTriggerMutation({
          toolName: 'trigger_create',
          ruleName: args.name,
          ...(exec?.agent ? { agent: exec.agent } : {}),
          ...(exec?.callId ? { callId: String(exec.callId) } : {}),
          ...(exec?.signal ? { signal: exec.signal } : {}),
        })
        const kind = args.kind as TriggerKind
        const input: CreateTriggerRuleInput = {
          name: args.name,
          kind,
          prompt: args.prompt,
          ...(args.agentId ? { agentId: args.agentId } : {}),
          ...(args.mode ? { mode: args.mode as TriggerSessionMode } : {}),
          ...(args.memoryMode ? { memoryMode: args.memoryMode as TriggerMemoryMode } : {}),
          ...(args.contextMode ? { contextMode: args.contextMode as TriggerContextMode } : {}),
          ...(args.cwd ? { cwd: args.cwd } : {}),
          ...(args.channels ? { channels: args.channels as TriggerChannelId[] } : {}),
          ...(kind === 'schedule'
            ? {
                schedule: {
                  ...(args.cron ? { cron: args.cron } : {}),
                  ...(args.intervalMs !== undefined ? { intervalMs: args.intervalMs } : {}),
                },
              }
            : {}),
          ...(kind === 'heartbeat'
            ? {
                heartbeat: {
                  ...(args.minIntervalMs !== undefined ? { minIntervalMs: args.minIntervalMs } : {}),
                  ...(args.maxIntervalMs !== undefined ? { maxIntervalMs: args.maxIntervalMs } : {}),
                },
              }
            : {}),
          ...(kind === 'script_probe'
            ? {
                scriptProbe: {
                  runtime: (args.probeRuntime as 'node' | 'python' | undefined) ?? 'node',
                  ...(args.intervalMs !== undefined ? { intervalMs: args.intervalMs } : {}),
                },
              }
            : {}),
          ...(kind === 'file_watch'
            ? {
                fileWatch: {
                  watchPaths: args.watchPaths ?? [],
                  ...(args.outputDirExclude ? { outputDirExclude: args.outputDirExclude } : {}),
                },
              }
            : {}),
          ...(kind === 'presence_return' && args.presenceReturn
            ? {
                presenceReturn: {
                  ...(args.presenceReturn.minAwayMs !== undefined
                    ? { minAwayMs: args.presenceReturn.minAwayMs }
                    : {}),
                  ...(args.presenceReturn.cooldownMs !== undefined
                    ? { cooldownMs: args.presenceReturn.cooldownMs }
                    : {}),
                },
              }
            : {}),
          ...(parsedPolicy ? { policy: parsedPolicy } : {}),
        }
        const created = backend.createRule(input)
        return {
          ok: true,
          rule: toToolRuleSummary(created.rule),
          ...(created.webhookToken ? { webhookToken: created.webhookToken } : {}),
        }
      },
    }),
  )

  // 4. `trigger_update`
  register(
    defineTool({
      name: 'trigger_update',
      description:
        'Update an existing trigger rule (enable/pause, edit prompt/schedule/channels, or update its structured approval policy for fine-grained permissions).',
      parameters: {
        ruleId: { type: 'string', required: true, description: 'Target trigger rule ID.' },
        patchJson: {
          type: 'string',
          required: true,
          description: 'JSON string matching UpdateTriggerRuleInput (including optional policy, enabled, prompt, channels, schedule, heartbeat, quietHours, dailyBudget, cooldownMs). Pass null for optional fields to clear them.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            rule: { ...RULE_VIEW_OUTPUT_SCHEMA, required: true },
          },
        },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const patch = parseToolJsonObject<UpdateTriggerRuleInput>(args.patchJson, 'patchJson')
        await backend.authorizeTriggerMutation({
          toolName: 'trigger_update',
          ruleId: args.ruleId,
          ...(exec?.agent ? { agent: exec.agent } : {}),
          ...(exec?.callId ? { callId: String(exec.callId) } : {}),
          ...(exec?.signal ? { signal: exec.signal } : {}),
        })
        const updated = backend.updateRule(args.ruleId, patch)
        return { ok: true, rule: toToolRuleSummary(updated) }
      },
    }),
  )

  // 5. `trigger_delete`
  register(
    defineTool({
      name: 'trigger_delete',
      description: 'Delete a trigger rule and its probe script directory.',
      parameters: {
        ruleId: { type: 'string', required: true, description: 'Trigger rule ID to delete.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            deleted: { type: 'boolean', required: true },
          },
        },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value) }]
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        await backend.authorizeTriggerMutation({
          toolName: 'trigger_delete',
          ruleId: args.ruleId,
          ...(exec?.agent ? { agent: exec.agent } : {}),
          ...(exec?.callId ? { callId: String(exec.callId) } : {}),
          ...(exec?.signal ? { signal: exec.signal } : {}),
        })
        const deleted = backend.deleteRule(args.ruleId)
        return { ok: deleted, deleted }
      },
    }),
  )

  // 6. `trigger_write_probe` — hardened with caller authorization + explicit approval seam
  register(
    defineTool({
      name: 'trigger_write_probe',
      description:
        'Write or update the custom Node or Python probe script for a script_probe trigger rule. The script reads/writes APSIS_TRIGGER_STATE_FILE (state.json) and prints JSON `{ "trigger": false }` or `{ "trigger": true, "summary": "...", "payload": ... }` to stdout.',
      parameters: {
        ruleId: { type: 'string', required: true, description: 'Target script_probe rule ID.' },
        content: { type: 'string', required: true, description: 'Full probe script source code.' },
        runtime: { type: 'string', enum: ['node', 'python'], description: 'Optional runtime override.' },
        filename: { type: 'string', description: 'Optional plain script filename without path separators (default probe.mjs / probe.py).' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            ruleId: { type: 'string', required: true },
            scriptPath: { type: 'string', required: true },
            stateFilePath: { type: 'string', required: true },
          },
        },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        await backend.authorizeTriggerMutation({
          toolName: 'trigger_write_probe',
          ruleId: args.ruleId,
          ...(args.filename ? { filename: args.filename } : {}),
          ...(exec?.agent ? { agent: exec.agent } : {}),
          ...(exec?.callId ? { callId: String(exec.callId) } : {}),
          ...(exec?.signal ? { signal: exec.signal } : {}),
        })
        const res = backend.writeProbeScript({
          ruleId: args.ruleId,
          content: args.content,
          ...(args.runtime ? { runtime: args.runtime as 'node' | 'python' } : {}),
          ...(args.filename ? { filename: args.filename } : {}),
        })
        return { ok: true, ...res }
      },
    }),
  )

  // 7. `trigger_run_now` — deadlock-free when target rule owns the calling session;
  // enforces full scheduling guardrails (enabled, dailyBudget, cooldown, quietHours)
  register(
    defineTool({
      name: 'trigger_run_now',
      description:
        'Request an on-demand trigger rule run from an AI tool call. Respects rule enabled state, daily budget, cooldown, and quiet hours (unlike human UI manual trigger).',
      parameters: {
        ruleId: { type: 'string', required: true, description: 'Trigger rule ID to execute now.' },
        summary: { type: 'string', description: 'Optional wake summary text.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            queued: { type: 'boolean' },
            run: RUN_LOG_OUTPUT_SCHEMA,
          },
        },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const callerSessionId = exec.agent ? String(exec.agent.id) : undefined
        const outcome = await backend.runNowFromTool(args.ruleId, {
          ...(callerSessionId ? { callerSessionId } : {}),
          ...(args.summary ? { summary: args.summary } : {}),
          triggeredByTool: true,
        })
        if (outcome.queued) {
          return { ok: true, queued: true }
        }
        return {
          ok: outcome.run ? outcome.run.outcome !== 'failed' && outcome.run.outcome !== 'skipped' : false,
          queued: false,
          ...(outcome.run ? { run: toToolRunSummary(outcome.run) } : {}),
        }
      },
    }),
  )

  // 8. `trigger_logs`
  register(
    defineTool({
      name: 'trigger_logs',
      description: 'Inspect recent trigger run logs, probe outcomes, silent completions, and error details.',
      parameters: {
        ruleId: { type: 'string', description: 'Optional ruleId filter.' },
        limit: { type: 'integer', description: 'Maximum entries to return (1-100, default 20).' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            count: { type: 'integer', required: true },
            runs: { type: 'array', required: true, items: RUN_LOG_OUTPUT_SCHEMA },
          },
        },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      isConcurrencySafe: () => true,
      async execute(args) {
        const runs = backend.listRuns(args.ruleId, args.limit ?? 20)
        return { count: runs.length, runs: runs.map(toToolRunSummary) }
      },
    }),
  )

  return () => {
    while (disposers.length > 0) {
      try {
        disposers.pop()?.()
      } catch {
        // Ignore teardown errors
      }
    }
  }
}
