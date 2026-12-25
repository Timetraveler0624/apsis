import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { resolveAgentsHome, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  SessionSeq,
  type Session,
  type SessionEvent,
  type UserMessage,
} from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import {
  escapeText,
  isSkillName,
  renderSkillContent,
  type SkillInvocationPolicy,
} from '@deepseek-ai/dsh-skill'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import z from '@deepseek-ai/schemastery'

export const name = 'apsis-chat-skills'
export const inject = ['tools']

/**
 * Exact Chat Mode (`apsis-chat`) tool allowlist (`A-P2-08`):
 * - Memory tools: `memory_search`, `memory_remember`, `memory_read_origin`
 * - Web tools: `web_search`, `web_fetch`
 * - Conversational UI tools: `ask_user_question`
 * - Current-session compacted history lookup: `session_history_lookup`
 * - Opt-in allowlisted conversational skills: `skill` (further gated by frozen `chatAllowedSkills`)
 * - Background heartbeat/trigger self-control: `trigger_control` (safe no-op outside trigger-owned sessions)
 */
export const APSIS_CHAT_ALLOWED_TOOL_NAMES: ReadonlySet<string> = new Set([
  'memory_search',
  'memory_remember',
  'memory_read_origin',
  'web_search',
  'web_fetch',
  'ask_user_question',
  'session_history_lookup',
  'draft_feedback',
  'skill',
  'trigger_control',
])

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    'plugin:apsis-agent-profile/chat-skills-freeze': {
      readonly agentId: string
      readonly chatAllowedSkills: readonly string[]
      readonly blockedSkills: readonly string[]
      readonly frozenAt: string
    }
  }
}

export interface Config {
  readonly dshHome?: string
  readonly agentsHome?: string
  readonly customSkillDirs?: readonly string[]
  readonly catalogDescriptionMaxLength?: number
}

export const Config = z.object({
  dshHome: z.string(),
  agentsHome: z.string(),
  customSkillDirs: z.array(z.string()).default([]),
  catalogDescriptionMaxLength: z.number().min(3).default(400),
})

interface DiscoveredChatSkill {
  readonly name: string
  readonly description: string
  readonly content: string
  readonly directory: string
  readonly invocation: SkillInvocationPolicy
}

interface AgentProfileLookup {
  resolveAgentIdForSession(sessionOrId: unknown): string
  hasSessionStarted?(sessionOrId: unknown): boolean
  subscribe?(listener: () => void): () => void
  getProfile(agentId: string):
    | {
        readonly skillFilter?: {
          readonly chatAllowedSkills?: readonly string[]
          readonly blockedSkills?: readonly string[]
        }
      }
    | undefined
}

function stripWrappingQuotes(val: string): string {
  if (
    (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
    (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
  ) {
    return val.slice(1, -1)
  }
  return val
}

/**
 * Lightweight, zero-dependency YAML frontmatter parser for `SKILL.md` files
 * supporting single-line scalars, quoted strings, and folded/literal (`>-`, `|`) multi-line blocks.
 */
export function parseSimpleSkillMarkdown(
  rawText: string,
  directory: string,
): DiscoveredChatSkill | null {
  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return null
  const lines = normalized.split('\n')
  let closeIdx = -1
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === '---') {
      closeIdx = i
      break
    }
  }
  if (closeIdx === -1) return null

  const fields: Record<string, string> = {}
  let i = 1
  while (i < closeIdx) {
    const line = lines[i] ?? ''
    const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line)
    if (!kv?.[1]) {
      i += 1
      continue
    }
    const key = kv[1]
    const rest = (kv[2] ?? '').trim()
    if (rest === '>' || rest === '>-' || rest === '|' || rest === '|-') {
      const blockLines: string[] = []
      i += 1
      while (i < closeIdx) {
        const nextLine = lines[i] ?? ''
        if (/^\s+\S/.test(nextLine) || nextLine.trim() === '') {
          blockLines.push(nextLine.trim())
          i += 1
        } else {
          break
        }
      }
      fields[key] = rest.startsWith('>')
        ? blockLines.filter(Boolean).join(' ').trim()
        : blockLines.join('\n').trim()
      continue
    }
    fields[key] = stripWrappingQuotes(rest)
    i += 1
  }

  const skillName = fields.name?.trim() ?? ''
  const description = fields.description?.trim() ?? ''
  if (!isSkillName(skillName) || !description) return null

  const disableModel = /^(true|1|yes|on)$/i.test(fields['disable-model-invocation'] ?? '')
  const userInvocableRaw = fields['user-invocable']
  const userInvocable =
    userInvocableRaw === undefined ? true : !/^(false|0|no|off)$/i.test(userInvocableRaw)

  const body = lines
    .slice(closeIdx + 1)
    .join('\n')
    .trim()

  return {
    name: skillName,
    description,
    content: body,
    directory,
    invocation: {
      modelInvocable: !disableModel,
      userInvocable,
    },
  }
}

