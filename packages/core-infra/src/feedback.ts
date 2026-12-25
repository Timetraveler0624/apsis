/** Draft-only Cordis plugin. No HTTP handler, credentials, endpoint or transport in this dependency graph. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { localIdentity } from './feedback-identity.js'
import {
  cleanDraft, FEEDBACK_CATEGORIES, FEEDBACK_LIMITS, hasOnlyKeys, validDraft,
  type AssistantDraft, type FeedbackDraft,
} from './feedback-shared.js'

export const name = 'apsis-feedback'
export const inject = ['tools', 'agents', 'apsisCoreInfra'] as const
const lifetime = 5 * 60_000

function eligible(agent: Agent | undefined): agent is Agent {
  const session = agent?.session
  if (!session?.id || !session.header) return false
  const origin: string | undefined = session.header.origin
  if (origin === 'subagent' || origin === 'group' || origin === 'group-chat') return false
  return !session.snapshotEvents().some(event =>
    (pluginRecordOf(event) as { type?: string } | undefined)?.type === 'plugin:apsis-group-chat/session',
  )
}

export function apply(ctx: Context): void {
  const core = ctx.apsisCoreInfra
  const drafts = new Map<string, AssistantDraft>()
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const scheduleExpiry = (): void => {
    clearTimeout(timer)
    const next = drafts.values().next().value
    if (!next) return
    timer = setTimeout(() => {
      if (disposed) return
      for (const [id, draft] of drafts) if (draft.expiresAt <= Date.now()) drafts.delete(id)
      core.publishStreamTopic('feedback')
      scheduleExpiry()
    }, Math.max(1, next.expiresAt - Date.now()))
    timer.unref?.()
  }

  ctx.effect(() => {
    const unregister = core.registerStreamTopic('feedback', () => ({
      drafts: [...drafts.values()].filter(draft => draft.expiresAt > Date.now()),
    }))
    return () => {
      disposed = true
      clearTimeout(timer)
      drafts.clear()
      unregister()
    }
  })

  const tool: ToolDefinition = {
    name: 'draft_feedback',
    description: 'Open an editable Apsis feedback draft for the user to review. Never sends anything. Summarize only the issue, without private content, credentials, logs or contact details.',
    parameters: {
      type: 'object', additionalProperties: false,
      required: ['category', 'title', 'description'],
      properties: {
        category: { type: 'string', enum: [...FEEDBACK_CATEGORIES] },
        title: { type: 'string', minLength: 1, maxLength: FEEDBACK_LIMITS.title },
        description: { type: 'string', minLength: 1, maxLength: FEEDBACK_LIMITS.description },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const agent = exec.agent
      if (disposed || !eligible(agent) || ctx.agents.get(agent.session.id) !== agent) {
        throw new Error('Feedback drafts require the active agent of a single-user session.')
      }
      if (!hasOnlyKeys(args, ['category', 'title', 'description']) || !validDraft(args)) {
        throw new Error('Expected category, title (1–120), and description (1–6000) only.')
      }
      const sessionId = String(agent.session.id)
      const draft = cleanDraft(args as unknown as FeedbackDraft, localIdentity())
      drafts.delete(sessionId)
      drafts.set(sessionId, { ...draft, id: randomUUID(), sessionId, expiresAt: Date.now() + lifetime })
      if (drafts.size > 16) drafts.delete(drafts.keys().next().value!)
      scheduleExpiry()
      core.publishStreamTopic('feedback')
      return 'The editable feedback draft is open for user review and confirmation. Nothing has been sent automatically.'
    },
  }

  // Check the viewer on every lookup, including sessions converted into rooms after creation.
  const visible = (scope?: object): boolean => !disposed && (scope === undefined || eligible(scope as Agent))
  ctx.tools.include({
    get: (key, scope) => key === tool.name && visible(scope) ? tool : undefined,
    getAll: scope => visible(scope) ? [tool] : [],
  })
}

export default { name, inject, apply }