function discoverAllowedSkillsInRoots(
  roots: readonly string[],
  allowedSet: ReadonlySet<string>,
  blockedSet: ReadonlySet<string>,
): DiscoveredChatSkill[] {
  if (allowedSet.size === 0) return []
  const byName = new Map<string, DiscoveredChatSkill>()

  for (const rootDir of roots) {
    if (!existsSync(rootDir)) continue
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(rootDir, { withFileTypes: true, encoding: 'utf8' })
    } catch {
      continue
    }
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)))
    for (const entry of entries) {
      const entryName = String(entry.name)
      if (entryName === '.system') continue
      const fullPath = join(rootDir, entryName)
      let mdPath: string | null = null
      let baseDir = rootDir

      try {
        const isDir =
          entry.isDirectory() || (entry.isSymbolicLink() && statSync(fullPath).isDirectory())
        const isFile =
          entry.isFile() || (entry.isSymbolicLink() && statSync(fullPath).isFile())
        if (isDir) {
          const candidate = join(fullPath, 'SKILL.md')
          if (existsSync(candidate)) {
            mdPath = candidate
            baseDir = fullPath
          }
        } else if (isFile && entryName.endsWith('.md')) {
          mdPath = fullPath
        }
      } catch {
        continue
      }

      if (!mdPath) continue
      let rawText: string
      try {
        rawText = readFileSync(mdPath, 'utf8')
      } catch {
        continue
      }
      const parsed = parseSimpleSkillMarkdown(rawText, baseDir)
      if (!parsed) continue
      if (!allowedSet.has(parsed.name) || blockedSet.has(parsed.name)) continue
      if (!byName.has(parsed.name)) {
        byName.set(parsed.name, parsed)
      }
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function normalizeDescription(desc: string, maxLen: number): string {
  const clean = desc.replace(/\s+/g, ' ').trim()
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 3)}...`
}

function digestEntries(entries: readonly { readonly name: string; readonly description: string }[]): string {
  const canonical = entries.map(e => JSON.stringify([e.name, e.description])).join('\n')
  return createHash('sha256').update(canonical).digest('hex')
}

function readSessionEventsSafe(session: Session | undefined): readonly SessionEvent[] {
  if (!session) return []
  const maybe = session as unknown as { snapshotEvents?: () => readonly SessionEvent[] }
  if (typeof maybe.snapshotEvents === 'function') {
    try {
      return maybe.snapshotEvents()
    } catch {
      return []
    }
  }
  return []
}

function readPersistedChatSkillFreeze(
  session: Session | undefined,
): { readonly allowed: Set<string>; readonly blocked: Set<string> } | undefined {
  const events = readSessionEventsSafe(session)
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const rec = pluginRecordOf(events[i]!)
    if (rec?.type !== 'plugin:apsis-agent-profile/chat-skills-freeze' || !rec.data) continue
    const data = rec.data as {
      chatAllowedSkills?: unknown
      blockedSkills?: unknown
    }
    const allowed = Array.isArray(data.chatAllowedSkills)
      ? data.chatAllowedSkills.filter((x): x is string => typeof x === 'string')
      : []
    const blocked = Array.isArray(data.blockedSkills)
      ? data.blockedSkills.filter((x): x is string => typeof x === 'string')
      : []
    return { allowed: new Set(allowed), blocked: new Set(blocked) }
  }
  return undefined
}

function isSessionStartedFallback(session: Session): boolean {
  const events = readSessionEventsSafe(session)
  return events.some(ev => ev.type === 'turn/start')
}

function isSharedGroupSession(session: Session): boolean {
  const origin = (session.header as { origin?: string } | undefined)?.origin
  if (origin === 'group-chat' || origin === 'group') return true
  const events = readSessionEventsSafe(session)
  return events.some(ev => {
    const rec = pluginRecordOf(ev)
    return (rec as { type?: string } | undefined)?.type === 'plugin:apsis-group-chat/session'
  })
}

function lastPublishedCatalogDigest(agent: Agent): { visibleDigest?: string; published: boolean } {
  const visible = new Set(agent.session.surface?.nodes ?? [])
  let published = false
  const totalSeq = Number(agent.session.seq ?? 0)
  for (let idx = totalSeq - 1; idx >= 0; idx -= 1) {
    let ev: ReturnType<Agent['session']['eventAt']>
    try {
      ev = agent.session.eventAt(SessionSeq(idx))
    } catch {
      break
    }
    if (!ev || ev.type !== 'user/message') continue
    if ((ev.data.source as { kind?: string } | undefined)?.kind !== 'skill-catalog') continue
    const rawEntries = (ev.data.source as { entries?: unknown }).entries
    if (!Array.isArray(rawEntries)) continue
    const entries = rawEntries.filter(
      (x): x is { name: string; description: string } =>
        Boolean(x && typeof x === 'object' && typeof (x as { name?: unknown }).name === 'string'),
    )
    published = true
    if (visible.has(ev.seq)) {
      return { visibleDigest: digestEntries(entries), published }
    }
  }
  return { published }
}

/**
 * Scoped companion plugin mounted inside `apsis-chat` (`presets/apsis-chat.patch.yml`):
 * - Relies on preset-scoped `tool-registry-native` (`allow: APSIS_CHAT_ALLOWED_TOOL_NAMES`) to enforce
 *   the Chat Mode tool allowlist (`A-P2-08`) without mutating global tools;
 * - Keeps `apsis-chat` 100% free of heavy `~/.agents/skills` coding & office catalogs by default;
 * - Uses `AgentToolRegistry` to expose `skill` tool & `<available_skills>` ONLY for agents whose bound
 *   profile explicitly allowlists conversational skills in `skillFilter.chatAllowedSkills` (minus
 *   `blockedSkills`), frozen per started session (`A-P2-07`) so mid-conversation profile edits never
 *   bust tool catalog KV Cache!
 */
export function apply(ctx: Context, config: Config = {}): void {
  const dshHome = resolveDshHome(config.dshHome)
  const agentsHome = resolveAgentsHome(config.agentsHome)
  const customDirs = (config.customSkillDirs ?? []).map(d => resolve(d))
  const maxDescLen = Math.max(3, config.catalogDescriptionMaxLength ?? 400)

  const roots = [
    ...customDirs,
    join(dshHome, 'skills'),
    join(agentsHome, 'skills'),
  ]

  // Per-session frozen `chatAllowedSkills` / `blockedSkills` cache (`A-P2-07`)
  const frozenFiltersBySession = new Map<
    string,
    { readonly allowed: Set<string>; readonly blocked: Set<string> }
  >()
  let disposed = false

  const cleanupSessionFreeze = (sidRaw: string | undefined): void => {
    if (!sidRaw) return
    frozenFiltersBySession.delete(sidRaw.replace(/^s_/, ''))
  }

  ctx.on('session/disposed', session => {
    cleanupSessionFreeze(String(session.id))
  })
  ctx.on('agent/disposed', ({ agent }) => {
    cleanupSessionFreeze(agent?.session?.id ? String(agent.session.id) : undefined)
  })
  ctx.effect(() => () => {
    disposed = true
    frozenFiltersBySession.clear()
  })

  const persistChatSkillFreezeIfNeeded = (
    session: Session,
    agentId: string,
    resolved: { readonly allowed: ReadonlySet<string>; readonly blocked: ReadonlySet<string> },
  ): void => {
    if (readPersistedChatSkillFreeze(session)) return
    const record = {
      agentId,
      chatAllowedSkills: [...resolved.allowed],
      blockedSkills: [...resolved.blocked],
      frozenAt: new Date().toISOString(),
    }
    try {
      appendPluginRecord(session, 'plugin:apsis-agent-profile/chat-skills-freeze', record)
    } catch {
      // Inside synchronous `session/event` publication (e.g. `turn/start`), `Session.append`
      // rejects reentrant appends; defer once via microtask so durable freeze lands right after.
      queueMicrotask(() => {
        if (disposed || readPersistedChatSkillFreeze(session)) return
        try {
          appendPluginRecord(session, 'plugin:apsis-agent-profile/chat-skills-freeze', record)
        } catch {
          // Safe skip for disposed/stub sessions
        }
      })
    }
  }

  const getAllowedSetsForAgent = (
    agent: Agent | undefined,
  ): { allowed: Set<string>; blocked: Set<string> } => {
    const profileSvc = (
      ctx as unknown as { get(k: 'apsisAgentProfile'): AgentProfileLookup | undefined }
    ).get('apsisAgentProfile')
    if (!agent || !profileSvc || isSharedGroupSession(agent.session)) {
      return { allowed: new Set(), blocked: new Set() }
    }

    const sid = String(agent.session.id).replace(/^s_/, '')
    const started =
      profileSvc.hasSessionStarted?.(agent.session) ?? isSessionStartedFallback(agent.session)

    if (started) {
      const cached = frozenFiltersBySession.get(sid)
      if (cached) {
        return { allowed: new Set(cached.allowed), blocked: new Set(cached.blocked) }
      }
      const persisted = readPersistedChatSkillFreeze(agent.session)
      if (persisted) {
        frozenFiltersBySession.set(sid, persisted)
        return { allowed: new Set(persisted.allowed), blocked: new Set(persisted.blocked) }
      }
    }

    const agentId = profileSvc.resolveAgentIdForSession(agent.session)
    const filter = profileSvc.getProfile(agentId)?.skillFilter
    const resolved = {
      allowed: new Set(filter?.chatAllowedSkills ?? []),
      blocked: new Set(filter?.blockedSkills ?? []),
    }

    if (started) {
      frozenFiltersBySession.set(sid, resolved)
      persistChatSkillFreezeIfNeeded(agent.session, agentId, resolved)
    }

    return { allowed: new Set(resolved.allowed), blocked: new Set(resolved.blocked) }
  }

  const hasAllowedChatSkills = (agent: Agent): boolean => {
    const { allowed, blocked } = getAllowedSetsForAgent(agent)
    for (const skillName of allowed) {
      if (!blocked.has(skillName)) return true
    }
    return false
  }

  const chatSkillTool = defineTool({
    name: 'skill',
    description:
      'Load the full instructions for an allowlisted chat skill available in this conversation.',
    parameters: {
      name: {
        type: 'string',
        required: true,
        description: 'Exact skill name from <available_skills>.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', required: true },
          provider: { type: 'string', required: true },
          resourceBase: {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', required: true, const: 'directory' },
              path: { type: 'string', required: true },
            },
          },
          content: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderSkillContent(value) }],
    },
    isConcurrencySafe: () => true,
    execute(args, exec) {
      if (!isSkillName(args.name)) {
        throw new ToolArgsError([`invalid skill name "${args.name}"`])
      }
      const { allowed, blocked } = getAllowedSetsForAgent(exec.agent)
      const discovered = discoverAllowedSkillsInRoots(roots, allowed, blocked)
      const found = discovered.find(s => s.name === args.name && s.invocation.modelInvocable)
      if (!found) {
        throw Object.assign(
          new Error(`skill "${args.name}" is not available or not allowlisted for Chat Mode`),
          { code: 'SKILL_NOT_FOUND' },
        )
      }
      return Promise.resolve({
        name: found.name,
        provider: 'apsis-chat-skills',
        resourceBase: { kind: 'directory' as const, path: found.directory },
        content: found.content,
      })
    },
  })

  const chatSkillReg = new AgentToolRegistry()
  ctx.effect(() => chatSkillReg.register(chatSkillTool), 'apsis-chat-skills.skill')
  ctx.tools.include(chatSkillReg)

  const isNonChatPresetAgent = (agent: Agent): boolean => {
    const presetsSvc = (
      ctx as unknown as {
        get(k: 'agentPresets'):
          | {
              composedPreset?(agentCtx: Context): string | undefined
              presetForSession?(session: Session): string | null | undefined
            }
          | undefined
      }
    ).get('agentPresets')
    const preset =
      (agent.ctx && presetsSvc?.composedPreset?.(agent.ctx)) ??
      presetsSvc?.presetForSession?.(agent.session) ??
      agent.session.header?.agentPreset
    return Boolean(preset && preset !== 'apsis-chat')
  }

  const syncSkillForAgent = (agent: Agent | undefined): void => {
    if (disposed || !agent || isNonChatPresetAgent(agent)) return
    chatSkillReg.set(agent, hasAllowedChatSkills(agent) ? [chatSkillTool.name] : [])
  }

  const syncAllAgents = (): void => {
    if (disposed) return
    const agentsSvc = (
      ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }
    ).get('agents')
    if (!agentsSvc || typeof agentsSvc.list !== 'function') return
    for (const agent of agentsSvc.list()) {
      syncSkillForAgent(agent)
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    syncSkillForAgent(agent)
  })

  ctx.on('session/event', (session, event) => {
    const recType = pluginRecordOf(event)?.type
    if (
      event.type !== 'agent-preset/selected' &&
      event.type !== 'turn/start' &&
      recType !== 'plugin:apsis-agent-profile/binding' &&
      recType !== 'plugin:apsis-agent-profile/chat-skills-freeze' &&
      recType !== 'plugin:apsis-group-chat/session'
    ) {
      return
    }
    const agentsSvc = (
      ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }
    ).get('agents')
    const agent = agentsSvc?.get(session.id)
    if (agent) syncSkillForAgent(agent)
  })

  ctx.inject(['apsisAgentProfile' as never], child => {
    const profileSvc = (
      child as unknown as { apsisAgentProfile?: AgentProfileLookup }
    ).apsisAgentProfile
    if (!profileSvc) return
    child.effect(() => {
      syncAllAgents()
      const unsub = profileSvc.subscribe?.(() => {
        syncAllAgents()
      })
      return () => {
        unsub?.()
      }
    }, 'apsis-chat-skills.profile-sync')
  })

  syncAllAgents()

  ctx.on('agent/pre-step', async ({ agent, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    signal.throwIfAborted()

    syncSkillForAgent(agent)
    if (
      chatSkillReg.get(chatSkillTool.name, agent) !== chatSkillTool ||
      ctx.tools.get(chatSkillTool.name, agent) !== chatSkillTool
    ) {
      return decision
    }
    const { allowed, blocked } = getAllowedSetsForAgent(agent)
    let hasAnyAllowed = false
    for (const s of allowed) {
      if (!blocked.has(s)) {
        hasAnyAllowed = true
        break
      }
    }
    if (!hasAnyAllowed) return decision

    const skills = discoverAllowedSkillsInRoots(roots, allowed, blocked).filter(
      s => s.invocation.modelInvocable,
    )
    if (skills.length === 0) return decision

    const entries = skills.map(s => ({
      name: s.name,
      description: normalizeDescription(s.description, maxDescLen),
    }))
    const digest = digestEntries(entries)
    const history = lastPublishedCatalogDigest(agent)
    if (history.visibleDigest === digest) return decision

    const catalogMsg: UserMessage = createUserMessage({
      content: [
        {
          type: 'text',
          text: [
            '<system-reminder>',
            'The following conversational skills are allowlisted for this Chat Mode session:',
            '',
            '<available_skills>',
            ...entries.map(e => `- \`${e.name}\`: ${escapeText(e.description)}`),
            '</available_skills>',
            '',
            'Call the `skill` tool with the exact skill name only when relevant to the conversation.',
            '</system-reminder>',
          ].join('\n'),
        },
      ],
      source: {
        kind: 'skill-catalog' as never,
        form: 'catalog',
        ...(history.published ? { update: true } : {}),
        entries,
      } as never,
    })

    return {
      ...decision,
      messages: [...decision.messages, catalogMsg],
    }
  })
}

export default { name, inject, Config, apply }
