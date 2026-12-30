import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, rmdirSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { dirname, resolve } from 'node:path'
import {
  isUncNetworkPath,
  resolveConnectionRequestRejection,
  type ApsisFieldUiMeta,
  type ApsisLastError,
  type HostConnectionAuthLike,
} from '@apsis-ai/core-infra'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import { installModelSelection, type Agent, type ModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-host-webserver'
import {
  createAssistantMessage,
  createSystemMessage,
  createUserMessage,
  type ContentBlock,
  type GenerateOptions,
  type Message,
} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-plan-mode'
import {
  SessionSeq,
  deriveEventMessage,
  isReplacementSurfaceEvent,
  type Session,
  type SessionEvent,
  type SessionId,
  type SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import {
  appendPluginRecord,
  foldSurface,
  pluginRecordOf,
} from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-settings'
import type { SkillCatalogSnapshot, SkillDefinition, SkillSummary, SkillViewOptions } from '@deepseek-ai/dsh-skill'
import { PERSONA_PREFIX_SECTION } from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { applyBalanceEvent, balanceProjection, createBalanceTracker, type DeepSeekRoutes } from './deepseek-balance.js'
import {
  buildTaskHandoffNoticeMessage,
  summarizeSessionForTaskHandoff,
} from './handoff-task.js'
import {
  AGENT_PROFILE_ACTIONS_PATH,
  AGENT_PROFILE_AVATARS_PATH,
  AGENT_PROFILE_SNAPSHOT_PATH,
  AGENT_PROFILE_USER_AVATARS_PATH,
  mountAgentProfileWebRoutes,
  type AgentProfileWebBridgeHandle,
} from './sse-bridge.js'
import {
  AgentProfileError,
  AgentProfileStore,
  AgentSessionLockedError,
  assertSafeAgentSlug,
  assertSafeUserPersonaSlug,
  DEFAULT_ACCENT_PALETTE,
  isSafeAgentSlug,
  validateDefaultWorkspacePath,
  validateExternalPersonaFilePath,
} from './store.js'
import {
  REGENERATE_SENTINEL_SOURCE_KIND,
  collectSafeReadOnlyToolCallIds,
  computeTurnVersionsSummaryFromEvents,
  extractAssistantTextFromEvents,
  extractUserPromptText,
  hasNonEmptyUserContent,
  isExternalSideEffectToolEvent,
  isOrdinaryUserSurfaceEvent,
  isRegenerateSentinelMessage,
  replaceUserContentText,
  turnVersionsProjectionDefinition,
} from './turn-versions.js'
import type {
  ActivateTurnVersionInput,
  ActivateTurnVersionResult,
  AgentProfileClientActionRequest,
  AgentProfileRecord,
  AgentProfileSummary,
  ApsisAgentProfileSnapshot,
  CreateAgentProfileInput,
  CreateUserPersonaInput,
  DeleteAgentProfileOptions,
  DeleteAgentProfileResult,
  EditUserPromptInput,
  EditUserPromptResult,
  EditedPromptEntry,
  ManagedPersonaVersionDetail,
  ManagedPersonaVersionSummary,
  ModePresetView,
  OrphanAgentMemorySummary,
  PersonaReadResult,
  PreflightDeleteAgentProfileResult,
  PurgeOrphanAgentResult,
  RegenerateLastTurnResult,
  ReorderAgentProfilesResult,
  RestoreOrphanAgentResult,
  RollbackManagedPersonaVersionResult,
  SessionAgentModeView,
  SessionModeKind,
  TaskHandoffRecord,
  TaskHandoffResult,
  TurnVersionRecord,
  TurnVersionsListResult,
  UpdateAgentProfileInput,
  UpdateUserPersonaInput,
  UploadAgentAvatarInput,
  UploadAgentAvatarResult,
  UploadUserPersonaAvatarInput,
  UploadUserPersonaAvatarResult,
  UserPersonaRecord,
} from './types.js'

export { APSIS_CHAT_ALLOWED_TOOL_NAMES, parseSimpleSkillMarkdown } from './chat-skills.js'
export * from './handoff-task.js'
export * from './sse-bridge.js'
export * from './store.js'
export * from './turn-versions.js'
export * from './types.js'

export interface ApsisRegenerateSentinelMessageSource {
  readonly kind: 'apsis:regenerate-sentinel'
  readonly sessionId: string
  readonly token: string
  /** Only a failed, output-free model call can be folded away on resend. */
  readonly retryEmptyTurn?: number
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'apsis:regenerate-sentinel': ApsisRegenerateSentinelMessageSource
  }
}

export interface FrozenPersonaRecord {
  readonly agentId: string
  readonly sha256: string
  readonly text: string
  readonly frozenAt: string
}

export interface FrozenUserPersonaRecord {
  readonly personaId: string | null
  readonly sha256: string
  readonly text: string
  readonly frozenAt: string
}

export const MODE_GUIDANCE_VERSION = 1

export interface FrozenModeGuidanceRecord {
  /** Frozen alongside the mode on turn one. Missing in pre-feedback sessions means silent. */
  readonly feedbackGuidance?: string
  readonly version: number
  readonly presetId: string | null
  readonly sha256: string
  readonly text: string
  readonly frozenAt: string
}

export const FEEDBACK_GUIDANCE = [
  '<apsis-feedback-guidance>',
  'If the user encounters a clear Apsis application bug, repeated runtime failure, or explicitly expresses frustration with Apsis itself, you may briefly offer to draft a feedback report via `draft_feedback` (which only opens an editable review dialog for the user and never sends anything automatically).',
  '- Propose this at most once per session; if the user declines or ignores it, do not bring it up again.',
  '- Never suggest feedback during ordinary chat, coding, or routine tasks unrelated to Apsis defects.',
  '</apsis-feedback-guidance>',
].join('\n')

const USER_PROFILE_TAG_TEST_RE = /<user-profile\b[^>]*>[\s\S]*?<\/user-profile>/i
const USER_PROFILE_TAG_STRIP_RE = /<user-profile\b[^>]*>[\s\S]*?<\/user-profile>/gi
const MODE_GUIDANCE_TAG_TEST_RE = /<apsis-session-mode\b[^>]*>[\s\S]*?<\/apsis-session-mode>/i
const MODE_GUIDANCE_TAG_STRIP_RE = /<apsis-session-mode\b[^>]*>[\s\S]*?<\/apsis-session-mode>/gi
const SUBAGENT_IGNORED_BTW_KINDS: ReadonlySet<string> = new Set([
  'apsis:btw-context',
  'apsis:btw-promoted',
])

const MODE_GUIDANCE_CHAT_TEXT = [
  '<apsis-session-mode mode="chat">',
  'You are in Apsis Chat Mode, a lightweight conversational space without local filesystem, terminal, browser, or subagent tools.',
  "- Respond in the user's language unless the user or your active persona instructions specify otherwise.",
  '- Rely on conversation context, user-supplied snippets or attachments, long-term memory, and web tools when enabled; do not claim to inspect local disk paths, edit workspace files, or run commands.',
  '- If a request requires workspace file edits, terminal execution, browser automation, or multi-step engineering, help with what you can and let the user know they can open a new Task Mode session or hand off this conversation to Task Mode.',
  '- Rich client rendering: fenced `mermaid` blocks render inline; self-contained `html`, `svg`, `jsx`/`tsx`, and titled `markdown` blocks can open in an offline preview canvas with no external network/CDN access by default. Use rich previews when the user asks for an artifact or when a diagram/visual materially clarifies the answer — avoid unsolicited visuals in ordinary chat.',
  '</apsis-session-mode>',
].join('\n')

const MODE_GUIDANCE_TASK_TEXT = [
  '<apsis-session-mode mode="task">',
  'You are in Apsis Task Mode, a full workspace for engineering, research, and creation.',
  "- Respond in the user's language unless the user or your active persona instructions specify otherwise.",
  '- Verify before acting or claiming: inspect files, state, and command outputs before making edits or reporting results; never fabricate tool outputs or unobserved paths.',
  "- Background automation & reminders: only create or modify scheduled/background tasks at the user's explicit request (never silently turn a one-time reminder into a recurring job). Use `schedule_*` (when available) for simple current-session reminders, one-time (`COUNT=1`) reminders, or lightweight recurring runs that open a fresh session each time (`target: \"new\"`); use `trigger_*` (when available) for automations running in a dedicated reusable session, autonomous heartbeats, 0-token script probes, file watchers, webhooks, or multi-channel notifications.",
  "- Rich client rendering: fenced `mermaid` blocks render inline; fenced `html`, `svg`, `jsx`/`tsx`, and titled `markdown` blocks (optionally annotated with `title=\"...\"` or `id=\"...\"` for versioned updates) open in Apsis's sandboxed preview canvas. The preview sandbox blocks external network requests by default, so prefer self-contained code without external CDNs unless external assets are explicitly needed. Use rich previews when requested or when a diagram, UI prototype, or standalone artifact materially helps.",
  '</apsis-session-mode>',
].join('\n')

const MODE_GUIDANCE_CREATOR_TEXT = [
  '<apsis-session-mode mode="creator">',
  'You are in Apsis Creator Mode for safely inspecting and customizing Apsis (presets, plugins, profiles, and local bundles) using available runtime reflection (`cordis_inspect`) and bundle management (`plugin_manager`) tools.',
  "- Respond in the user's language unless the user or your active persona instructions specify otherwise.",
  '- When available, load the `apsis-doc` and `dsh-doc` skills before proposing or making runtime or bundle changes.',
  '- Respect active plan-mode and approval rules; keep customizations inside local managed bundles, back up before risky mutations, verify changes after reload, and do not edit upstream core files unless explicitly requested.',
  "- Only create or modify scheduled/background tasks at the user's explicit request (`schedule_*` for simple current-session, one-time `COUNT=1`, or fresh-session-each-run `target: \"new\"` reminders; `trigger_*` for dedicated reusable-session automations, probes, watchers, webhooks, or heartbeats).",
  '- Apsis builds on the open-source DeepSeek Harness (DSH) microkernel: refer to this application as Apsis in user-facing responses, while using accurate DSH package and API names at the technical layer.',
  '</apsis-session-mode>',
].join('\n')

/**
 * Render the orthogonal `<apsis-session-mode>` guidance section for built-in Apsis presets.
 * Returns `""` for unknown or custom user presets so custom presets retain full prompt control.
 */
export function renderModeGuidancePrompt(presetId: string | null | undefined): string {
  if (!presetId) return ''
  if (presetId === 'apsis-chat') return MODE_GUIDANCE_CHAT_TEXT
  if (presetId === 'apsis-task' || presetId === 'apsis') return MODE_GUIDANCE_TASK_TEXT
  if (presetId === 'apsis-creator' || presetId === 'cordis') return MODE_GUIDANCE_CREATOR_TEXT
  return ''
}

function escapeUserProfileXmlText(value: string): string {
  return value.replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Strip any `<user-profile>...</user-profile>` XML section from system prompt text
 * (used for forked subagent isolation `P1-10`).
 */
export function stripUserProfileBlocks(text: string): string {
  if (!text || !USER_PROFILE_TAG_TEST_RE.test(text)) return text
  return text
    .replace(USER_PROFILE_TAG_STRIP_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Strip any `<apsis-session-mode>...</apsis-session-mode>` XML section from system prompt text
 * (used for forked subagent isolation `W-15`).
 */
export function stripModeGuidanceBlocks(text: string): string {
  if (!text || !MODE_GUIDANCE_TAG_TEST_RE.test(text)) return text
  return text
    .replace(MODE_GUIDANCE_TAG_STRIP_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Strip foreground-only `<user-profile>` and `<apsis-session-mode>` blocks from text
 * inherited by a forked subagent.
 */
export function stripSubagentForegroundBlocks(text: string): string {
  return stripModeGuidanceBlocks(stripUserProfileBlocks(text))
    .replace(/<apsis-feedback-guidance>[\s\S]*?<\/apsis-feedback-guidance>/gi, '').trim()
}

function hasForegroundBlocks(text: string): boolean {
  return USER_PROFILE_TAG_TEST_RE.test(text) || MODE_GUIDANCE_TAG_TEST_RE.test(text)
    || /<apsis-feedback-guidance>/i.test(text)
}

/**
 * Remove `present`-tool sentences from upstream `ui:deliverable-file-references` when
 * `read` is available but `present` is not exposed in the active toolset.
 */
export function stripPresentDeliverableGuidance(text: string): string {
  if (!text) return text
  return text
    .replace(/\s*Do not call present [^.]*\./gi, '')
    .replace(/\s*Use present to publish [^.]*\./gi, '')
    .replace(/\s*Hosts that support file cards can show the presented file [^.]*\./gi, '')
    .replace(/\s*Avoid repeating results already shown inline unless the separate card adds useful access\./gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

/**
 * Format an active User Persona into a compact `<user-profile>` system prompt section.
 * Escapes angle brackets inside `displayName` and `bio` (`P2-12`) so user-supplied text
 * cannot close `<user-profile>` or inject spoofed XML tags.
 * Returns `""` when no persona is active or both trimmed `displayName` and `bio` are empty.
 */
export function renderUserProfilePrompt(
  persona: Pick<UserPersonaRecord, 'displayName' | 'bio'> | undefined | null,
): string {
  if (!persona) return ''
  const name = persona.displayName.trim()
  const bio = persona.bio.trim()
  if (!name && !bio) return ''
  const lines: string[] = ['<user-profile>']
  if (name) lines.push(`Name: ${escapeUserProfileXmlText(name)}`)
  if (bio) lines.push(`Bio: ${escapeUserProfileXmlText(bio)}`)
  lines.push('</user-profile>')
  return lines.join('\n')
}

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    'plugin:apsis-agent-profile/binding': {
      readonly agentId: string
      readonly boundAt: string
    }
    'plugin:apsis-agent-profile/frozen-persona': FrozenPersonaRecord
    'plugin:apsis-agent-profile/frozen-user-persona': FrozenUserPersonaRecord
    'plugin:apsis-agent-profile/frozen-mode-guidance': FrozenModeGuidanceRecord
    'plugin:apsis-agent-profile/task-handoff': TaskHandoffRecord
    'plugin:apsis-agent-profile/turn-versions': TurnVersionRecord
  }
}

export interface ApsisAgentProfileService {
  readonly isDisposed: boolean
  readonly store: AgentProfileStore

  getDefaultAgentId(): string
  getActiveAgentId(): string
  setActiveAgentId(agentId: string): string
  reorderProfiles(
    agentIds: readonly string[],
    options?: { readonly expectedOrder?: readonly string[] },
  ): ReorderAgentProfilesResult

  listProfiles(): readonly AgentProfileRecord[]
  listProfileSummaries(): readonly AgentProfileSummary[]
  getProfile(agentId: string): AgentProfileRecord | undefined
  createProfile(input: CreateAgentProfileInput): AgentProfileRecord
  updateProfile(agentId: string, patch: UpdateAgentProfileInput): AgentProfileRecord
  deleteProfile(agentId: string): { readonly deletedAgentId: string; readonly activeAgentId: string }
  preflightDeleteProfile(
    agentId: string,
    options?: { readonly purgeMemory?: boolean },
  ): PreflightDeleteAgentProfileResult
  deleteProfileAsync(
    agentId: string,
    options?: DeleteAgentProfileOptions,
  ): Promise<DeleteAgentProfileResult>
  listOrphanAgents(options?: { readonly forceRefresh?: boolean }): readonly OrphanAgentMemorySummary[]
  restoreOrphanAgent(agentId: string): Promise<RestoreOrphanAgentResult>
  purgeOrphanAgent(agentId: string): Promise<PurgeOrphanAgentResult>
  uploadAvatar(input: UploadAgentAvatarInput): UploadAgentAvatarResult

  listUserPersonas(): readonly UserPersonaRecord[]
  getUserPersona(personaId: string): UserPersonaRecord | undefined
  getActiveUserPersonaId(): string | null
  getActiveUserPersona(): UserPersonaRecord | undefined
  createUserPersona(input: CreateUserPersonaInput): UserPersonaRecord
  updateUserPersona(personaId: string, patch: UpdateUserPersonaInput): UserPersonaRecord
  deleteUserPersona(personaId: string): {
    readonly deletedPersonaId: string
    readonly activeUserPersonaId: string | null
  }
  setActiveUserPersona(personaId: string | null): string | null
  uploadUserAvatar(input: UploadUserPersonaAvatarInput): UploadUserPersonaAvatarResult

  writeManagedPersona(
    agentId: string,
    content: string,
    options?: { readonly expectedBaseSha256?: string },
  ): PersonaReadResult
  linkExternalPersona(agentId: string, filePath: string): PersonaReadResult
  unlinkExternalPersona(agentId: string, copyCachedToManaged?: boolean): PersonaReadResult
  refreshExternalPersona(
    agentId: string,
    options?: { readonly timeoutMs?: number },
  ): Promise<PersonaReadResult>
  listPersonaVersions(agentId: string): readonly ManagedPersonaVersionSummary[]
  getPersonaVersion(agentId: string, versionId: string): ManagedPersonaVersionDetail
  rollbackPersonaVersion(agentId: string, versionId: string): RollbackManagedPersonaVersionResult
  readPersonaPrompt(agentId?: string): PersonaReadResult
  readPersonaPromptExact(agentId: string): PersonaReadResult | undefined
  readPersonaPromptForSession(agentId?: string): PersonaReadResult
  resolvePersonaTargetFilePath(agentId: string): string
  notifyPersonaMutated(agentId: string): void

  hasSessionStarted(sessionOrId: Session | string): boolean
  resolveAgentIdForSession(sessionOrId: Session | string): string
  getSessionModeKind(presetId: string | null | undefined): SessionModeKind
  resolvePresetIdForMode(modeInput: string): string

  bindSessionToAgent(
    sessionOrId: Session | string,
    agentId: string,
    options?: {
      readonly preservePreset?: boolean
      readonly applyProfileDefaults?: boolean
    },
  ): Promise<{
    readonly sessionId: string
    readonly agentId: string
    readonly presetId: string | null
  }>

  selectSessionMode(
    sessionOrId: Session | string,
    modeInput: string,
  ): Promise<{
    readonly sessionId: string
    readonly presetId: string
    readonly modeKind: SessionModeKind
  }>

  handoffToTaskSession(options: {
    readonly fromSessionId: string
    readonly summary?: string
    readonly note?: string
    readonly cwd?: string
    readonly useAuxiliaryLlm?: boolean
  }): Promise<TaskHandoffResult>

  getTaskHandoffForSession(sessionOrId: Session | string): TaskHandoffRecord | undefined

  /** Path-A in-place regeneration of the trailing completed turn with durable version snapshots. */
  regenerateLastTurn(sessionOrId: Session | string): Promise<RegenerateLastTurnResult>
  /** Choice-A prompt editing: Path-A in-place replace on clean trailing turn, or auto-fork for earlier/tool turns. */
  editUserPrompt(
    sessionOrId: Session | string,
    input: EditUserPromptInput,
  ): Promise<EditUserPromptResult>
  /** Reactivate an archived version of the trailing clean turn in place so follow-up turns continue from it. */
  activateTurnVersion(
    sessionOrId: Session | string,
    input: ActivateTurnVersionInput,
  ): Promise<ActivateTurnVersionResult>
  /** Pure read-only query of superseded assistant reply versions, superseded turns, and tool-turn state. */
  listTurnVersions(sessionOrId: Session | string): Promise<TurnVersionsListResult>

  getSnapshot(): ApsisAgentProfileSnapshot
  subscribe(listener: (snapshot: ApsisAgentProfileSnapshot) => void): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisAgentProfile: ApsisAgentProfileService
  }
}

function uiMeta(meta: ApsisFieldUiMeta): ApsisFieldUiMeta {
  return meta
}

function readVolatile<T>(field: Volatile<T> | T | undefined, fallback: T): T {
  if (field !== null && typeof field === 'object' && 'get' in field && typeof field.get === 'function') {
    const val = (field as { get(): unknown }).get()
    return val === undefined ? fallback : (val as T)
  }
  return field === undefined ? fallback : (field as T)
}

function isForegroundAgent(agent: Agent | undefined): agent is Agent {
  return Boolean(agent && agent.session?.header?.origin !== 'subagent')
}

const EXACT_APSIS_BOILERPLATE_PREFIXES: ReadonlySet<string> = new Set([
  'You are a capable, honest AI assistant in Apsis, powered by the {{model}} model.',
  'You are a capable, honest AI engineering assistant in Apsis, powered by the {{model}} model.',
  // Legacy Apsis & upstream DSH default prefixes kept for cold-resumed sessions and minimal test stubs
  'You are a helpful AI assistant powered by the {{model}} model.',
  'You are a coding agent powered by the {{model}} model.',
  'You are a helpful software engineer assistant powered by the {{model}} model.',
  'You are a coding agent powered by the {{model}} model. You help the user inspect and customize Apsis and DeepSeek Harness safely via local bundles (load apsis-doc and dsh-doc skills first).',
])

function isApsisBoilerplatePersonaPrefix(text: string): boolean {
  const normalized = text.trim().replace(/\s+/g, ' ')
  return EXACT_APSIS_BOILERPLATE_PREFIXES.has(normalized)
}

const CHAT_FILTERED_CONTEXT_NAMES: ReadonlySet<string> = new Set([
  'sandbox:policy',
  'approval:policy',
])

export const Config = z.object({
  dshHomeDir: z.string().hidden(),
  userHomeDir: z.string().hidden(),
  defaultAgentId: z
    .string()
    .default('default')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'agents',
        order: 10,
        i18nKey: 'apsis.agentProfile.fields.defaultAgentId',
      }),
    ),
  autoApplyActiveAgentOnNewSession: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'agents',
        order: 20,
        i18nKey: 'apsis.agentProfile.fields.autoApplyActiveAgentOnNewSession',
      }),
    ),
  allowUncExternalPersona: z
    .boolean()
    .default(false)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'agents',
        order: 30,
        i18nKey: 'apsis.agentProfile.fields.allowUncExternalPersona',
      }),
    ),
})

export interface Config {
  dshHomeDir?: string
  userHomeDir?: string
  defaultAgentId?: Volatile<string> | string
  autoApplyActiveAgentOnNewSession?: Volatile<boolean> | boolean
  allowUncExternalPersona?: Volatile<boolean> | boolean
}

type LooseMemoryMode = 'write' | 'readonly' | 'incognito'

interface LooseMemoryService {
  bindSessionToAgent?(sessionOrId: Session | string, agentId: string): void
  resolveAgentIdForSession?(sessionOrId: Session | string): string
  getSessionMode?(sessionOrId: Session | string): LooseMemoryMode
  setSessionMode?(sessionOrId: Session | string, mode: LooseMemoryMode): void
  lockForkSessionMode?(
    sessionOrId: Session | string,
    mode: 'readonly' | 'incognito',
    parentOrOptions?:
      | string
      | {
          readonly parentSessionId?: string
          readonly agentId?: string
          readonly isSeededFork?: boolean
          readonly isBtwSession?: boolean
        },
  ): void
  isMemoryEnabled?(): boolean
  resolveInheritedHandoffMemoryMode?(sessionOrId: Session | string): LooseMemoryMode
  reconcileReplacementEvent?(
    sessionOrId: Session | string,
    replacementEvent: SessionEvent,
  ): Promise<unknown>
  reconcileSessionTurnReplacement?(options: {
    readonly sessionId: string
    readonly agentId?: string
    readonly replacedTurnNumbers: readonly number[]
    readonly rewindDreamSeqTo?: number
  }): Promise<unknown>
}

interface LooseSkillsRegistry {
  snapshot?(options?: SkillViewOptions): Promise<SkillCatalogSnapshot>
  list?(options?: SkillViewOptions): Promise<SkillSummary[]>
  get?(name: string, options?: SkillViewOptions): Promise<SkillDefinition | undefined>
}

export const name = 'apsis-agent-profile'

export function classifyPresetModeKind(presetId: string | null | undefined): SessionModeKind {
  if (!presetId) return 'task'
  if (presetId === 'apsis-chat') return 'chat'
  if (presetId === 'apsis-task') return 'task'
  if (presetId === 'apsis-creator') return 'creator'
  if (
    presetId === 'apsis' ||
    presetId === 'standard' ||
    presetId === 'ptc' ||
    presetId === 'minimal' ||
    presetId === 'cordis'
  ) {
    return 'legacy'
  }
  return 'custom'
}

export function normalizeModeToPresetId(rawMode: string): string {
  const trimmed = rawMode.trim()
  if (!trimmed) {
    throw new AgentProfileError(
      'Mode or preset identifier cannot be empty.',
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  const lower = trimmed.toLowerCase()
  if (lower === 'chat' || lower === 'apsis-chat') return 'apsis-chat'
  if (lower === 'task' || lower === 'apsis-task') return 'apsis-task'
  if (lower === 'creator' || lower === 'apsis-creator') return 'apsis-creator'
  return trimmed
}

export function apply(ctx: Context, config: Config = {}): void {
  let disposed = false
  const logger = ctx.logger('apsis-agent-profile')

  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  ctx.on('loader/volatile-update' as never, () => {
    emitChange()
  })

  const dshHomeDir = config.dshHomeDir ? resolve(config.dshHomeDir) : resolveDshHome()
  const readVolatileDefaultAgentId = (): string => {
    const raw = readVolatile(config.defaultAgentId, 'default').trim() || 'default'
    try {
      return assertSafeAgentSlug(raw)
    } catch {
      return 'default'
    }
  }
  const readAllowUncExternalPersona = (): boolean =>
    Boolean(readVolatile(config.allowUncExternalPersona, false))

  const sessionBindings = new Map<string, string>()
  const persistedBindingSessions = new Set<string>()
  const sessionHandoffs = new Map<string, TaskHandoffRecord>()
  const frozenPersonaBySession = new Map<string, FrozenPersonaRecord>()
  const persistedFrozenSessions = new Set<string>()
  const frozenUserPersonaBySession = new Map<string, FrozenUserPersonaRecord>()
  const persistedFrozenUserSessions = new Set<string>()
  const frozenModeGuidanceBySession = new Map<string, FrozenModeGuidanceRecord>()
  const persistedFrozenModeGuidanceSessions = new Set<string>()
  const frozenBlockedSkillsBySession = new Map<string, readonly string[]>()
  const warnedOverlapSessions = new Set<string>()
  const startedSessions = new Set<string>()
  const listeners = new Set<(snapshot: ApsisAgentProfileSnapshot) => void>()

  let revision = 1
  let lastError: ApsisLastError | null = null
  let webBridge: AgentProfileWebBridgeHandle | undefined
  let unregisterStreamTopic: (() => void) | undefined

  interface SessionCreateContext {
    readonly explicitPreset: boolean
    readonly suppressAutoDefaultMode?: boolean
  }
  const createRequestContext = new AsyncLocalStorage<SessionCreateContext>()
  const handoffTargetSessionIds = new Set<string>()

  let cachedPresets: ModePresetView[] = [
    {
      presetId: 'apsis-chat',
      modeKind: 'chat',
      name: 'Chat Mode / 对话模式',
      description: 'Lightweight conversation without coding or terminal tools.',
      isDefault: false,
    },
    {
      presetId: 'apsis-task',
      modeKind: 'task',
      name: 'Task Mode / 任务模式',
      description: 'Full coding, file, shell, subagent, and /plan workflow.',
      isDefault: true,
    },
    {
      presetId: 'apsis-creator',
      modeKind: 'creator',
      name: 'Creator Mode / 创造模式',
      description: 'AI-assisted runtime inspection and local bundle customization.',
      isDefault: false,
    },
  ]

  const getCoreInfra = (): Context['apsisCoreInfra'] | undefined =>
    (ctx as unknown as { get(k: 'apsisCoreInfra'): Context['apsisCoreInfra'] | undefined }).get(
      'apsisCoreInfra',
    )

  const getMemorySvc = (): LooseMemoryService | undefined =>
    (ctx as unknown as { get(k: 'apsisMemory'): LooseMemoryService | undefined }).get('apsisMemory')

  const getPresetsSvc = (): Context['agentPresets'] | undefined =>
    (ctx as unknown as { get(k: 'agentPresets'): Context['agentPresets'] | undefined }).get(
      'agentPresets',
    )

  const getAgentsSvc = (): Context['agents'] | undefined =>
    (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get('agents')

  const getSessionsSvc = (): Context['sessions'] | undefined =>
    (ctx as unknown as { get(k: 'sessions'): Context['sessions'] | undefined }).get('sessions')

  const emitChange = (): void => {
    if (disposed) return
    revision += 1
    getCoreInfra()?.publishStreamTopic('agents')
    if (listeners.size > 0) {
      const snap = buildSnapshot()
      for (const fn of listeners) {
        try {
          fn(snap)
        } catch {
          // Subscriber isolation
        }
      }
    }
  }

  const store = new AgentProfileStore({
    dshHomeDir,
    ...(config.userHomeDir ? { userHomeDir: config.userHomeDir } : {}),
    defaultAgentId: readVolatileDefaultAgentId(),
    getDefaultAgentId: readVolatileDefaultAgentId,
    getAllowUncExternalPersona: readAllowUncExternalPersona,
    onExternalCacheUpdated: () => {
      emitChange()
    },
  })

  const reportError = (where: string, err: unknown): ApsisLastError => {
    const message = err instanceof Error ? err.message : String(err)
    logger.warn(`[${where}] ${message}`)
    const entry: ApsisLastError = {
      at: Date.now(),
      where,
      message,
    }
    lastError = entry
    emitChange()
    return entry
  }

  const refreshPresetsCache = async (): Promise<void> => {
    const presetsSvc = getPresetsSvc()
    if (!presetsSvc) return
    try {
      const list = await presetsSvc.list()
      const defaultId = presetsSvc.defaultId
      const mapped: ModePresetView[] = list.map(row => ({
        presetId: row.id,
        modeKind: classifyPresetModeKind(row.id),
        ...(row.name === undefined ? {} : { name: row.name }),
        ...(row.description === undefined ? {} : { description: row.description }),
        isDefault: row.id === defaultId,
        ...(row.broken === undefined ? {} : { broken: row.broken }),
      }))
      const prevSig = JSON.stringify(cachedPresets)
      const nextSig = JSON.stringify(mapped)
      if (prevSig !== nextSig) {
        cachedPresets = mapped
        emitChange()
      }
    } catch {
      // Ignore transient preset activation races
    }
  }

  const readSessionEventsSafe = (session: Session | undefined): readonly SessionEvent[] => {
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

  const lookupLiveSession = (sessionOrId: Session | string): Session | undefined => {
    if (typeof sessionOrId !== 'string') return sessionOrId
    const clean = sessionOrId.trim().replace(/^s_/, '')
    const fromSessions = getSessionsSvc()?.get(clean as SessionId)
    if (fromSessions) return fromSessions
    return getAgentsSvc()?.get(clean as SessionId)?.session
  }

  const lookupLiveAgent = (sessionOrId: Session | string): Agent | undefined => {
    const sid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id))
      .trim()
      .replace(/^s_/, '')
    return getAgentsSvc()?.get(sid as SessionId)
  }

  const hydrateSessionRecords = (session: Session | undefined): void => {
    if (!session) return
    const sid = String(session.id).replace(/^s_/, '')
    const events = readSessionEventsSafe(session)
    for (const ev of events) {
      if (ev.type === 'turn/start') {
        startedSessions.add(sid)
      }
      const rec = pluginRecordOf(ev)
      if (!rec) continue
      if (
        rec.type === 'plugin:apsis-agent-profile/binding' &&
        rec.data &&
        typeof (rec.data as { agentId?: unknown }).agentId === 'string'
      ) {
        try {
          sessionBindings.set(sid, assertSafeAgentSlug((rec.data as { agentId: string }).agentId))
          persistedBindingSessions.add(sid)
        } catch {
          // Ignore malformed slug
        }
      } else if (
        rec.type === 'plugin:apsis-memory/agent-binding' &&
        !sessionBindings.has(sid) &&
        rec.data &&
        typeof (rec.data as { agentId?: unknown }).agentId === 'string'
      ) {
        try {
          sessionBindings.set(sid, assertSafeAgentSlug((rec.data as { agentId: string }).agentId))
        } catch {
          // Ignore
        }
      } else if (
        rec.type === 'plugin:apsis-agent-profile/frozen-persona' &&
        rec.data &&
        typeof (rec.data as { agentId?: unknown }).agentId === 'string' &&
        typeof (rec.data as { text?: unknown }).text === 'string'
      ) {
        try {
          const data = rec.data as FrozenPersonaRecord
          const safeId = assertSafeAgentSlug(data.agentId)
          frozenPersonaBySession.set(sid, {
            agentId: safeId,
            sha256:
              typeof data.sha256 === 'string' && data.sha256
                ? data.sha256
                : createHash('sha256').update(data.text).digest('hex'),
            text: data.text,
            frozenAt: typeof data.frozenAt === 'string' ? data.frozenAt : new Date().toISOString(),
          })
          persistedFrozenSessions.add(sid)
        } catch {
          // Ignore malformed frozen persona record
        }
      } else if (
        rec.type === 'plugin:apsis-agent-profile/frozen-user-persona' &&
        rec.data &&
        typeof (rec.data as { text?: unknown }).text === 'string'
      ) {
        const data = rec.data as Partial<FrozenUserPersonaRecord>
        let safePersonaId: string | null = null
        if (typeof data.personaId === 'string' && data.personaId.trim()) {
          try {
            safePersonaId = assertSafeUserPersonaSlug(data.personaId)
          } catch {
            safePersonaId = null
          }
        }
        const text = data.text as string
        frozenUserPersonaBySession.set(sid, {
          personaId: safePersonaId,
          sha256:
            typeof data.sha256 === 'string' && data.sha256
              ? data.sha256
              : createHash('sha256').update(text).digest('hex'),
          text,
          frozenAt: typeof data.frozenAt === 'string' ? data.frozenAt : new Date().toISOString(),
        })
        persistedFrozenUserSessions.add(sid)
      } else if (
        rec.type === 'plugin:apsis-agent-profile/frozen-mode-guidance' &&
        rec.data &&
        typeof (rec.data as { text?: unknown }).text === 'string'
      ) {
        const data = rec.data as Partial<FrozenModeGuidanceRecord>
        const text = data.text as string
        const presetId =
          typeof data.presetId === 'string' && data.presetId.trim() ? data.presetId.trim() : null
        frozenModeGuidanceBySession.set(sid, {
          feedbackGuidance: typeof data.feedbackGuidance === 'string' ? data.feedbackGuidance : '',
          version:
            typeof data.version === 'number' && Number.isFinite(data.version)
              ? data.version
              : MODE_GUIDANCE_VERSION,
          presetId,
          sha256:
            typeof data.sha256 === 'string' && data.sha256
              ? data.sha256
              : createHash('sha256').update(text).digest('hex'),
          text,
          frozenAt: typeof data.frozenAt === 'string' ? data.frozenAt : new Date().toISOString(),
        })
        persistedFrozenModeGuidanceSessions.add(sid)
      } else if (
        rec.type === 'plugin:apsis-agent-profile/task-handoff' &&
        rec.data &&
        typeof (rec.data as { fromSessionId?: unknown }).fromSessionId === 'string'
      ) {
        sessionHandoffs.set(sid, rec.data as TaskHandoffRecord)
      }
    }
  }

  const hasSessionStarted = (sessionOrId: Session | string): boolean => {
    const sid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id))
      .trim()
      .replace(/^s_/, '')
    if (startedSessions.has(sid)) return true
    const session = lookupLiveSession(sessionOrId)
    if (!session) return false
    hydrateSessionRecords(session)
    if (startedSessions.has(sid)) return true

    const agentsSvc = getAgentsSvc()
    if (agentsSvc && typeof agentsSvc.turnBoundaryOf === 'function') {
      try {
        const boundary = agentsSvc.turnBoundaryOf(session)
        if (boundary.openTurnStartSeq !== null || boundary.lastTurn > 0) {
          startedSessions.add(sid)
          return true
        }
      } catch {
        // Fallback below for lightweight test stubs
      }
    }

    const events = readSessionEventsSafe(session)
    if (events.some(ev => ev.type === 'turn/start')) {
      startedSessions.add(sid)
      return true
    }

    const maybeDerive = session as unknown as { deriveMessages?: () => readonly unknown[] }
    if (events.length === 0 && typeof maybeDerive.deriveMessages === 'function') {
      try {
        const derived = maybeDerive.deriveMessages()
        if (Array.isArray(derived) && derived.length > 0) {
          startedSessions.add(sid)
          return true
        }
      } catch {
        // Ignore
      }
    }
    return false
  }

  const isSharedGroupSession = (session: Session): boolean => {
    const origin = (session.header as { origin?: string } | undefined)?.origin
    if (origin === 'group-chat' || origin === 'group') return true
    const events = readSessionEventsSafe(session)
    return events.some(ev => {
      const rec = pluginRecordOf(ev)
      return (rec as { type?: string } | undefined)?.type === 'plugin:apsis-group-chat/session'
    })
  }

  const tryAppendPluginRecord = <K extends keyof import('@deepseek-ai/dsh-session').PluginRecordMap>(
    session: Session | undefined,
    type: K,
    data: import('@deepseek-ai/dsh-session').PluginRecordMap[K],
  ): boolean => {
    if (!session) return false
    try {
      appendPluginRecord(session, type, data)
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : ''
      if (msg.includes('cannot reenter') || msg.includes('before session/created completes')) {
        queueMicrotask(() => {
          if (disposed) return
          try {
            appendPluginRecord(session, type, data)
          } catch {
            // Safe skip if detached
          }
        })
        return true
      }
      return false
    }
  }

  const resolvePresetForSession = (session: Session | undefined, liveAgent?: Agent): string | null => {
    const presetsSvc = getPresetsSvc()
    if (presetsSvc && session) {
      try {
        const recorded = presetsSvc.presetForSession(session)
        if (recorded) return recorded
      } catch {
        // Fallback below
      }
    }
    if (presetsSvc && liveAgent?.ctx) {
      try {
        const composed = presetsSvc.composedPreset(liveAgent.ctx)
        if (composed) return composed
      } catch {
        // Fallback below
      }
    }
    if (session) {
      const events = readSessionEventsSafe(session)
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i]
        if (
          ev?.type === 'agent-preset/selected' &&
          typeof (ev.data as { agentPreset?: unknown })?.agentPreset === 'string'
        ) {
          return (ev.data as { agentPreset: string }).agentPreset
        }
      }
    }
    const headerPreset = (session?.header as { agentPreset?: string } | undefined)?.agentPreset
    if (typeof headerPreset === 'string' && headerPreset.trim()) {
      return headerPreset.trim()
    }
    return presetsSvc?.defaultId ?? null
  }

  const resolveAgentIdForSession = (sessionOrId: Session | string): string => {
    const visited = new Set<string>()
    let cur: Session | string | undefined = sessionOrId

    while (cur !== undefined && visited.size < 16) {
      const live = lookupLiveSession(cur)
      if (live) hydrateSessionRecords(live)
      const sid = (typeof cur === 'string' ? cur : String(cur.id)).trim().replace(/^s_/, '')
      if (!sid || visited.has(sid)) break
      visited.add(sid)

      const direct = sessionBindings.get(sid)
      if (direct) return direct

      const parentId = live?.header?.parentSession ? String(live.header.parentSession) : undefined
      cur = parentId
    }

    const memSvc = getMemorySvc()
    if (memSvc?.resolveAgentIdForSession) {
      try {
        const fromMem = memSvc.resolveAgentIdForSession(sessionOrId)
        if (fromMem && store.getProfile(fromMem)) {
          return fromMem
        }
      } catch {
        // Ignore
      }
    }

    return store.getActiveAgentId()
  }

  /**
   * Look up a frozen persona record on this session or along its `parentSession` fork lineage (`A-P2-01`).
   */
  const findInheritedFrozenPersona = (
    session: Session,
    expectedAgentId: string,
  ): FrozenPersonaRecord | undefined => {
    const visited = new Set<string>()
    let cur: Session | string | undefined = session

    while (cur !== undefined && visited.size < 16) {
      const live = lookupLiveSession(cur)
      if (live) hydrateSessionRecords(live)
      const sid = (typeof cur === 'string' ? cur : String(cur.id)).trim().replace(/^s_/, '')
      if (!sid || visited.has(sid)) break
      visited.add(sid)

      const rec = frozenPersonaBySession.get(sid)
      if (rec && rec.agentId === expectedAgentId) {
        return rec
      }

      const parentId = live?.header?.parentSession ? String(live.header.parentSession) : undefined
      cur = parentId
    }
    return undefined
  }

  /**
   * Look up a frozen user-persona record on this session or along its `parentSession` fork lineage.
   */
  const findInheritedFrozenUserPersona = (
    session: Session,
  ): FrozenUserPersonaRecord | undefined => {
    const visited = new Set<string>()
    let cur: Session | string | undefined = session

    while (cur !== undefined && visited.size < 16) {
      const live = lookupLiveSession(cur)
      if (live) hydrateSessionRecords(live)
      const sid = (typeof cur === 'string' ? cur : String(cur.id)).trim().replace(/^s_/, '')
      if (!sid || visited.has(sid)) break
      visited.add(sid)

      const rec = frozenUserPersonaBySession.get(sid)
      if (rec) {
        return rec
      }

      const parentId = live?.header?.parentSession ? String(live.header.parentSession) : undefined
      cur = parentId
    }
    return undefined
  }

  /**
   * Returns `true` when `session` already contains prior conversation history (messages, system
   * prompt, completed turns, or turn > 1), distinguishing pre-existing sessions resumed after
   * the User Personas feature launched from brand-new sessions starting Turn 1 (`P1-11`).
   */
  const sessionHasPriorConversationHistory = (session: Session): boolean => {
    const events = readSessionEventsSafe(session)
    let turnStartCount = 0
    for (const ev of events) {
      if (
        ev.type === 'user/message' ||
        ev.type === 'assistant/message' ||
        ev.type === 'system/message' ||
        ev.type === 'turn/end'
      ) {
        return true
      }
      if (ev.type === 'turn/start') {
        turnStartCount += 1
        const turnNum = (ev.data as { turn?: unknown } | undefined)?.turn
        if (turnStartCount > 1 || (typeof turnNum === 'number' && turnNum > 1)) {
          return true
        }
      }
    }

    const agentsSvc = getAgentsSvc()
    if (agentsSvc && typeof agentsSvc.turnBoundaryOf === 'function') {
      try {
        const boundary = agentsSvc.turnBoundaryOf(session)
        if (
          boundary.lastTurn > 1 ||
          (boundary.lastTurn >= 1 && boundary.openTurnStartSeq === null)
        ) {
          return true
        }
      } catch {
        // Fallback below for lightweight test stubs
      }
    }

    if (events.length === 0) {
      const maybeDerive = session as unknown as { deriveMessages?: () => readonly Message[] }
      if (typeof maybeDerive.deriveMessages === 'function') {
        try {
          const derived = maybeDerive.deriveMessages()
          if (
            Array.isArray(derived) &&
            derived.some(m => m.role === 'user' || m.role === 'assistant' || m.role === 'system')
          ) {
            return true
          }
        } catch {
          // Ignore
        }
      }
    }

    return false
  }

  /**
   * Returns `true` if `session` or any ancestor along its `parentSession` lineage already has
   * prior conversation history without a recorded `frozen-user-persona` (`P1-11`).
   */
  const isLegacyPreFeatureUserPersonaLineage = (session: Session): boolean => {
    const visited = new Set<string>()
    let cur: Session | string | undefined = session
    let depth = 0

    while (cur !== undefined && visited.size < 16) {
      const live = lookupLiveSession(cur)
      if (live) hydrateSessionRecords(live)
      const sid = (typeof cur === 'string' ? cur : String(cur.id)).trim().replace(/^s_/, '')
      if (!sid || visited.has(sid)) break
      visited.add(sid)

      if (frozenUserPersonaBySession.has(sid)) {
        return false
      }

      if (live) {
        if (sessionHasPriorConversationHistory(live)) {
          return true
        }
        if (depth > 0 && hasSessionStarted(live)) {
          return true
        }
      }

      const parentId = live?.header?.parentSession ? String(live.header.parentSession) : undefined
      cur = parentId
      depth += 1
    }

    return false
  }

  /**
   * Persist frozen `<user-profile>` text (including `""` when no persona is active) into an
   * ignorable session plugin record once a single-chat session starts so mid-session persona
   * switches never churn the prompt Prefix KV Cache.
   * Pre-existing sessions resumed after feature launch (or forked from pre-feature parents
   * that already have messages without a `frozen-user-persona` record) freeze `""` instead of
   * backfilling today's active global User Persona (`P1-11`).
   */
  const ensureSessionUserPersonaFrozen = (
    session: Session,
    options?: { readonly legacyIfMissing?: boolean },
  ): FrozenUserPersonaRecord | undefined => {
    if (session.header?.origin === 'subagent' || isSharedGroupSession(session)) {
      return undefined
    }
    hydrateSessionRecords(session)
    const sid = String(session.id).replace(/^s_/, '')

    let frozen = findInheritedFrozenUserPersona(session)
    if (!frozen) {
      const isLegacy =
        options?.legacyIfMissing === true || isLegacyPreFeatureUserPersonaLineage(session)
      if (isLegacy) {
        frozen = {
          personaId: null,
          sha256: createHash('sha256').update('').digest('hex'),
          text: '',
          frozenAt: new Date().toISOString(),
        }
      } else {
        const active = store.getActiveUserPersona()
        const rendered = renderUserProfilePrompt(active)
        frozen = {
          personaId: active?.personaId ?? null,
          sha256: createHash('sha256').update(rendered).digest('hex'),
          text: rendered,
          frozenAt: new Date().toISOString(),
        }
      }
    }

    frozenUserPersonaBySession.set(sid, frozen)
    if (!persistedFrozenUserSessions.has(sid)) {
      if (
        tryAppendPluginRecord(session, 'plugin:apsis-agent-profile/frozen-user-persona', frozen)
      ) {
        persistedFrozenUserSessions.add(sid)
      }
    }
    return frozen
  }

  /**
   * Look up a frozen mode-guidance record on this session or along its `parentSession` fork lineage (`W-15`).
   * Own-session records always take precedence; ancestor records are inherited when the preset matches.
   */
  const findInheritedFrozenModeGuidance = (
    session: Session,
    expectedPresetId: string | null,
  ): FrozenModeGuidanceRecord | undefined => {
    const visited = new Set<string>()
    let cur: Session | string | undefined = session
    let depth = 0

    while (cur !== undefined && visited.size < 16) {
      const live = lookupLiveSession(cur)
      if (live) hydrateSessionRecords(live)
      const sid = (typeof cur === 'string' ? cur : String(cur.id)).trim().replace(/^s_/, '')
      if (!sid || visited.has(sid)) break
      visited.add(sid)

      const rec = frozenModeGuidanceBySession.get(sid)
      if (rec) {
        if (depth === 0 || !expectedPresetId || rec.presetId === expectedPresetId) {
          return rec
        }
      }

      const parentId = live?.header?.parentSession ? String(live.header.parentSession) : undefined
      cur = parentId
      depth += 1
    }
    return undefined
  }

  /**
   * Returns `true` when `session` already has a committed `system/message`, `assistant/message`,
   * `turn/end`, or Turn > 1 (distinguishing pre-5E-6 legacy sessions that already emitted a system
   * prompt from brand-new Turn 1 sessions entering their first `system/message`).
   */
  const hasPriorSystemOrCompletedHistory = (session: Session): boolean => {
    const events = readSessionEventsSafe(session)
    let turnStartCount = 0
    for (const ev of events) {
      if (
        ev.type === 'system/message' ||
        ev.type === 'assistant/message' ||
        ev.type === 'turn/end'
      ) {
        return true
      }
      if (ev.type === 'turn/start') {
        turnStartCount += 1
        const turnNum = (ev.data as { turn?: unknown } | undefined)?.turn
        if (turnStartCount > 1 || (typeof turnNum === 'number' && turnNum > 1)) {
          return true
        }
      }
    }

    const agentsSvc = getAgentsSvc()
    if (agentsSvc && typeof agentsSvc.turnBoundaryOf === 'function') {
      try {
        const boundary = agentsSvc.turnBoundaryOf(session)
        if (
          boundary.lastTurn > 1 ||
          (boundary.lastTurn >= 1 && boundary.openTurnStartSeq === null)
        ) {
          return true
        }
      } catch {
        // Fallback below for lightweight test stubs
      }
    }

    if (events.length === 0) {
      const maybeDerive = session as unknown as { deriveMessages?: () => readonly Message[] }
      if (typeof maybeDerive.deriveMessages === 'function') {
        try {
          const derived = maybeDerive.deriveMessages()
          if (
            Array.isArray(derived) &&
            derived.some(m => m.role === 'system' || m.role === 'assistant')
          ) {
            return true
          }
        } catch {
          // Ignore
        }
      }
    }

    return false
  }

  /**
   * Returns `true` if `session` or any ancestor along its `parentSession` lineage already committed
   * a `system/message` / completed turn without recording `frozen-mode-guidance` (`W-15`).
   */
  const isLegacyPreFeatureModeGuidanceLineage = (session: Session): boolean => {
    const visited = new Set<string>()
    let cur: Session | string | undefined = session

    while (cur !== undefined && visited.size < 16) {
      const live = lookupLiveSession(cur)
      if (live) hydrateSessionRecords(live)
      const sid = (typeof cur === 'string' ? cur : String(cur.id)).trim().replace(/^s_/, '')
      if (!sid || visited.has(sid)) break
      visited.add(sid)

      if (frozenModeGuidanceBySession.has(sid)) {
        return false
      }

      if (live && hasPriorSystemOrCompletedHistory(live)) {
        return true
      }

      const parentId = live?.header?.parentSession ? String(live.header.parentSession) : undefined
      cur = parentId
    }

    return false
  }

  /**
   * Persist frozen `<apsis-session-mode>` guidance (including explicit `""` for legacy or custom
   * sessions) on first system-prompt admission so future prompt upgrades or `/btw` forks never
   * churn Prefix KV Cache (`W-15`).
   */
  const ensureSessionModeGuidanceFrozen = (
    session: Session,
    liveAgent?: Agent,
  ): FrozenModeGuidanceRecord | undefined => {
    if (session.header?.origin === 'subagent' || isSharedGroupSession(session)) {
      return undefined
    }
    hydrateSessionRecords(session)
    const sid = String(session.id).replace(/^s_/, '')
    const resolvedPresetId = resolvePresetForSession(session, liveAgent ?? lookupLiveAgent(session))

    let frozen = findInheritedFrozenModeGuidance(session, resolvedPresetId)
    if (!frozen) {
      const legacy = isLegacyPreFeatureModeGuidanceLineage(session)
      const text = legacy ? '' : renderModeGuidancePrompt(resolvedPresetId)
      frozen = {
        feedbackGuidance: legacy || getCoreInfra()?.feedbackProactiveSuggest?.() === false ? '' : FEEDBACK_GUIDANCE,
        version: MODE_GUIDANCE_VERSION,
        presetId: resolvedPresetId,
        sha256: createHash('sha256').update(text).digest('hex'),
        text,
        frozenAt: new Date().toISOString(),
      }
    }

    frozenModeGuidanceBySession.set(sid, frozen)
    if (!persistedFrozenModeGuidanceSessions.has(sid)) {
      if (
        tryAppendPluginRecord(session, 'plugin:apsis-agent-profile/frozen-mode-guidance', frozen)
      ) {
        persistedFrozenModeGuidanceSessions.add(sid)
      }
    }
    return frozen
  }

  const warnIfWorkspaceAgentsMdOverlaps = (session: Session, agentId: string): void => {
    const sid = String(session.id).replace(/^s_/, '')
    if (warnedOverlapSessions.has(sid)) return
    const profile = store.getProfile(agentId)
    if (!profile) return
    const cwd = session.header?.cwd
    const warning = store.detectWorkspaceAgentsMdOverlap(profile, cwd)
    if (warning) {
      warnedOverlapSessions.add(sid)
      logger.warn(warning)
    }
  }

  /**
   * Persist both session identity binding (even for `default`!) and frozen persona text/sha256
   * into ignorable session plugin records once a session starts (`A-P1-03` & `A-P2-01`).
   */
  const ensureSessionIdentityAndPersonaFrozen = (
    session: Session,
    options?: { readonly legacyIfMissingUserPersona?: boolean },
  ): FrozenPersonaRecord | undefined => {
    if (session.header?.origin === 'subagent' || isSharedGroupSession(session)) {
      return undefined
    }
    hydrateSessionRecords(session)
    const sid = String(session.id).replace(/^s_/, '')
    const agentId = resolveAgentIdForSession(session)

    if (!sessionBindings.has(sid)) {
      sessionBindings.set(sid, agentId)
    }
    if (!persistedBindingSessions.has(sid)) {
      if (
        tryAppendPluginRecord(session, 'plugin:apsis-agent-profile/binding', {
          agentId,
          boundAt: new Date().toISOString(),
        })
      ) {
        persistedBindingSessions.add(sid)
      }
    }

    let frozen = findInheritedFrozenPersona(session, agentId)
    if (!frozen) {
      const rendered = store
        .readPersonaPromptForSession(agentId, { preferCache: true })
        .content.trim()
      frozen = {
        agentId,
        sha256: createHash('sha256').update(rendered).digest('hex'),
        text: rendered,
        frozenAt: new Date().toISOString(),
      }
    }

    frozenPersonaBySession.set(sid, frozen)
    if (!persistedFrozenSessions.has(sid)) {
      if (tryAppendPluginRecord(session, 'plugin:apsis-agent-profile/frozen-persona', frozen)) {
        persistedFrozenSessions.add(sid)
      }
    }

    if (!frozenBlockedSkillsBySession.has(sid)) {
      const blocked = store.getProfile(agentId)?.skillFilter?.blockedSkills ?? []
      frozenBlockedSkillsBySession.set(sid, [...blocked])
    }

    ensureSessionUserPersonaFrozen(session, {
      ...(options?.legacyIfMissingUserPersona ? { legacyIfMissing: true } : {}),
    })
    ensureSessionModeGuidanceFrozen(session)
    warnIfWorkspaceAgentsMdOverlaps(session, agentId)
    return frozen
  }

  const getTaskHandoffForSession = (sessionOrId: Session | string): TaskHandoffRecord | undefined => {
    const live = lookupLiveSession(sessionOrId)
    if (live) hydrateSessionRecords(live)
    const sid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id))
      .trim()
      .replace(/^s_/, '')
    return sessionHandoffs.get(sid)
  }

  const applyPrimaryModelToBlankAgent = (liveAgent: Agent | undefined, profile: AgentProfileRecord): void => {
    if (!liveAgent || !profile.primaryModel) return
    const maybeModel = (
      liveAgent as unknown as {
        model?: {
          select?: (selection: ModelSelection) => void
        }
      }
    ).model
    if (typeof maybeModel?.select === 'function') {
      try {
        maybeModel.select({
          provider: profile.primaryModel.provider,
          model: profile.primaryModel.model,
        })
      } catch {
        // Test doubles or unconfigured providers skip gracefully
      }
    }
  }

  const requireOpenBlankLiveSession = (sessionOrId: Session | string): {
    readonly sid: string
    readonly session: Session
    readonly liveAgent: Agent | undefined
  } => {
    const sid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id))
      .trim()
      .replace(/^s_/, '')
    if (!sid) {
      throw new AgentProfileError(
        'sessionId cannot be empty.',
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }
    const session = lookupLiveSession(sessionOrId)
    if (!session) {
      throw new AgentProfileError(
        `Session "${sid}" is not an active open session in memory; cannot mutate closed, cold, or nonexistent sessions.`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }
    const liveAgent = lookupLiveAgent(session)
    if (hasSessionStarted(session)) {
      throw new AgentSessionLockedError(sid)
    }
    return { sid, session, liveAgent }
  }

  const selectSessionMode = async (
    sessionOrId: Session | string,
    modeInput: string,
    rememberPreference = true,
  ) => {
    const targetPresetId = normalizeModeToPresetId(modeInput)
    const { sid, session, liveAgent } = requireOpenBlankLiveSession(sessionOrId)

    frozenModeGuidanceBySession.delete(sid)
    persistedFrozenModeGuidanceSessions.delete(sid)

    const isGroup = isSharedGroupSession(session)
    // Capture ownership BEFORE any await so concurrent bindSessionToAgent never misattributes this mode switch
    const initialBoundAgentId = isGroup ? null : resolveAgentIdForSession(session)

    const persistModeForSessionAgent = (modeKind: SessionModeKind): void => {
      if (!rememberPreference || isGroup || !initialBoundAgentId) return
      if (modeKind !== 'chat' && modeKind !== 'task') return
      try {
        if (resolveAgentIdForSession(session) !== initialBoundAgentId) return
        const currentProfile = store.getProfile(initialBoundAgentId)
        if (currentProfile && currentProfile.defaultMode !== modeKind) {
          store.updateProfile(initialBoundAgentId, { defaultMode: modeKind })
        }
      } catch {
        // Best-effort preference persistence; never fail mode switching
      }
    }

    const presetsSvc = getPresetsSvc()
    if (presetsSvc && liveAgent) {
      const committed = await presetsSvc.select(liveAgent, targetPresetId)
      const committedKind = classifyPresetModeKind(committed)
      persistModeForSessionAgent(committedKind)
      await refreshPresetsCache()
      emitChange()
      return {
        sessionId: sid,
        presetId: committed,
        modeKind: committedKind,
      }
    }

    let appendedOk = true
    if (typeof (session as { append?: unknown }).append === 'function') {
      try {
        session.append('agent-preset/selected', { agentPreset: targetPresetId })
      } catch {
        // Stub session without full event map or failed write: do not persist partner defaultMode
        appendedOk = false
      }
    }
    const targetKind = classifyPresetModeKind(targetPresetId)
    if (appendedOk) {
      persistModeForSessionAgent(targetKind)
    }
    emitChange()
    return {
      sessionId: sid,
      presetId: targetPresetId,
      modeKind: targetKind,
    }
  }

  const bindSessionToAgent: ApsisAgentProfileService['bindSessionToAgent'] = async (
    sessionOrId,
    rawAgentId,
    options,
  ) => {
    const profile = store.requireProfile(rawAgentId)
    const { sid, session, liveAgent } = requireOpenBlankLiveSession(sessionOrId)

    if (isSharedGroupSession(session)) {
      throw new AgentProfileError(
        `Session "${sid}" is a shared group chat session and cannot be bound to a single agent.`,
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }

    sessionBindings.set(sid, profile.agentId)
    frozenPersonaBySession.delete(sid)
    persistedFrozenSessions.delete(sid)
    frozenUserPersonaBySession.delete(sid)
    persistedFrozenUserSessions.delete(sid)
    frozenModeGuidanceBySession.delete(sid)
    persistedFrozenModeGuidanceSessions.delete(sid)
    frozenBlockedSkillsBySession.delete(sid)
    if (
      tryAppendPluginRecord(session, 'plugin:apsis-agent-profile/binding', {
        agentId: profile.agentId,
        boundAt: new Date().toISOString(),
      })
    ) {
      persistedBindingSessions.add(sid)
    }

    const memSvc = getMemorySvc()
    if (memSvc?.bindSessionToAgent) {
      try {
        memSvc.bindSessionToAgent(session, profile.agentId)
      } catch {
        // Ignore if memory is disabled
      }
    }

    const shouldApplyDefaults = options?.applyProfileDefaults !== false
    let finalPreset: string | null = resolvePresetForSession(session, liveAgent)

    if (shouldApplyDefaults) {
      applyPrimaryModelToBlankAgent(liveAgent, profile)
      if (!options?.preservePreset) {
        const wantedPreset = profile.defaultMode === 'chat' ? 'apsis-chat' : 'apsis-task'
        const presetsSvc = getPresetsSvc()
        if (presetsSvc && liveAgent) {
          try {
            finalPreset = await presetsSvc.select(liveAgent, wantedPreset)
          } catch {
            // Keep current preset if wantedPreset is not mounted in minimal test setups
          }
        } else {
          finalPreset = wantedPreset
          if (typeof (session as { append?: unknown }).append === 'function') {
            try {
              session.append('agent-preset/selected', { agentPreset: wantedPreset })
            } catch {
              // Stub session without full event map
            }
          }
        }
      }
    }

    emitChange()
    return {
      sessionId: sid,
      agentId: profile.agentId,
      presetId: finalPreset,
    }
  }

  const inferMemoryModeFromEvents = (events: readonly SessionEvent[]): LooseMemoryMode | undefined => {
    let explicitMode: LooseMemoryMode | undefined
    let hasDisabledWindow = false
    for (const ev of events) {
      const rec = pluginRecordOf(ev)
      if (!rec) continue
      if (
        rec.type === 'plugin:apsis-memory/session-mode' &&
        rec.data &&
        typeof (rec.data as { mode?: unknown }).mode === 'string'
      ) {
        const m = (rec.data as { mode: string }).mode
        if (m === 'write' || m === 'readonly' || m === 'incognito') {
          explicitMode = m
        }
      } else if (rec.type === 'plugin:apsis-memory/disabled-window') {
        hasDisabledWindow = true
      }
    }
    if (explicitMode === 'incognito') return 'incognito'
    if (explicitMode === 'readonly' || hasDisabledWindow) return 'readonly'
    return explicitMode
  }

  const extractMessagesFromSession = async (
    fromSessionId: string,
  ): Promise<{
    readonly agentId: string
    readonly cwd?: string
    readonly messages: readonly Message[]
    readonly eventInferredMemoryMode?: LooseMemoryMode
    readonly isGroup?: boolean
  }> => {
    const cleanSid = fromSessionId.trim().replace(/^s_/, '')
    const liveSession = lookupLiveSession(cleanSid)
    if (liveSession) {
      hydrateSessionRecords(liveSession)
      const events = readSessionEventsSafe(liveSession)
      const agentId = resolveAgentIdForSession(liveSession)
      let messages: readonly Message[] = []
      if (typeof liveSession.deriveMessages === 'function') {
        try {
          messages = liveSession.deriveMessages()
        } catch {
          messages = []
        }
      }
      return {
        agentId,
        ...(liveSession.header?.cwd ? { cwd: liveSession.header.cwd } : {}),
        messages,
        ...(inferMemoryModeFromEvents(events)
          ? { eventInferredMemoryMode: inferMemoryModeFromEvents(events) }
          : {}),
        isGroup: isSharedGroupSession(liveSession),
      }
    }

    const sessionQuerySvc = (
      ctx as unknown as {
        get(k: 'sessionQuery'):
          | {
              observeSession?(id: SessionId): Promise<{
                header: Session['header']
                events: readonly SessionEvent[]
                [Symbol.dispose]?: () => void
              }>
            }
          | undefined
      }
    ).get('sessionQuery')

    if (sessionQuerySvc?.observeSession) {
      try {
        const obs = await sessionQuerySvc.observeSession(cleanSid as SessionId)
        try {
          let boundId: string | undefined
          let isGroup = false
          for (const ev of obs.events) {
            const rec = pluginRecordOf(ev)
            if (
              rec?.type === 'plugin:apsis-agent-profile/binding' &&
              typeof (rec.data as { agentId?: unknown })?.agentId === 'string'
            ) {
              boundId = (rec.data as { agentId: string }).agentId
            } else if ((rec as { type?: string } | undefined)?.type === 'plugin:apsis-group-chat/session') {
              isGroup = true
            }
          }
          // `P3R2-P2-02`: Reconstruct the exact effective model-visible transcript via DSH `foldSurface`
          // so assistant replies, retractions, replacements, and compactions match live sessions 1-to-1.
          const projections = getSessionsSvc()?.messageProjections
          const collected: Message[] = []
          try {
            const folded = foldSurface(obs.events, projections)
            for (const seq of folded.nodes) {
              const ev = obs.events[seq]
              if (!ev) continue
              const msg = deriveEventMessage(ev, folded.projectedMessages)
              if (msg) collected.push(msg)
            }
          } catch {
            for (const ev of obs.events) {
              const msg = deriveEventMessage(ev)
              if (msg) collected.push(msg)
            }
          }
          const inferred = inferMemoryModeFromEvents(obs.events)
          return {
            agentId: boundId && store.getProfile(boundId) ? boundId : store.getActiveAgentId(),
            ...(obs.header?.cwd ? { cwd: obs.header.cwd } : {}),
            messages: collected,
            ...(inferred ? { eventInferredMemoryMode: inferred } : {}),
            isGroup,
          }
        } finally {
          obs[Symbol.dispose]?.()
        }
      } catch {
        // Fall through to not found
      }
    }

    throw new AgentProfileError(
      `Source session "${cleanSid}" not found.`,
      'APSIS_AGENT_NOT_FOUND',
      404,
    )
  }

  const resolveInheritedMemoryModeForHandoff = (
    fromSessionId: string,
    sourceData: {
      readonly eventInferredMemoryMode?: LooseMemoryMode
      readonly isGroup?: boolean
    },
  ): LooseMemoryMode | undefined => {
    const memSvc = getMemorySvc()
    if (memSvc) {
      if (typeof memSvc.resolveInheritedHandoffMemoryMode === 'function') {
        try {
          const inherited = memSvc.resolveInheritedHandoffMemoryMode(fromSessionId)
          if (inherited === 'incognito' || inherited === 'readonly') {
            return inherited
          }
        } catch {
          // Fall through
        }
      }
      if (typeof memSvc.getSessionMode === 'function') {
        try {
          const mode = memSvc.getSessionMode(fromSessionId)
          if (mode === 'incognito' || mode === 'readonly') {
            return mode
          }
        } catch {
          // Fall through
        }
      }
      if (typeof memSvc.isMemoryEnabled === 'function') {
        try {
          if (!memSvc.isMemoryEnabled()) {
            return 'readonly'
          }
        } catch {
          // Ignore
        }
      }
    }

    if (sourceData.eventInferredMemoryMode === 'incognito') return 'incognito'
    if (sourceData.eventInferredMemoryMode === 'readonly' || sourceData.isGroup) return 'readonly'
    return undefined
  }

  const handoffToTaskSession: ApsisAgentProfileService['handoffToTaskSession'] = async opts => {
    const cleanFromSid = opts.fromSessionId.trim().replace(/^s_/, '')
    if (!cleanFromSid) {
      throw new AgentProfileError(
        'fromSessionId cannot be empty.',
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }

    const sourceData = await extractMessagesFromSession(cleanFromSid)
    const profile =
      store.getProfile(sourceData.agentId) ?? store.requireProfile(store.getDefaultAgentId())

    const resolvedCwd = opts.cwd?.trim()
      ? validateDefaultWorkspacePath(opts.cwd, config.userHomeDir, {
          allowUncPaths: readAllowUncExternalPersona(),
        })
      : (profile.defaultWorkspace ?? sourceData.cwd ?? process.cwd())

    const sessionController = (
      ctx as unknown as {
        get(k: 'sessionController'): Context['sessionController'] | undefined
      }
    ).get('sessionController')
    const agentsSvc = getAgentsSvc()

    // `A-P2-04`: Validate session creation backend BEFORE creating directories on disk!
    const canUseController = Boolean(
      sessionController && typeof sessionController.create === 'function',
    )
    const canUseAgents = Boolean(agentsSvc && typeof agentsSvc.create === 'function')
    if (!canUseController && !canUseAgents) {
      throw new AgentProfileError(
        'Host AgentRegistry is unavailable to create a task session.',
        'APSIS_AGENT_CONFLICT',
        409,
      )
    }

    const inheritedMemoryMode = resolveInheritedMemoryModeForHandoff(cleanFromSid, sourceData)

    const summary = opts.summary?.trim()
      ? opts.summary.trim()
      : await summarizeSessionForTaskHandoff({
          ctx,
          agentId: profile.agentId,
          messages: sourceData.messages,
          ...(opts.note ? { note: opts.note } : {}),
          ...(opts.useAuxiliaryLlm === undefined ? {} : { useAuxiliaryLlm: opts.useAuxiliaryLlm }),
        })

    const presetsSvc = getPresetsSvc()
    let targetPresetId = 'apsis-task'
    if (presetsSvc) {
      try {
        await presetsSvc.resolve('apsis-task')
      } catch {
        targetPresetId = presetsSvc.defaultId ?? 'apsis-task'
      }
    }

    // Track the topmost newly created directory so any failure cleans up cleanly (`A-P2-04`)
    const createdRootDir = mkdirSync(resolvedCwd, { recursive: true })
    let taskSessionId: string
    try {
      taskSessionId = await createRequestContext.run(
        { explicitPreset: true, suppressAutoDefaultMode: true },
        async () => {
          if (canUseController) {
            const created = await sessionController!.create({
              cwd: resolvedCwd,
              agentPreset: targetPresetId,
            })
            return String(created.sessionId).replace(/^s_/, '')
          }
          const mintedId = brandString<SessionId>(`session-${randomUUID()}`)
          const cleanMintedId = String(mintedId).replace(/^s_/, '')
          const defaultModelSvc = (
            ctx as unknown as {
              get(k: 'agentDefaultModel'): Context['agentDefaultModel'] | undefined
            }
          ).get('agentDefaultModel')
          const fallbackSel = profile.primaryModel ??
            defaultModelSvc?.currentSelection() ?? { provider: 'mock', model: 'mock-model' }

          handoffTargetSessionIds.add(cleanMintedId)
          try {
            await agentsSvc!.create({
              sessionId: mintedId,
              meta: {
                cwd: resolvedCwd,
                agentPreset: targetPresetId,
              },
              agentOptions: {
                provider: fallbackSel.provider,
                model: fallbackSel.model,
              },
              setup: async agentCtx => {
                installModelSelection(agentCtx)
                if (presetsSvc) {
                  try {
                    await presetsSvc.mount(agentCtx, targetPresetId)
                  } catch {
                    // Allow preset-free unit test harnesses
                  }
                }
              },
            })
          } finally {
            handoffTargetSessionIds.delete(cleanMintedId)
          }
          return cleanMintedId
        },
      )

      await bindSessionToAgent(taskSessionId, profile.agentId, { preservePreset: true })

      const newSession = lookupLiveSession(taskSessionId)
      // `A-P2-05`: Propagate `incognito` / `readonly` / disabled-memory mode from source session
      if (inheritedMemoryMode === 'incognito' || inheritedMemoryMode === 'readonly') {
        const memSvc = getMemorySvc()
        if (memSvc?.setSessionMode) {
          try {
            memSvc.setSessionMode(newSession ?? taskSessionId, inheritedMemoryMode)
          } catch {
            tryAppendPluginRecord(
              newSession,
              'plugin:apsis-memory/session-mode' as never,
              { mode: inheritedMemoryMode, reason: 'user' } as never,
            )
          }
        } else {
          tryAppendPluginRecord(
            newSession,
            'plugin:apsis-memory/session-mode' as never,
            { mode: inheritedMemoryMode, reason: 'user' } as never,
          )
        }
      }

      const createdAt = new Date().toISOString()
      const handoffRecord: TaskHandoffRecord = {
        fromSessionId: cleanFromSid,
        agentId: profile.agentId,
        summary,
        ...(opts.note?.trim() ? { note: opts.note.trim() } : {}),
        createdAt,
      }
      sessionHandoffs.set(taskSessionId, handoffRecord)
      tryAppendPluginRecord(newSession, 'plugin:apsis-agent-profile/task-handoff', handoffRecord)

      emitChange()
      return {
        fromSessionId: cleanFromSid,
        taskSessionId,
        agentId: profile.agentId,
        presetId: targetPresetId,
        cwd: resolvedCwd,
        summary,
        ...(handoffRecord.note ? { note: handoffRecord.note } : {}),
        createdAt,
      }
    } catch (err) {
      if (createdRootDir) {
        // `P3R2-P1-07`: Remove only empty directories created by this call from leaf back to createdRootDir,
        // preserving any concurrent files written by other actors.
        const stopRoot = resolve(createdRootDir)
        const samePath = (a: string, b: string): boolean =>
          process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
        let current = resolve(resolvedCwd)
        while (true) {
          try {
            rmdirSync(current)
          } catch {
            break
          }
          if (samePath(current, stopRoot)) break
          const parent = dirname(current)
          if (samePath(parent, current)) break
          current = parent
        }
      }
      throw err
    }
  }

  const resolveActiveSurfaceNodes = (
    session: Session | undefined,
    events: readonly SessionEvent[],
  ): readonly SessionSeq[] => {
    const liveNodes = (
      session as unknown as { surface?: { nodes?: readonly SessionSeq[] } } | undefined
    )?.surface?.nodes
    if (Array.isArray(liveNodes)) return liveNodes
    try {
      return foldSurface(events, getSessionsSvc()?.messageProjections).nodes
    } catch {
      return []
    }
  }

  const extractTurnNumbersFromEventSlice = (
    allEvents: readonly SessionEvent[],
    sliceEvents: readonly SessionEvent[],
    startSeq: number,
    endSeq: number,
  ): number[] => {
    const sliceSeqSet = new Set<number>(sliceEvents.map(ev => Number(ev.seq)))
    const turns = new Set<number>()
    let currentTurn = 0
    let openTurn: number | null = null
    let sawExplicitTurnStart = false
    let pendingAssistantInInferredTurn = false

    for (const ev of allEvents) {
      const seq = Number(ev.seq)
      if (seq > endSeq && !sliceSeqSet.has(seq)) continue

      if (ev.type === 'turn/start') {
        sawExplicitTurnStart = true
        const explicitTurn = Number((ev.data as { turn?: unknown } | undefined)?.turn ?? 0)
        currentTurn = explicitTurn >= 1 ? explicitTurn : currentTurn + 1
        openTurn = currentTurn
        if (seq >= startSeq && seq <= endSeq) {
          turns.add(currentTurn)
        }
        continue
      }
      if (ev.type === 'turn/end') {
        openTurn = null
        continue
      }
      if (!sawExplicitTurnStart) {
        if (ev.type === 'user/message' && isOrdinaryUserSurfaceEvent(ev)) {
          if (currentTurn === 0 || pendingAssistantInInferredTurn) {
            currentTurn += 1
            pendingAssistantInInferredTurn = false
          }
        } else if (ev.type === 'assistant/message') {
          if (currentTurn === 0) currentTurn = 1
          pendingAssistantInInferredTurn = true
        }
      }

      if (
        (ev.type === 'assistant/message' || (ev.type === 'user/message' && seq === startSeq)) &&
        (sliceSeqSet.has(seq) || (seq >= startSeq && seq <= endSeq))
      ) {
        const rawTurn = (ev.data as { turn?: unknown } | undefined)?.turn
        const explicitMsgTurn = Number(rawTurn ?? 0)
        // Sentinel `turn: 0` on a restored assistant/message marks a history-reactivated reply
        // (`activateTurnVersion`) and must NOT fall back to the already-superseded `currentTurn` (`D2-01`).
        if (ev.type === 'assistant/message' && rawTurn === 0) {
          continue
        }
        if (Number.isInteger(explicitMsgTurn) && explicitMsgTurn >= 1) {
          turns.add(explicitMsgTurn)
        } else if (sawExplicitTurnStart) {
          if (openTurn !== null && openTurn >= 1) turns.add(openTurn)
          else if (currentTurn >= 1) turns.add(currentTurn)
        } else if (currentTurn >= 1) {
          turns.add(currentTurn)
        }
      }
    }

    return [...turns].sort((a, b) => a - b)
  }

  const isRestoredSentinelAssistantSlice = (sliceEvents: readonly SessionEvent[]): boolean => {
    const assistants = sliceEvents.filter(ev => ev.type === 'assistant/message')
    return (
      assistants.length > 0 &&
      assistants.every(ev => Number((ev.data as { readonly turn?: unknown } | undefined)?.turn ?? 0) === 0)
    )
  }

  const findLatestActivatedTurnFromEvents = (
    allEvents: readonly SessionEvent[],
    maxEventSeq?: number,
  ): number | undefined => {
    for (let i = allEvents.length - 1; i >= 0; i -= 1) {
      const ev = allEvents[i]!
      if (maxEventSeq !== undefined && Number(ev.seq) >= maxEventSeq) continue
      const rec = pluginRecordOf(ev)
      if (!rec || rec.type !== 'plugin:apsis-agent-profile/turn-versions') continue
      const activated = (rec.data as { readonly activatedTurn?: unknown } | undefined)
        ?.activatedTurn
      if (typeof activated === 'number' && Number.isInteger(activated) && activated >= 1) {
        return activated
      }
    }
    return undefined
  }

  /**
   * Shared active trailing turn resolver for `activateTurnVersion`, `regenerateLastTurn`, and `editUserPrompt` (`D2-01`).
   * Recognizes restored sentinel `assistant/message` (`turn: 0, step: 0`) slices and recovers their true active turn
   * from the latest `plugin:apsis-agent-profile/turn-versions` `activatedTurn` record instead of falling back to an
   * already-superseded `currentTurn`.
   */
  const resolveActiveTrailingReplacedTurns = (
    allEvents: readonly SessionEvent[],
    sliceEvents: readonly SessionEvent[],
    startSeq: number,
    endSeq: number,
    options?: { readonly maxEventSeq?: number },
  ): { readonly turns: number[]; readonly fromRestoredSentinel: boolean } => {
    if (isRestoredSentinelAssistantSlice(sliceEvents)) {
      const activated = findLatestActivatedTurnFromEvents(allEvents, options?.maxEventSeq)
      return {
        turns: activated !== undefined ? [activated] : [],
        fromRestoredSentinel: true,
      }
    }
    return {
      turns: extractTurnNumbersFromEventSlice(allEvents, sliceEvents, startSeq, endSeq),
      fromRestoredSentinel: false,
    }
  }

  const computeNextTurnVersionNumber = (
    allEvents: readonly SessionEvent[],
    summary: TurnVersionsListResult,
  ): number => {
    let maxRecordedVersion = 0
    for (const ev of allEvents) {
      const rec = pluginRecordOf(ev)
      if (!rec || rec.type !== 'plugin:apsis-agent-profile/turn-versions') continue
      const ver = (rec.data as { readonly version?: unknown } | undefined)?.version
      if (typeof ver === 'number' && Number.isInteger(ver) && ver > maxRecordedVersion) {
        maxRecordedVersion = ver
      }
    }
    const summaryMax =
      summary.versions.length > 0 ? summary.versions[summary.versions.length - 1]!.version : 0
    return Math.max(maxRecordedVersion, summaryMax) + 1
  }

  const EMPTY_TURN_VERSIONS_LIST: TurnVersionsListResult = {
    versions: [],
    supersededTurns: [],
    lastTurnHasTools: false,
  }

  const listTurnVersions: ApsisAgentProfileService['listTurnVersions'] = async sessionOrId => {
    const cleanSid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id))
      .trim()
      .replace(/^s_/, '')
    if (!cleanSid) {
      throw new AgentProfileError(
        'sessionId cannot be empty.',
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }

    const liveSession = lookupLiveSession(sessionOrId)
    if (liveSession) {
      const events = readSessionEventsSafe(liveSession)
      return computeTurnVersionsSummaryFromEvents(events)
    }

    const sessionQuerySvc = (
      ctx as unknown as {
        get(k: 'sessionQuery'):
          | {
              observeSession?(id: SessionId): Promise<{
                header: Session['header']
                events: readonly SessionEvent[]
                [Symbol.dispose]?: () => void
              }>
            }
          | undefined
      }
    ).get('sessionQuery')

    if (sessionQuerySvc?.observeSession) {
      try {
        const obs = await sessionQuerySvc.observeSession(cleanSid as SessionId)
        try {
          return computeTurnVersionsSummaryFromEvents(obs.events)
        } finally {
          obs[Symbol.dispose]?.()
        }
      } catch {
        return EMPTY_TURN_VERSIONS_LIST
      }
    }

    return EMPTY_TURN_VERSIONS_LIST
  }

  const resolveOrResumeLiveAgent = async (
    sessionOrId: Session | string,
    cleanSid: string,
  ): Promise<Agent> => {
    const direct = lookupLiveAgent(sessionOrId)
    if (direct) return direct

    const sessionController = (
      ctx as unknown as {
        get(k: 'sessionController'):
          | {
              resolveAgent?(
                sessionId: SessionId,
              ): Promise<
                | { readonly agent: Agent }
                | { readonly error: { readonly code?: string; readonly message?: string } }
              >
            }
          | undefined
      }
    ).get('sessionController')

    if (sessionController && typeof sessionController.resolveAgent === 'function') {
      const resolved = await sessionController.resolveAgent(cleanSid as SessionId)
      if (resolved && 'agent' in resolved && resolved.agent) {
        return resolved.agent
      }
      const errCode = resolved && 'error' in resolved ? resolved.error?.code : undefined
      const errMsg =
        (resolved && 'error' in resolved ? resolved.error?.message : undefined) ??
        `Live agent for session "${cleanSid}" not found.`
      if (errCode === 'session/writer-held') {
        throw new AgentProfileError(errMsg, 'APSIS_AGENT_SESSION_BUSY', 409)
      }
      if (errCode === 'session/subagent-ownership') {
        throw new AgentProfileError(errMsg, 'APSIS_AGENT_BAD_REQUEST', 400)
      }
      if (errCode === 'session/not-found') {
        throw new AgentProfileError(errMsg, 'APSIS_AGENT_NOT_FOUND', 404)
      }
      throw new AgentProfileError(errMsg, 'APSIS_AGENT_CONFLICT', 409)
    }

    // Fallback for host deployments without `sessionController`: resume cold session directly via `agents.resume`.
    const agentsSvc = getAgentsSvc()
    if (agentsSvc && typeof agentsSvc.resume === 'function') {
      const sessionQuerySvc = (
        ctx as unknown as {
          get(k: 'sessionQuery'):
            | {
                observeSession?(id: SessionId): Promise<{
                  header: Session['header']
                  events: readonly SessionEvent[]
                  [Symbol.dispose]?: () => void
                }>
              }
            | undefined
        }
      ).get('sessionQuery')

      let observedPreset: string | undefined
      let observedAgentId: string | undefined
      if (sessionQuerySvc?.observeSession) {
        let obs:
          | {
              header: Session['header']
              events: readonly SessionEvent[]
              [Symbol.dispose]?: () => void
            }
          | undefined
        try {
          obs = await sessionQuerySvc.observeSession(cleanSid as SessionId)
        } catch {
          throw new AgentProfileError(
            `Live agent for session "${cleanSid}" not found.`,
            'APSIS_AGENT_NOT_FOUND',
            404,
          )
        }
        try {
          if (obs.header?.origin === 'subagent') {
            throw new AgentProfileError(
              `Session "${cleanSid}" does not support single-chat turn regeneration.`,
              'APSIS_AGENT_BAD_REQUEST',
              400,
            )
          }
          const hdrPreset = (obs.header as { agentPreset?: string } | undefined)?.agentPreset?.trim()
          observedPreset = hdrPreset || undefined
          for (const ev of obs.events) {
            if (
              ev.type === 'agent-preset/selected' &&
              typeof (ev.data as { agentPreset?: unknown } | undefined)?.agentPreset === 'string'
            ) {
              observedPreset = (ev.data as { agentPreset: string }).agentPreset
            }
            const rec = pluginRecordOf(ev)
            if (
              rec?.type === 'plugin:apsis-agent-profile/binding' &&
              typeof (rec.data as { agentId?: unknown } | undefined)?.agentId === 'string'
            ) {
              observedAgentId = (rec.data as { agentId: string }).agentId
            }
          }
        } finally {
          obs[Symbol.dispose]?.()
        }
      }

      const presetsSvc = getPresetsSvc()
      const targetPreset = observedPreset ?? presetsSvc?.defaultId
      const boundProfile = observedAgentId
        ? store.getProfile(observedAgentId)
        : store.getProfile(store.getActiveAgentId())
      const defaultModelSvc = (
        ctx as unknown as {
          get(k: 'agentDefaultModel'): Context['agentDefaultModel'] | undefined
        }
      ).get('agentDefaultModel')
      const fallbackSel = boundProfile?.primaryModel ??
        defaultModelSvc?.currentSelection() ?? { provider: 'mock', model: 'mock-model' }

      try {
        const resumed = await agentsSvc.resume({
          resumeSessionId: cleanSid as SessionId,
          agentOptions: {
            provider: fallbackSel.provider,
            model: fallbackSel.model,
          },
          setup: async agentCtx => {
            installModelSelection(agentCtx)
            if (presetsSvc && targetPreset) {
              try {
                await presetsSvc.mount(agentCtx, targetPreset)
              } catch {
                // Allow minimal test harnesses without full preset registry
              }
            }
          },
        })
        return resumed.agent
      } catch (err) {
        if (err instanceof AgentProfileError) throw err
        const msg = err instanceof Error ? err.message : String(err)
        if (/not found|ENOENT/i.test(msg)) {
          throw new AgentProfileError(
            `Live agent for session "${cleanSid}" not found.`,
            'APSIS_AGENT_NOT_FOUND',
            404,
          )
        }
        throw err
      }
    }

    throw new AgentProfileError(
      `Live agent for session "${cleanSid}" not found.`,
      'APSIS_AGENT_NOT_FOUND',
      404,
    )
  }

  const regenerateLastTurn: ApsisAgentProfileService['regenerateLastTurn'] = async sessionOrId => {
    const cleanSid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id))
      .trim()
      .replace(/^s_/, '')
    if (!cleanSid) {
      throw new AgentProfileError(
        'sessionId cannot be empty.',
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }

    // M4: Resolve already-live agent or transparently resume cold persisted sessions.
    const liveAgent = await resolveOrResumeLiveAgent(sessionOrId, cleanSid)

    if (!isForegroundAgent(liveAgent) || isSharedGroupSession(liveAgent.session)) {
      throw new AgentProfileError(
        `Session "${cleanSid}" does not support single-chat turn regeneration.`,
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }

    const isAgentBusy =
      liveAgent.status === 'running' ||
      (liveAgent as unknown as { running?: unknown }).running === true
    if (isAgentBusy) {
      throw new AgentProfileError(
        `Session "${cleanSid}" is currently running and cannot regenerate the last turn right now.`,
        'APSIS_AGENT_SESSION_BUSY',
        409,
      )
    }

    if (
      typeof liveAgent.runMaintenance !== 'function' ||
      typeof liveAgent.followup !== 'function'
    ) {
      throw new AgentProfileError(
        `Live agent for session "${cleanSid}" does not support maintenance regeneration.`,
        'APSIS_AGENT_CONFLICT',
        409,
      )
    }

    let maintenanceOut: {
      readonly startSeq: number
      readonly endSeq: number
      readonly summary: TurnVersionsListResult
    }

    try {
      maintenanceOut = await liveAgent.runMaintenance(async () => {
        const events = readSessionEventsSafe(liveAgent.session)
        const surfaceNodes = resolveActiveSurfaceNodes(liveAgent.session, events)
        const eventBySeq = new Map<number, SessionEvent>()
        for (const ev of events) {
          eventBySeq.set(Number(ev.seq), ev)
        }

        // M3: Strictly locate the trailing human-authored ordinary `user/message` (never `retry` or empty control messages).
        let lastUserIdx = -1
        for (let i = surfaceNodes.length - 1; i >= 0; i -= 1) {
          const seq = Number(surfaceNodes[i])
          if (isOrdinaryUserSurfaceEvent(eventBySeq.get(seq))) {
            lastUserIdx = i
            break
          }
        }

        if (lastUserIdx === -1) {
          throw new AgentProfileError(
            `Session "${cleanSid}" has no completed turn available to regenerate.`,
            'APSIS_AGENT_NO_REGENERABLE_TURN',
            400,
          )
        }

        const shadowedSeqs = surfaceNodes.slice(lastUserIdx)
        const tailUserSeq = shadowedSeqs[0]!
        const endSeq = shadowedSeqs[shadowedSeqs.length - 1]!
        const origUserEvent = eventBySeq.get(Number(tailUserSeq)) as SessionEvent<'user/message'>
        const trailingEvents = shadowedSeqs
          .slice(1)
          .map(seq => eventBySeq.get(Number(seq)))
          .filter((ev): ev is SessionEvent => ev !== undefined)

        const safeCallIds = collectSafeReadOnlyToolCallIds(events)
        const hasAssistantReply = trailingEvents.some(ev => ev.type === 'assistant/message')
        // P1-04: Inspect the full owning turn (including steps before any mid-turn steering message)
        const owningTurnStartSeq = findOwningTurnStartSeq(events, Number(tailUserSeq))
        const hasToolsInTrailingTurn =
          trailingEvents.some(ev => isExternalSideEffectToolEvent(ev, safeCallIds)) ||
          events.some(
            ev =>
              Number(ev.seq) >= owningTurnStartSeq &&
              isExternalSideEffectToolEvent(ev, safeCallIds),
          )

        let replacementEvent: SessionEvent
        let effectiveStartSeq: number
        let effectiveEndSeq: number
        let replacedTurnNumbersForFallback: number[] = []
        let replacedFromRestoredSentinel = false

        if (!hasAssistantReply) {
          // M2: Recover a dangling replacement `user/message` at the surface tail (e.g. after crash or memory rollback failure).
          if (!isReplacementSurfaceEvent(origUserEvent) || hasToolsInTrailingTurn) {
            throw new AgentProfileError(
              `Session "${cleanSid}" has no completed assistant reply to regenerate.`,
              'APSIS_AGENT_NO_REGENERABLE_TURN',
              400,
            )
          }

          replacementEvent = origUserEvent
          effectiveStartSeq = Number(origUserEvent.surfaceOp.startSeq)
          effectiveEndSeq = Number(origUserEvent.surfaceOp.endSeq)

          const priorCitedSeqs = new Set<number>(
            Array.isArray(origUserEvent.sourceEventSeqs)
              ? origUserEvent.sourceEventSeqs.map(s => Number(s))
              : [],
          )
          const priorShadowedEvents = events.filter(ev => {
            const s = Number(ev.seq)
            return (
              s < Number(origUserEvent.seq) &&
              ((s >= effectiveStartSeq && s <= effectiveEndSeq) || priorCitedSeqs.has(s))
            )
          })
          const resolvedPrior = resolveActiveTrailingReplacedTurns(
            events,
            priorShadowedEvents,
            effectiveStartSeq,
            effectiveEndSeq,
            { maxEventSeq: Number(origUserEvent.seq) },
          )
          replacedTurnNumbersForFallback = resolvedPrior.turns
          replacedFromRestoredSentinel = resolvedPrior.fromRestoredSentinel

          const existingSummary = computeTurnVersionsSummaryFromEvents(events)
          if (!existingSummary.versions.some(v => v.startSeq === effectiveStartSeq)) {
            const assistantText = extractAssistantTextFromEvents(priorShadowedEvents)
            const priorUserEv = priorShadowedEvents.find(isOrdinaryUserSurfaceEvent)
            const previousPromptText = priorUserEv
              ? extractUserPromptText(priorUserEv.data.content)
              : extractUserPromptText(origUserEvent.data.content)
            const regenChain = resolveUserReplacementChain(eventBySeq, Number(tailUserSeq))
            const nextVersion = computeNextTurnVersionNumber(events, existingSummary)
            const primaryTurn =
              replacedTurnNumbersForFallback.length > 0
                ? replacedTurnNumbersForFallback[replacedTurnNumbersForFallback.length - 1]
                : undefined
            const recoveredRecord: TurnVersionRecord = {
              version: nextVersion,
              replacedAt: new Date().toISOString(),
              startSeq: effectiveStartSeq,
              endSeq: effectiveEndSeq,
              assistantText,
              ...(primaryTurn !== undefined ? { turn: primaryTurn } : {}),
              ...(replacedTurnNumbersForFallback.length > 0
                ? { supersededTurns: replacedTurnNumbersForFallback }
                : {}),
              ...(previousPromptText.length > 0 ? { previousPromptText } : {}),
              rootUserSeq: regenChain.rootSeq,
              ...(regenChain.rootMessageId !== undefined
                ? { rootUserMessageId: regenChain.rootMessageId }
                : {}),
            }
            appendPluginRecord(
              liveAgent.session,
              'plugin:apsis-agent-profile/turn-versions',
              recoveredRecord,
            )
          }
        } else {
          // H7: Reject regeneration when the trailing turn executed tool calls or produced tool results.
          if (hasToolsInTrailingTurn) {
            throw new AgentProfileError(
              `Session "${cleanSid}" cannot regenerate the last turn because it includes tool executions.`,
              'APSIS_REGENERATE_TOOL_TURN_FORBIDDEN',
              409,
            )
          }

          effectiveStartSeq = Number(tailUserSeq)
          effectiveEndSeq = Number(endSeq)

          const priorSummary = computeTurnVersionsSummaryFromEvents(events)
          const nextVersion = computeNextTurnVersionNumber(events, priorSummary)
          const assistantText = extractAssistantTextFromEvents(trailingEvents)
          const resolvedCurrent = resolveActiveTrailingReplacedTurns(
            events,
            trailingEvents,
            effectiveStartSeq,
            effectiveEndSeq,
          )
          replacedTurnNumbersForFallback = resolvedCurrent.turns
          replacedFromRestoredSentinel = resolvedCurrent.fromRestoredSentinel
          const primaryTurn =
            replacedTurnNumbersForFallback.length > 0
              ? replacedTurnNumbersForFallback[replacedTurnNumbersForFallback.length - 1]
              : undefined

          const replacementMessage = createUserMessage({
            content: structuredClone(origUserEvent.data.content),
            source: { kind: 'user' },
          })

          // M2: Write `ReplacementSurfaceEvent` BEFORE `turn-versions` so a failed replacement leaves zero stale history!
          replacementEvent = liveAgent.session.append('user/message', replacementMessage, {
            surfaceOp: { op: 'replace', startSeq: tailUserSeq, endSeq },
            sourceEventSeqs: [...shadowedSeqs],
          })

          const regenChain = resolveUserReplacementChain(eventBySeq, Number(tailUserSeq))
          const previousPromptText = extractUserPromptText(origUserEvent.data.content)
          const versionRecord: TurnVersionRecord = {
            version: nextVersion,
            replacedAt: new Date().toISOString(),
            startSeq: effectiveStartSeq,
            endSeq: effectiveEndSeq,
            assistantText,
            ...(primaryTurn !== undefined ? { turn: primaryTurn } : {}),
            ...(replacedTurnNumbersForFallback.length > 0
              ? { supersededTurns: replacedTurnNumbersForFallback }
              : {}),
            ...(previousPromptText.length > 0 ? { previousPromptText } : {}),
            rootUserSeq: regenChain.rootSeq,
            ...(regenChain.rootMessageId !== undefined
              ? { rootUserMessageId: regenChain.rootMessageId }
              : {}),
          }
          appendPluginRecord(
            liveAgent.session,
            'plugin:apsis-agent-profile/turn-versions',
            versionRecord,
          )
        }

        // H4 + D2-01: Strictly await memory rollback BEFORE exiting maintenance & waking the model!
        // When replacing a reactivated `turn: 0` sentinel reply, invoke `reconcileSessionTurnReplacement`
        // directly with the recovered `activatedTurn` so memory rollback never misses the reactivated turn.
        const memSvc = getMemorySvc()
        if (memSvc) {
          if (
            replacedFromRestoredSentinel &&
            replacedTurnNumbersForFallback.length > 0 &&
            typeof memSvc.reconcileSessionTurnReplacement === 'function'
          ) {
            await memSvc.reconcileSessionTurnReplacement({
              sessionId: cleanSid,
              agentId: resolveAgentIdForSession(liveAgent.session),
              replacedTurnNumbers: replacedTurnNumbersForFallback,
              rewindDreamSeqTo: Math.max(0, effectiveStartSeq - 1),
            })
          } else if (typeof memSvc.reconcileReplacementEvent === 'function') {
            await memSvc.reconcileReplacementEvent(liveAgent.session, replacementEvent)
          } else if (
            typeof memSvc.reconcileSessionTurnReplacement === 'function' &&
            replacedTurnNumbersForFallback.length > 0
          ) {
            await memSvc.reconcileSessionTurnReplacement({
              sessionId: cleanSid,
              agentId: resolveAgentIdForSession(liveAgent.session),
              replacedTurnNumbers: replacedTurnNumbersForFallback,
              rewindDreamSeqTo: Math.max(0, effectiveStartSeq - 1),
            })
          }
        }

        const finalSummary = computeTurnVersionsSummaryFromEvents(
          readSessionEventsSafe(liveAgent.session),
        )
        return {
          startSeq: effectiveStartSeq,
          endSeq: effectiveEndSeq,
          summary: finalSummary,
        }
      })
    } catch (err) {
      if (err instanceof AgentProfileError) throw err
      const msg = err instanceof Error ? err.message : String(err)
      if (/already has active work/i.test(msg)) {
        throw new AgentProfileError(
          `Session "${cleanSid}" is currently busy and cannot regenerate right now.`,
          'APSIS_AGENT_SESSION_BUSY',
          409,
        )
      }
      throw err
    }

    const sentinel = createUserMessage({
      content: [],
      source: {
        kind: REGENERATE_SENTINEL_SOURCE_KIND,
        sessionId: cleanSid,
        token: randomUUID(),
      },
    })
    liveAgent.followup(sentinel)
    emitChange()

    const totalVersions = maintenanceOut.summary.versions.length + 1
    return {
      sessionId: cleanSid,
      startSeq: maintenanceOut.startSeq,
      endSeq: maintenanceOut.endSeq,
      versionIndex: totalVersions,
      totalVersions,
      supersededRange: {
        startSeq: maintenanceOut.startSeq,
        endSeq: maintenanceOut.endSeq,
      },
      supersededTurns: maintenanceOut.summary.supersededTurns,
      lastTurnHasTools: maintenanceOut.summary.lastTurnHasTools,
      previousVersions: maintenanceOut.summary.versions,
    }
  }

  const findOwningTurnStartSeq = (
    events: readonly SessionEvent[],
    userSeq: number,
  ): number => {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]!
      const seq = Number(ev.seq)
      if (seq > userSeq) continue
      if (ev.type === 'turn/start') {
        return seq
      }
      if (ev.type === 'turn/end' && seq < userSeq) {
        return userSeq
      }
    }
    return userSeq
  }

  const findAdjacentTurnRecallStartIdx = (
    surfaceNodes: readonly SessionSeq[],
    eventBySeq: ReadonlyMap<number, SessionEvent>,
    userIdx: number,
    owningTurnStartSeq: number,
  ): number => {
    let startIdx = userIdx
    for (let i = userIdx - 1; i >= 0; i -= 1) {
      const seq = Number(surfaceNodes[i])
      if (seq < owningTurnStartSeq) break
      const ev = eventBySeq.get(seq)
      if (
        ev?.type === 'user/message' &&
        (ev.data as { source?: { kind?: unknown } } | undefined)?.source?.kind ===
          'apsis:memory-recall'
      ) {
        startIdx = i
      } else {
        break
      }
    }
    return startIdx
  }

  const resolveEffectiveSessionCwd = (
    session: Session,
    events: readonly SessionEvent[],
  ): string | undefined => {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]!
      const evType: string = ev.type
      if (evType === 'working-directory/change') {
        const data = (ev as { readonly data?: { readonly cwd?: unknown; readonly path?: unknown } })
          .data
        const nextCwd =
          typeof data?.cwd === 'string' && data.cwd.trim()
            ? data.cwd.trim()
            : typeof data?.path === 'string' && data.path.trim()
              ? data.path.trim()
              : undefined
        if (nextCwd) return nextCwd
      }
    }
    return session.header?.cwd
  }

  const resolveUserReplacementChain = (
    eventBySeq: ReadonlyMap<number, SessionEvent>,
    startSeq: number,
  ): {
    readonly rootSeq: number
    readonly rootMessageId?: string
    readonly chainSeqs: ReadonlySet<number>
  } => {
    const chainSeqs = new Set<number>([startSeq])
    let curSeq = startSeq
    let curEv = eventBySeq.get(curSeq)
    for (let depth = 0; depth < 128 && curEv && isReplacementSurfaceEvent(curEv); depth += 1) {
      const parentSeq = Number(curEv.surfaceOp.startSeq)
      if (!Number.isFinite(parentSeq) || chainSeqs.has(parentSeq)) break
      const parentEv = eventBySeq.get(parentSeq)
      if (!parentEv || parentEv.type !== 'user/message') break
      chainSeqs.add(parentSeq)
      curSeq = parentSeq
      curEv = parentEv
    }
    const rawId =
      curEv?.type === 'user/message'
        ? (curEv.data as { readonly id?: unknown } | undefined)?.id
        : undefined
    return {
      rootSeq: curSeq,
      ...(typeof rawId === 'string' && rawId.trim() ? { rootMessageId: rawId } : {}),
      chainSeqs,
    }
  }

  const editUserPrompt: ApsisAgentProfileService['editUserPrompt'] = async (sessionOrId, input) => {
    const cleanSid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id))
      .trim()
      .replace(/^s_/, '')
    if (!cleanSid) {
      throw new AgentProfileError(
        'sessionId cannot be empty.',
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }
    if (!input || typeof input.text !== 'string') {
      throw new AgentProfileError(
        'text must be a string.',
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }

    const liveAgent = await resolveOrResumeLiveAgent(sessionOrId, cleanSid)
    if (!isForegroundAgent(liveAgent) || isSharedGroupSession(liveAgent.session)) {
      throw new AgentProfileError(
        `Session "${cleanSid}" does not support single-chat prompt editing.`,
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }

    const initialEvents = readSessionEventsSafe(liveAgent.session)
    const initialSurfaceNodes = resolveActiveSurfaceNodes(liveAgent.session, initialEvents)
    const initialEventBySeq = new Map<number, SessionEvent>()
    for (const ev of initialEvents) {
      initialEventBySeq.set(Number(ev.seq), ev)
    }

    let initialLastUserIdx = -1
    for (let i = initialSurfaceNodes.length - 1; i >= 0; i -= 1) {
      const seq = Number(initialSurfaceNodes[i])
      if (isOrdinaryUserSurfaceEvent(initialEventBySeq.get(seq))) {
        initialLastUserIdx = i
        break
      }
    }

    if (initialLastUserIdx === -1) {
      throw new AgentProfileError(
        `Session "${cleanSid}" has no editable user message.`,
        'APSIS_AGENT_NO_EDITABLE_TURN',
        400,
      )
    }

    const initialTailUserSeq = Number(initialSurfaceNodes[initialLastUserIdx]!)
    const initialTailChain = resolveUserReplacementChain(initialEventBySeq, initialTailUserSeq)

    const requestedTargetSeq =
      typeof input.targetSeq === 'number' && Number.isFinite(input.targetSeq)
        ? Math.trunc(input.targetSeq)
        : undefined
    const requestedTargetMessageId =
      typeof input.targetMessageId === 'string' && input.targetMessageId.trim().length > 0
        ? input.targetMessageId.trim()
        : undefined
    const requestedExpectedCurrentSeq =
      typeof input.expectedCurrentSeq === 'number' && Number.isFinite(input.expectedCurrentSeq)
        ? Math.trunc(input.expectedCurrentSeq)
        : undefined

    let resolvedTargetSeq: number | undefined
    let resolvedTargetEvent: SessionEvent<'user/message'> | undefined
    let resolvedTargetChain: ReturnType<typeof resolveUserReplacementChain> | undefined
    let isTailTarget = false

    if (requestedTargetSeq === undefined || initialTailChain.chainSeqs.has(requestedTargetSeq)) {
      resolvedTargetSeq = initialTailUserSeq
      resolvedTargetEvent = initialEventBySeq.get(initialTailUserSeq) as SessionEvent<'user/message'>
      resolvedTargetChain = initialTailChain
      isTailTarget = true
    } else {
      for (let i = initialSurfaceNodes.length - 1; i >= 0; i -= 1) {
        const seq = Number(initialSurfaceNodes[i])
        const ev = initialEventBySeq.get(seq)
        if (!isOrdinaryUserSurfaceEvent(ev)) continue
        const chain = resolveUserReplacementChain(initialEventBySeq, seq)
        if (seq === requestedTargetSeq || chain.chainSeqs.has(requestedTargetSeq)) {
          resolvedTargetSeq = seq
          resolvedTargetEvent = ev
          resolvedTargetChain = chain
          isTailTarget = i === initialLastUserIdx
          break
        }
      }
      if (!resolvedTargetEvent) {
        const directEv = initialEventBySeq.get(requestedTargetSeq)
        if (isOrdinaryUserSurfaceEvent(directEv)) {
          resolvedTargetSeq = requestedTargetSeq
          resolvedTargetEvent = directEv
          resolvedTargetChain = resolveUserReplacementChain(initialEventBySeq, requestedTargetSeq)
        }
      }
    }

    if (!resolvedTargetEvent || resolvedTargetSeq === undefined || !resolvedTargetChain) {
      throw new AgentProfileError(
        `User message at seq ${String(requestedTargetSeq)} was not found in session "${cleanSid}".`,
        'APSIS_AGENT_USER_MESSAGE_NOT_FOUND',
        404,
      )
    }
    if (
      requestedTargetMessageId !== undefined &&
      resolvedTargetChain.rootMessageId !== undefined &&
      resolvedTargetChain.rootMessageId !== requestedTargetMessageId
    ) {
      throw new AgentProfileError(
        `Target message identity mismatch for seq ${String(resolvedTargetSeq)}.`,
        'APSIS_AGENT_CONFLICT',
        409,
      )
    }

    const nextContent = replaceUserContentText(resolvedTargetEvent.data.content, input.text)
    if (!hasNonEmptyUserContent(nextContent)) {
      throw new AgentProfileError(
        'Edited prompt cannot be empty.',
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }
    const nextPromptText = extractUserPromptText(nextContent)

    const isAgentBusy =
      liveAgent.status === 'running' ||
      (liveAgent as unknown as { running?: unknown }).running === true

    const initialSafeCallIds = collectSafeReadOnlyToolCallIds(initialEvents)
    const initialOwningTurnStartSeq = findOwningTurnStartSeq(initialEvents, initialTailUserSeq)
    const initialTrailingSeqs = initialSurfaceNodes.slice(initialLastUserIdx + 1)
    const initialHasExternalTools =
      initialTrailingSeqs.some(s =>
        isExternalSideEffectToolEvent(initialEventBySeq.get(Number(s)), initialSafeCallIds),
      ) ||
      initialEvents.some(
        ev =>
          Number(ev.seq) >= initialOwningTurnStartSeq &&
          isExternalSideEffectToolEvent(ev, initialSafeCallIds),
      )

    const tryPathAReplace =
      !input.forceFork &&
      isTailTarget &&
      !isAgentBusy &&
      !initialHasExternalTools &&
      typeof liveAgent.runMaintenance === 'function' &&
      typeof liveAgent.followup === 'function'

    if (tryPathAReplace) {
      type PathAOutcome =
        | { readonly fallbackToFork: true }
        | {
            readonly fallbackToFork: false
            readonly startSeq: number
            readonly endSeq: number
            readonly editedPrompt: EditedPromptEntry
            readonly summary: TurnVersionsListResult
          }

      let pathAOut: PathAOutcome
      try {
        pathAOut = await liveAgent.runMaintenance(async (signal?: AbortSignal): Promise<PathAOutcome> => {
          const assertNotAborted = (): void => {
            if (signal?.aborted) {
              throw new AgentProfileError(
                `Prompt edit on session "${cleanSid}" was cancelled.`,
                'APSIS_AGENT_CONFLICT',
                409,
              )
            }
          }
          assertNotAborted()

          const liveInbox = (
            liveAgent as unknown as {
              inbox?: {
                readonly nextTurn?: readonly unknown[]
                readonly nextStep?: readonly { readonly source?: { readonly kind?: string } }[]
              }
            }
          ).inbox
          if (
            liveInbox &&
            ((Array.isArray(liveInbox.nextTurn) && liveInbox.nextTurn.length > 0) ||
              (Array.isArray(liveInbox.nextStep) &&
                liveInbox.nextStep.some(m => m?.source?.kind === 'user')))
          ) {
            throw new AgentProfileError(
              `Session "${cleanSid}" already has queued input waiting to run.`,
              'APSIS_AGENT_SESSION_BUSY',
              409,
            )
          }

          const events = readSessionEventsSafe(liveAgent.session)
          const surfaceNodes = resolveActiveSurfaceNodes(liveAgent.session, events)
          const eventBySeq = new Map<number, SessionEvent>()
          for (const ev of events) {
            eventBySeq.set(Number(ev.seq), ev)
          }

          let lastUserIdx = -1
          for (let i = surfaceNodes.length - 1; i >= 0; i -= 1) {
            const seq = Number(surfaceNodes[i])
            if (isOrdinaryUserSurfaceEvent(eventBySeq.get(seq))) {
              lastUserIdx = i
              break
            }
          }
          if (lastUserIdx === -1) return { fallbackToFork: true }

          const tailUserSeq = surfaceNodes[lastUserIdx]!
          const tailChain = resolveUserReplacementChain(eventBySeq, Number(tailUserSeq))
          if (
            requestedTargetSeq !== undefined &&
            !tailChain.chainSeqs.has(requestedTargetSeq)
          ) {
            return { fallbackToFork: true }
          }
          if (
            requestedTargetMessageId !== undefined &&
            tailChain.rootMessageId !== undefined &&
            tailChain.rootMessageId !== requestedTargetMessageId
          ) {
            throw new AgentProfileError(
              `Target message identity mismatch for seq ${String(tailUserSeq)}.`,
              'APSIS_AGENT_CONFLICT',
              409,
            )
          }

          const origUserEvent = eventBySeq.get(Number(tailUserSeq)) as SessionEvent<'user/message'>
          const trailingEvents = surfaceNodes
            .slice(lastUserIdx + 1)
            .map(seq => eventBySeq.get(Number(seq)))
            .filter((ev): ev is SessionEvent => ev !== undefined)

          const safeCallIds = collectSafeReadOnlyToolCallIds(events)
          const owningTurnStartSeq = findOwningTurnStartSeq(events, Number(tailUserSeq))
          const hasExternalTools =
            trailingEvents.some(ev => isExternalSideEffectToolEvent(ev, safeCallIds)) ||
            events.some(
              ev =>
                Number(ev.seq) >= owningTurnStartSeq &&
                isExternalSideEffectToolEvent(ev, safeCallIds),
            )
          if (hasExternalTools) return { fallbackToFork: true }

          const hasTailResponseOrEnd =
            trailingEvents.some(ev => ev.type === 'assistant/message') ||
            events.some(
              ev => Number(ev.seq) > Number(tailUserSeq) && ev.type === 'turn/end',
            )
          const isDanglingReplacement =
            !hasTailResponseOrEnd && isReplacementSurfaceEvent(origUserEvent)

          // P2-02: Prevent stale concurrent/delayed edits from overwriting a newer committed edit.
          if (
            requestedExpectedCurrentSeq !== undefined &&
            Number(tailUserSeq) !== requestedExpectedCurrentSeq &&
            !(
              isDanglingReplacement &&
              Number(origUserEvent.surfaceOp.startSeq) === requestedExpectedCurrentSeq &&
              extractUserPromptText(origUserEvent.data.content) === nextPromptText
            )
          ) {
            throw new AgentProfileError(
              `Prompt at seq ${String(tailChain.rootSeq)} was already updated by a newer edit.`,
              'APSIS_AGENT_CONFLICT',
              409,
            )
          }

          const memSvc = getMemorySvc()
          const reconcileMem = async (
            evToReconcile: SessionEvent,
            fallbackTurns: readonly number[],
            rewindStartSeq: number,
            fromRestoredSentinel = false,
          ): Promise<void> => {
            if (!memSvc) return
            if (
              fromRestoredSentinel &&
              fallbackTurns.length > 0 &&
              typeof memSvc.reconcileSessionTurnReplacement === 'function'
            ) {
              await memSvc.reconcileSessionTurnReplacement({
                sessionId: cleanSid,
                agentId: resolveAgentIdForSession(liveAgent.session),
                replacedTurnNumbers: fallbackTurns,
                rewindDreamSeqTo: Math.max(0, rewindStartSeq - 1),
              })
              return
            }
            if (typeof memSvc.reconcileReplacementEvent === 'function') {
              await memSvc.reconcileReplacementEvent(liveAgent.session, evToReconcile)
            } else if (
              typeof memSvc.reconcileSessionTurnReplacement === 'function' &&
              fallbackTurns.length > 0
            ) {
              await memSvc.reconcileSessionTurnReplacement({
                sessionId: cleanSid,
                agentId: resolveAgentIdForSession(liveAgent.session),
                replacedTurnNumbers: fallbackTurns,
                rewindDreamSeqTo: Math.max(0, rewindStartSeq - 1),
              })
            }
          }

          const collectSupersededTurns = (
            allEvs: readonly SessionEvent[],
            sliceEvs: readonly SessionEvent[],
            sSeq: number,
            eSeq: number,
            maxEventSeq?: number,
          ): { readonly turns: number[]; readonly fromRestoredSentinel: boolean } => {
            const resolved = resolveActiveTrailingReplacedTurns(allEvs, sliceEvs, sSeq, eSeq, {
              ...(maxEventSeq === undefined ? {} : { maxEventSeq }),
            })
            if (resolved.fromRestoredSentinel) {
              return resolved
            }
            const turnSet = new Set<number>(resolved.turns)
            // P1-05: Capture both the open turn owning `sSeq` (where `turn/start` precedes `user/message`)
            // and any subsequent retry turns started at or after `sSeq`!
            let curTurn = 0
            let openTurnAtStart: number | null = null
            for (const ev of allEvs) {
              const evSeq = Number(ev.seq)
              if (ev.type === 'turn/start') {
                const explicit = Number((ev.data as { turn?: unknown } | undefined)?.turn ?? 0)
                curTurn = explicit >= 1 ? explicit : curTurn + 1
                if (evSeq <= sSeq) {
                  openTurnAtStart = curTurn
                } else if (curTurn >= 1) {
                  turnSet.add(curTurn)
                }
              } else if (ev.type === 'turn/end' && evSeq < sSeq) {
                openTurnAtStart = null
              }
            }
            if (openTurnAtStart !== null && openTurnAtStart >= 1) {
              turnSet.add(openTurnAtStart)
            }
            return { turns: [...turnSet].sort((a, b) => a - b), fromRestoredSentinel: false }
          }

          let replacementEvent: SessionEvent
          let effectiveStartSeq: number
          let effectiveEndSeq: number
          let editedText: string
          let editedAt: string
          let replacedTurnNumbers: number[]
          let replacedFromRestoredSentinel = false

          if (
            isDanglingReplacement &&
            extractUserPromptText(origUserEvent.data.content) === nextPromptText
          ) {
            // P1-02: Idempotent recovery of a prior uncommitted/failed-reconcile edit with identical text!
            replacementEvent = origUserEvent
            effectiveStartSeq = Number(origUserEvent.surfaceOp.startSeq)
            effectiveEndSeq = Number(origUserEvent.surfaceOp.endSeq)
            editedText = nextPromptText
            editedAt = new Date().toISOString()

            const priorCitedSeqs = new Set<number>(
              Array.isArray(origUserEvent.sourceEventSeqs)
                ? origUserEvent.sourceEventSeqs.map(s => Number(s))
                : [],
            )
            const priorShadowedEvents = events.filter(ev => {
              const s = Number(ev.seq)
              return (
                s < Number(origUserEvent.seq) &&
                ((s >= effectiveStartSeq && s <= effectiveEndSeq) || priorCitedSeqs.has(s))
              )
            })
            const collectedPrior = collectSupersededTurns(
              events,
              priorShadowedEvents,
              effectiveStartSeq,
              effectiveEndSeq,
              Number(origUserEvent.seq),
            )
            replacedTurnNumbers = collectedPrior.turns
            replacedFromRestoredSentinel = collectedPrior.fromRestoredSentinel

            const existingSummary = computeTurnVersionsSummaryFromEvents(events)
            if (!existingSummary.versions.some(v => v.startSeq === effectiveStartSeq)) {
              const assistantText = extractAssistantTextFromEvents(priorShadowedEvents)
              const priorUserEv = priorShadowedEvents.find(isOrdinaryUserSurfaceEvent)
              const previousPromptText = priorUserEv
                ? extractUserPromptText(priorUserEv.data.content)
                : undefined
              const nextVersion = computeNextTurnVersionNumber(events, existingSummary)
              const primaryTurn =
                replacedTurnNumbers.length > 0
                  ? replacedTurnNumbers[replacedTurnNumbers.length - 1]
                  : undefined
              appendPluginRecord(liveAgent.session, 'plugin:apsis-agent-profile/turn-versions', {
                version: nextVersion,
                replacedAt: editedAt,
                startSeq: effectiveStartSeq,
                endSeq: effectiveEndSeq,
                assistantText,
                ...(primaryTurn !== undefined ? { turn: primaryTurn } : {}),
                ...(replacedTurnNumbers.length > 0
                  ? { supersededTurns: replacedTurnNumbers }
                  : {}),
                editedPrompt: true,
                promptText: editedText,
                ...(previousPromptText && previousPromptText.length > 0
                  ? { previousPromptText }
                  : {}),
                rootUserSeq: tailChain.rootSeq,
                ...(tailChain.rootMessageId !== undefined
                  ? { rootUserMessageId: tailChain.rootMessageId }
                  : {}),
              })
            }
          } else {
            // If an earlier dangling replacement had different text, settle its memory reconciliation first (`P1-02`).
            if (isDanglingReplacement) {
              const priorStart = Number(origUserEvent.surfaceOp.startSeq)
              const priorEnd = Number(origUserEvent.surfaceOp.endSeq)
              const priorCited = new Set<number>(
                Array.isArray(origUserEvent.sourceEventSeqs)
                  ? origUserEvent.sourceEventSeqs.map(s => Number(s))
                  : [],
              )
              const priorEvs = events.filter(ev => {
                const s = Number(ev.seq)
                return s < Number(origUserEvent.seq) && ((s >= priorStart && s <= priorEnd) || priorCited.has(s))
              })
              const priorCollected = collectSupersededTurns(
                events,
                priorEvs,
                priorStart,
                priorEnd,
                Number(origUserEvent.seq),
              )
              await reconcileMem(
                origUserEvent,
                priorCollected.turns,
                priorStart,
                priorCollected.fromRestoredSentinel,
              )
              assertNotAborted()
            }

            // P2-03: Retire immediately preceding turn-local `apsis:memory-recall` block so stale recall
            // from the original question is never carried into the edited prompt's generation.
            const recallStartIdx = findAdjacentTurnRecallStartIdx(
              surfaceNodes,
              eventBySeq,
              lastUserIdx,
              owningTurnStartSeq,
            )
            const shadowedSeqs = surfaceNodes.slice(recallStartIdx)
            const replaceStartSeq = shadowedSeqs[0]!
            const endSeq = shadowedSeqs[shadowedSeqs.length - 1]!

            effectiveStartSeq = Number(replaceStartSeq)
            effectiveEndSeq = Number(endSeq)
            const replacementContent = replaceUserContentText(origUserEvent.data.content, input.text)
            editedText = extractUserPromptText(replacementContent)
            editedAt = new Date().toISOString()

            const priorSummary = computeTurnVersionsSummaryFromEvents(events)
            const nextVersion = computeNextTurnVersionNumber(events, priorSummary)
            const assistantText = extractAssistantTextFromEvents(trailingEvents)
            const collectedCurrent = collectSupersededTurns(
              events,
              trailingEvents,
              Number(tailUserSeq),
              effectiveEndSeq,
            )
            replacedTurnNumbers = collectedCurrent.turns
            replacedFromRestoredSentinel = collectedCurrent.fromRestoredSentinel
            const primaryTurn =
              replacedTurnNumbers.length > 0
                ? replacedTurnNumbers[replacedTurnNumbers.length - 1]
                : undefined

            const replacementMessage = createUserMessage({
              content: replacementContent,
              source: { kind: 'user' },
            })

            replacementEvent = liveAgent.session.append('user/message', replacementMessage, {
              surfaceOp: { op: 'replace', startSeq: replaceStartSeq, endSeq },
              sourceEventSeqs: [...shadowedSeqs],
            })

            const previousPromptText = extractUserPromptText(origUserEvent.data.content)
            const versionRecord: TurnVersionRecord = {
              version: nextVersion,
              replacedAt: editedAt,
              startSeq: effectiveStartSeq,
              endSeq: effectiveEndSeq,
              assistantText,
              ...(primaryTurn !== undefined ? { turn: primaryTurn } : {}),
              ...(replacedTurnNumbers.length > 0 ? { supersededTurns: replacedTurnNumbers } : {}),
              editedPrompt: true,
              promptText: editedText,
              ...(previousPromptText.length > 0 ? { previousPromptText } : {}),
              rootUserSeq: tailChain.rootSeq,
              ...(tailChain.rootMessageId !== undefined
                ? { rootUserMessageId: tailChain.rootMessageId }
                : {}),
            }
            appendPluginRecord(
              liveAgent.session,
              'plugin:apsis-agent-profile/turn-versions',
              versionRecord,
            )
          }

          await reconcileMem(
            replacementEvent,
            replacedTurnNumbers,
            effectiveStartSeq,
            replacedFromRestoredSentinel,
          )
          assertNotAborted()

          // P1-06: Re-check inbox and enqueue guarded sentinel wake INSIDE maintenance so cancellation
          // during maintenance or concurrent input cleanly prevents a stray post-cancel wake!
          if (
            liveInbox &&
            ((Array.isArray(liveInbox.nextTurn) && liveInbox.nextTurn.length > 0) ||
              (Array.isArray(liveInbox.nextStep) &&
                liveInbox.nextStep.some(m => m?.source?.kind === 'user')))
          ) {
            throw new AgentProfileError(
              `Session "${cleanSid}" received new input while preparing the edit.`,
              'APSIS_AGENT_SESSION_BUSY',
              409,
            )
          }

          const sentinel = createUserMessage({
            content: [],
            source: {
              kind: REGENERATE_SENTINEL_SOURCE_KIND,
              sessionId: cleanSid,
              token: randomUUID(),
            },
          })
          liveAgent.followup(sentinel)

          const finalSummary = computeTurnVersionsSummaryFromEvents(
            readSessionEventsSafe(liveAgent.session),
          )
          return {
            fallbackToFork: false,
            startSeq: effectiveStartSeq,
            endSeq: effectiveEndSeq,
            editedPrompt: {
              rootSeq: tailChain.rootSeq,
              ...(tailChain.rootMessageId !== undefined
                ? { rootMessageId: tailChain.rootMessageId }
                : {}),
              currentSeq: Number(replacementEvent.seq),
              text: editedText,
              editedAt,
            },
            summary: finalSummary,
          }
        })
      } catch (err) {
        if (err instanceof AgentProfileError) throw err
        const msg = err instanceof Error ? err.message : String(err)
        if (/already has active work/i.test(msg)) {
          throw new AgentProfileError(
            `Session "${cleanSid}" is currently busy and cannot replace the last turn right now.`,
            'APSIS_AGENT_SESSION_BUSY',
            409,
          )
        }
        throw err
      }

      if (!pathAOut.fallbackToFork) {
        emitChange()

        return {
          mode: 'replace',
          sessionId: cleanSid,
          targetSessionId: cleanSid,
          startSeq: pathAOut.startSeq,
          endSeq: pathAOut.endSeq,
          editedPrompt: pathAOut.editedPrompt,
          supersededTurns: pathAOut.summary.supersededTurns,
          lastTurnHasTools: pathAOut.summary.lastTurnHasTools,
          previousVersions: pathAOut.summary.versions,
        }
      }
    }

    // Path B: Auto-fork before the targeted user message into a new session (original stays intact).
    const targetRootSeq = resolvedTargetChain.rootSeq
    let forkBoundary: number | null = null
    for (let i = initialEvents.length - 1; i >= 0; i -= 1) {
      const ev = initialEvents[i]!
      const evSeq = Number(ev.seq)
      if (evSeq >= targetRootSeq) continue
      if (ev.type === 'turn/end') {
        forkBoundary = evSeq
        break
      }
    }

    const sessionController = (
      ctx as unknown as {
        get(k: 'sessionController'): Context['sessionController'] | undefined
      }
    ).get('sessionController')
    const agentsSvc = getAgentsSvc()
    const presetsSvc = getPresetsSvc()
    const sourceAgentId = resolveAgentIdForSession(liveAgent.session)
    const sourcePresetId = resolvePresetForSession(liveAgent.session, liveAgent) ?? undefined
    const sourceCwd = resolveEffectiveSessionCwd(liveAgent.session, initialEvents)
    const sourceModel =
      typeof (liveAgent as unknown as { model?: { current?: () => unknown } }).model?.current ===
      'function'
        ? (
            liveAgent as unknown as {
              model: {
                current(): {
                  provider: string
                  model: string
                  reasoningEffort?: string
                } | undefined
              }
            }
          ).model.current()
        : undefined
    const inheritedMemoryMode = resolveInheritedMemoryModeForHandoff(cleanSid, {
      eventInferredMemoryMode: inferMemoryModeFromEvents(initialEvents),
      isGroup: false,
    })

    let childSessionId: SessionId
    if (forkBoundary !== null) {
      if (!sessionController || typeof sessionController.fork !== 'function') {
        throw new AgentProfileError(
          'Host sessionController.fork is unavailable to branch this conversation.',
          'APSIS_AGENT_CONFLICT',
          409,
        )
      }
      const forked = await sessionController.fork({
        sessionId: liveAgent.id,
        atSeq: forkBoundary,
      })
      childSessionId = forked.sessionId
    } else {
      const canUseControllerCreate = Boolean(
        sessionController && typeof sessionController.create === 'function',
      )
      const canUseAgentsCreate = Boolean(agentsSvc && typeof agentsSvc.create === 'function')
      if (!canUseControllerCreate && !canUseAgentsCreate) {
        throw new AgentProfileError(
          'Host session creation is unavailable to branch from the first turn.',
          'APSIS_AGENT_CONFLICT',
          409,
        )
      }

      childSessionId = await createRequestContext.run(
        { explicitPreset: true, suppressAutoDefaultMode: true },
        async () => {
          if (canUseControllerCreate) {
            const created = await sessionController!.create({
              ...(sourceCwd ? { cwd: sourceCwd } : {}),
              ...(sourcePresetId ? { agentPreset: sourcePresetId } : {}),
            })
            return created.sessionId
          }
          const mintedId = brandString<SessionId>(`session-${randomUUID()}`)
          const defaultModelSvc = (
            ctx as unknown as {
              get(k: 'agentDefaultModel'): Context['agentDefaultModel'] | undefined
            }
          ).get('agentDefaultModel')
          const profile = store.getProfile(sourceAgentId)
          const fallbackSel = sourceModel ??
            profile?.primaryModel ??
            defaultModelSvc?.currentSelection() ?? { provider: 'mock', model: 'mock-model' }
          await agentsSvc!.create({
            sessionId: mintedId,
            meta: {
              ...(sourceCwd ? { cwd: sourceCwd } : {}),
              ...(sourcePresetId ? { agentPreset: sourcePresetId } : {}),
            },
            agentOptions: {
              provider: fallbackSel.provider,
              model: fallbackSel.model,
            },
            setup: async agentCtx => {
              installModelSelection(agentCtx)
              if (presetsSvc && sourcePresetId) {
                try {
                  await presetsSvc.mount(agentCtx, sourcePresetId)
                } catch {
                  // Allow minimal unit test harnesses
                }
              }
            },
          })
          return mintedId
        },
      )
    }

    const cleanChildId = String(childSessionId).replace(/^s_/, '')
    const childAgent = await resolveOrResumeLiveAgent(childSessionId, cleanChildId)

    // P2-01: Ensure partner identity matches source partner before sending any prompt!
    try {
      await bindSessionToAgent(cleanChildId, sourceAgentId, { preservePreset: true })
    } catch (bindErr) {
      const effectiveChildAgentId = resolveAgentIdForSession(childAgent.session)
      if (effectiveChildAgentId !== sourceAgentId) {
        throw new AgentProfileError(
          `Failed to inherit partner "${sourceAgentId}" on branched session "${cleanChildId}": ${
            bindErr instanceof Error ? bindErr.message : String(bindErr)
          }`,
          'APSIS_AGENT_CONFLICT',
          409,
        )
      }
    }

    // P1-01 (PRIVACY CRITICAL) + Option ② Fork-Memory Alignment:
    // - Seeded fork (`forkBoundary !== null`): ALWAYS lock monotonically via `lockForkSessionMode`
    //   (`incognito` for incognito sources, `readonly` / `fork_readonly` otherwise) with `isBtwSession: false`
    //   and explicit `parentSessionId`, avoiding `SessionModeLockedError` and preventing incognito downgrade!
    // - Fresh Turn-1 branch (`forkBoundary === null`): preserve restrictive modes (`incognito`/`readonly`)
    //   via `setSessionMode` while letting `write` sources stay independently writable.
    const memSvc = getMemorySvc()
    if (memSvc) {
      if (forkBoundary !== null) {
        const targetForkMode: 'readonly' | 'incognito' =
          inheritedMemoryMode === 'incognito' ? 'incognito' : 'readonly'
        if (typeof memSvc.lockForkSessionMode === 'function') {
          memSvc.lockForkSessionMode(childAgent.session, targetForkMode, {
            parentSessionId: cleanSid,
            agentId: sourceAgentId,
            isSeededFork: true,
            isBtwSession: false,
          })
        } else if (
          inheritedMemoryMode === 'incognito' &&
          memSvc.getSessionMode?.(childAgent.session) !== 'incognito'
        ) {
          throw new AgentProfileError(
            `Cannot preserve "incognito" memory mode on branched session "${cleanChildId}".`,
            'APSIS_AGENT_CONFLICT',
            409,
          )
        }
        const verifiedMode = memSvc.getSessionMode?.(childAgent.session)
        if (verifiedMode !== undefined && verifiedMode !== targetForkMode) {
          throw new AgentProfileError(
            `Failed to verify "${targetForkMode}" memory mode on branched session "${cleanChildId}".`,
            'APSIS_AGENT_CONFLICT',
            409,
          )
        }
      } else if (inheritedMemoryMode === 'incognito' || inheritedMemoryMode === 'readonly') {
        const currentChildMode = memSvc.getSessionMode?.(childAgent.session)
        if (currentChildMode !== inheritedMemoryMode) {
          if (typeof memSvc.setSessionMode !== 'function') {
            throw new AgentProfileError(
              `Cannot preserve "${inheritedMemoryMode}" memory mode on branched session "${cleanChildId}".`,
              'APSIS_AGENT_CONFLICT',
              409,
            )
          }
          memSvc.setSessionMode(childAgent.session, inheritedMemoryMode)
          const verifiedMode = memSvc.getSessionMode?.(childAgent.session)
          if (verifiedMode !== undefined && verifiedMode !== inheritedMemoryMode) {
            throw new AgentProfileError(
              `Failed to verify "${inheritedMemoryMode}" memory mode on branched session "${cleanChildId}".`,
              'APSIS_AGENT_CONFLICT',
              409,
            )
          }
        }
      }
    }

    if (
      sourceModel &&
      typeof (childAgent as unknown as { model?: { select?: (m: unknown) => void } }).model
        ?.select === 'function'
    ) {
      try {
        ;(
          childAgent as unknown as { model: { select(m: unknown): void } }
        ).model.select(sourceModel)
      } catch {
        // Ignore optional model selection fallback when target model is no longer registered
      }
    }

    if (typeof childAgent.followup !== 'function') {
      throw new AgentProfileError(
        `Branched session "${cleanChildId}" cannot accept the edited prompt.`,
        'APSIS_AGENT_CONFLICT',
        409,
      )
    }

    childAgent.followup(
      createUserMessage({
        content: nextContent,
        source: { kind: 'user' },
      }),
    )
    emitChange()

    return {
      mode: 'fork',
      sessionId: cleanSid,
      targetSessionId: cleanChildId,
      forkedFromSeq: forkBoundary,
      editedPrompt: {
        rootSeq: targetRootSeq,
        ...(resolvedTargetChain.rootMessageId !== undefined
          ? { rootMessageId: resolvedTargetChain.rootMessageId }
          : {}),
        currentSeq: resolvedTargetSeq,
        text: nextPromptText,
        editedAt: new Date().toISOString(),
      },
    }
  }

  const activateTurnVersion: ApsisAgentProfileService['activateTurnVersion'] = async (
    sessionOrId,
    input,
  ): Promise<ActivateTurnVersionResult> => {
    const cleanSid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id))
      .trim()
      .replace(/^s_/, '')
    if (!cleanSid) {
      throw new AgentProfileError(
        'Session ID is required to activate a historical turn version.',
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }
    const targetVersion =
      typeof input?.targetVersion === 'number' &&
      Number.isInteger(input.targetVersion) &&
      input.targetVersion >= 1
        ? input.targetVersion
        : null
    if (targetVersion === null) {
      throw new AgentProfileError(
        'targetVersion must be a positive integer.',
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }

    const liveAgent = await resolveOrResumeLiveAgent(sessionOrId, cleanSid)
    if (!isForegroundAgent(liveAgent) || isSharedGroupSession(liveAgent.session)) {
      throw new AgentProfileError(
        `Session "${cleanSid}" does not support single-chat version switching.`,
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }
    const isAgentBusy =
      liveAgent.status === 'running' ||
      (liveAgent as unknown as { running?: unknown }).running === true
    if (isAgentBusy) {
      throw new AgentProfileError(
        `Session "${cleanSid}" is currently running; wait for completion before switching versions.`,
        'APSIS_AGENT_SESSION_BUSY',
        409,
      )
    }

    return liveAgent.runMaintenance(async (signal?: AbortSignal) => {
      const assertNotAborted = (): void => {
        if (signal?.aborted) {
          throw new AgentProfileError(
            `Session "${cleanSid}" maintenance was cancelled while activating version ${String(targetVersion)}.`,
            'APSIS_AGENT_CONFLICT',
            409,
          )
        }
      }
      assertNotAborted()

      const liveInbox = (
        liveAgent as unknown as {
          inbox?: {
            readonly nextTurn?: readonly unknown[]
            readonly nextStep?: readonly { readonly source?: { readonly kind?: string } }[]
          }
        }
      ).inbox
      if (
        liveInbox &&
        ((Array.isArray(liveInbox.nextTurn) && liveInbox.nextTurn.length > 0) ||
          (Array.isArray(liveInbox.nextStep) &&
            liveInbox.nextStep.some(m => m?.source?.kind === 'user')))
      ) {
        throw new AgentProfileError(
          `Session "${cleanSid}" already has queued input waiting to run.`,
          'APSIS_AGENT_SESSION_BUSY',
          409,
        )
      }

      const events = readSessionEventsSafe(liveAgent.session)
      const surfaceNodes = resolveActiveSurfaceNodes(liveAgent.session, events)
      const eventBySeq = new Map<number, SessionEvent>()
      for (const ev of events) {
        eventBySeq.set(Number(ev.seq), ev)
      }

      let lastUserIdx = -1
      for (let i = surfaceNodes.length - 1; i >= 0; i -= 1) {
        const seq = Number(surfaceNodes[i])
        if (isOrdinaryUserSurfaceEvent(eventBySeq.get(seq))) {
          lastUserIdx = i
          break
        }
      }
      if (lastUserIdx === -1) {
        throw new AgentProfileError(
          `Session "${cleanSid}" has no trailing turn available for version switching.`,
          'APSIS_AGENT_NO_REGENERABLE_TURN',
          400,
        )
      }

      const tailUserSeq = surfaceNodes[lastUserIdx]!
      const tailChain = resolveUserReplacementChain(eventBySeq, Number(tailUserSeq))
      const origUserEvent = eventBySeq.get(Number(tailUserSeq)) as SessionEvent<'user/message'>
      const trailingSurfaceSeqs = surfaceNodes.slice(lastUserIdx + 1)
      const trailingEvents = trailingSurfaceSeqs
        .map(seq => eventBySeq.get(Number(seq)))
        .filter((ev): ev is SessionEvent => ev !== undefined)

      if (
        trailingSurfaceSeqs.length === 0 ||
        !trailingEvents.some(ev => ev.type === 'assistant/message')
      ) {
        throw new AgentProfileError(
          `Session "${cleanSid}" has no completed assistant reply on the trailing turn.`,
          'APSIS_AGENT_NO_REGENERABLE_TURN',
          400,
        )
      }

      const safeCallIds = collectSafeReadOnlyToolCallIds(events)
      const owningTurnStartSeq = findOwningTurnStartSeq(events, Number(tailUserSeq))
      const hasExternalTools =
        trailingEvents.some(ev => isExternalSideEffectToolEvent(ev, safeCallIds)) ||
        events.some(
          ev =>
            Number(ev.seq) >= owningTurnStartSeq &&
            isExternalSideEffectToolEvent(ev, safeCallIds),
        )
      if (hasExternalTools) {
        throw new AgentProfileError(
          `Session "${cleanSid}" cannot switch versions because the trailing turn includes tool executions.`,
          'APSIS_REGENERATE_TOOL_TURN_FORBIDDEN',
          409,
        )
      }

      const priorSummary = computeTurnVersionsSummaryFromEvents(events)
      const targetRec = priorSummary.versions.find(v => v.version === targetVersion)
      if (!targetRec) {
        throw new AgentProfileError(
          `Archived version ${String(targetVersion)} is not available for the trailing turn.`,
          'APSIS_AGENT_NOT_FOUND',
          404,
        )
      }

      // Extract the target historical version's exact user content (preserving attachments) and assistant content.
      const targetSliceEvents = events.filter(ev => {
        const s = Number(ev.seq)
        return s >= targetRec.startSeq && s <= targetRec.endSeq
      })
      const targetUserEvent = targetSliceEvents.find(isOrdinaryUserSurfaceEvent)
      const restoredUserContent: readonly ContentBlock[] = targetUserEvent
        ? [...structuredClone(targetUserEvent.data.content)]
        : targetRec.previousPromptText && targetRec.previousPromptText.trim().length > 0
          ? [{ type: 'text', text: targetRec.previousPromptText }]
          : [...structuredClone(origUserEvent.data.content)]

      const restoredAssistantBlocks: ContentBlock[] = []
      let inferredTargetTurn: number | undefined = targetRec.turn
      let restoredProvider: string | undefined
      let restoredModel: string | undefined
      for (const ev of targetSliceEvents) {
        if (ev.type !== 'assistant/message') continue
        const payload = ev.data as {
          readonly turn?: unknown
          readonly message?: {
            readonly content?: readonly ContentBlock[]
            readonly source?: { readonly provider?: unknown; readonly model?: unknown }
          }
        }
        if (
          inferredTargetTurn === undefined &&
          typeof payload?.turn === 'number' &&
          Number.isInteger(payload.turn) &&
          payload.turn >= 1
        ) {
          inferredTargetTurn = payload.turn
        }
        if (
          typeof payload?.message?.source?.provider === 'string' &&
          payload.message.source.provider.trim().length > 0
        ) {
          restoredProvider = payload.message.source.provider.trim()
        }
        if (
          typeof payload?.message?.source?.model === 'string' &&
          payload.message.source.model.trim().length > 0
        ) {
          restoredModel = payload.message.source.model.trim()
        }
        const content = payload?.message?.content
        if (!Array.isArray(content)) continue
        for (const block of content) {
          if (!block || typeof block !== 'object') continue
          const bType = (block as { readonly type?: unknown }).type
          // Strip tool-call blocks from read-only lookup steps so restored assistant prose never creates orphan tool calls.
          if (
            bType === 'tool-call' ||
            bType === 'tool_call' ||
            bType === 'tool-use' ||
            bType === 'tool_use'
          ) {
            continue
          }
          restoredAssistantBlocks.push(structuredClone(block))
        }
      }
      const hasNonEmptyRestoredText = restoredAssistantBlocks.some(
        b =>
          b.type === 'text' &&
          typeof (b as { text?: unknown }).text === 'string' &&
          (b as { text: string }).text.trim().length > 0,
      )
      const finalRestoredAssistantContent: ContentBlock[] = hasNonEmptyRestoredText
        ? restoredAssistantBlocks
        : [{ type: 'text', text: targetRec.assistantText }]

      const defaultModelSvc = (
        ctx as unknown as {
          get(k: 'agentDefaultModel'): Context['agentDefaultModel'] | undefined
        }
      ).get('agentDefaultModel')
      const fallbackModelSel = defaultModelSvc?.currentSelection()
      const restoredAssistantSource = {
        provider: restoredProvider ?? fallbackModelSel?.provider ?? 'apsis',
        model: restoredModel ?? fallbackModelSel?.model ?? 'restored',
      }

      const targetTurn = inferredTargetTurn ?? 1

      // Retire any immediately preceding turn-local `apsis:memory-recall` along with current trailing user node.
      const recallStartIdx = findAdjacentTurnRecallStartIdx(
        surfaceNodes,
        eventBySeq,
        lastUserIdx,
        owningTurnStartSeq,
      )
      const userShadowedSeqs = surfaceNodes.slice(recallStartIdx, lastUserIdx + 1)
      const userReplaceStartSeq = userShadowedSeqs[0]!
      const asstReplaceEndSeq = trailingSurfaceSeqs[trailingSurfaceSeqs.length - 1]!
      const allShadowedSeqs = [...userShadowedSeqs, ...trailingSurfaceSeqs]

      const currentAssistantText = extractAssistantTextFromEvents(trailingEvents)
      const currentPromptText = extractUserPromptText(origUserEvent.data.content)
      const restoredPromptText = extractUserPromptText(restoredUserContent)
      const rootOriginalEvent = eventBySeq.get(tailChain.rootSeq) as
        | SessionEvent<'user/message'>
        | undefined
      const rootOriginalPromptText = rootOriginalEvent
        ? extractUserPromptText(rootOriginalEvent.data.content)
        : currentPromptText

      const resolvedCurrent = resolveActiveTrailingReplacedTurns(
        events,
        trailingEvents,
        Number(tailUserSeq),
        Number(asstReplaceEndSeq),
      )
      const currentReplacedTurns = resolvedCurrent.turns
      const currentPrimaryTurn =
        currentReplacedTurns.length > 0
          ? currentReplacedTurns[currentReplacedTurns.length - 1]
          : undefined

      const nextVersion = computeNextTurnVersionNumber(events, priorSummary)
      const replacedAt = new Date().toISOString()

      // 1. Replace current trailing turn (adjacent recall + user prompt + assistant reply) on the model surface
      //    with the restored historical user prompt (`surfaceOp: replace` keeps `ui-chat` free of duplicate bubbles).
      liveAgent.session.append(
        'user/message',
        createUserMessage({
          content: restoredUserContent,
          source: { kind: 'user' },
        }),
        {
          surfaceOp: { op: 'replace', startSeq: userReplaceStartSeq, endSeq: asstReplaceEndSeq },
          sourceEventSeqs: allShadowedSeqs,
        },
      )

      // 2. Append the restored historical assistant reply to the model surface using sentinel `turn: 0, step: 0`
      //    outside an open turn: DSH `surface.ts` accepts `surfaceOp: 'append'` cleanly (assistant/message cannot carry
      //    `sourceEventSeqs`), while `ui-chat` ignores `0:0` without creating duplicate rows or mutating `targetTurn`.
      liveAgent.session.append(
        'assistant/message',
        {
          turn: 0,
          step: 0,
          message: createAssistantMessage({
            content: finalRestoredAssistantContent,
            source: restoredAssistantSource,
          }),
          stream: [],
        },
        {
          surfaceOp: 'append',
        },
      )

      // 3. Archive the swapped-out live reply & record `activatedTurn` so UI unhides `targetTurn` and hides the swapped turn.
      const promptDiffersFromRoot = restoredPromptText !== rootOriginalPromptText
      const archiveRecord: TurnVersionRecord = {
        version: nextVersion,
        replacedAt,
        startSeq: Number(userReplaceStartSeq),
        endSeq: Number(asstReplaceEndSeq),
        assistantText: currentAssistantText,
        ...(currentPrimaryTurn !== undefined ? { turn: currentPrimaryTurn } : {}),
        ...(currentReplacedTurns.length > 0 ? { supersededTurns: currentReplacedTurns } : {}),
        activatedTurn: targetTurn,
        activatedVersion: targetVersion,
        ...(promptDiffersFromRoot ? { editedPrompt: true, promptText: restoredPromptText } : {}),
        ...(currentPromptText.length > 0 ? { previousPromptText: currentPromptText } : {}),
        rootUserSeq: tailChain.rootSeq,
        ...(tailChain.rootMessageId !== undefined
          ? { rootUserMessageId: tailChain.rootMessageId }
          : {}),
      }
      appendPluginRecord(
        liveAgent.session,
        'plugin:apsis-agent-profile/turn-versions',
        archiveRecord,
      )

      // 4. Synchronously roll back memories & rewind Dreaming watermark for the swapped-out turn before returning.
      const memSvc = getMemorySvc()
      if (memSvc && typeof memSvc.reconcileSessionTurnReplacement === 'function') {
        await memSvc.reconcileSessionTurnReplacement({
          sessionId: cleanSid,
          agentId: resolveAgentIdForSession(liveAgent.session),
          replacedTurnNumbers: currentReplacedTurns,
          rewindDreamSeqTo: Math.max(0, Number(userReplaceStartSeq) - 1),
        })
      }
      assertNotAborted()

      const finalSummary = computeTurnVersionsSummaryFromEvents(
        readSessionEventsSafe(liveAgent.session),
      )
      emitChange()
      return {
        sessionId: cleanSid,
        activatedVersion: targetVersion,
        activatedTurn: targetTurn,
        startSeq: Number(userReplaceStartSeq),
        endSeq: Number(asstReplaceEndSeq),
        supersededTurns: finalSummary.supersededTurns,
        lastTurnHasTools: finalSummary.lastTurnHasTools,
        previousVersions: finalSummary.versions,
        ...(finalSummary.editedPrompts ? { editedPrompts: finalSummary.editedPrompts } : {}),
      }
    })
  }

  const buildSessionView = (agent: Agent): SessionAgentModeView => {
    const sid = String(agent.session.id).replace(/^s_/, '')
    hydrateSessionRecords(agent.session)
    const agentId = resolveAgentIdForSession(agent.session)
    const presetId = resolvePresetForSession(agent.session, agent)
    const modeKind = classifyPresetModeKind(presetId)
    const locked = hasSessionStarted(agent.session)
    const handoff = sessionHandoffs.get(sid)

    let planModeActive = false
    let planModePending = false
    const presetsSvc = getPresetsSvc()
    const planSvc =
      presetsSvc?.serviceFor(agent, 'planMode') ??
      (ctx as unknown as { get(k: 'planMode'): Context['planMode'] | undefined }).get('planMode')
    if (planSvc && typeof planSvc.get === 'function') {
      try {
        const st = planSvc.get(agent)
        planModeActive = st.active
        planModePending = st.pending !== undefined && st.pending !== st.active
      } catch {
        // Ignore when planMode projection is not active for chat preset
      }
    }

    return {
      sessionId: sid,
      agentId,
      presetId,
      modeKind,
      locked,
      planModeActive,
      planModePending,
      ...(handoff
        ? {
            handoffFromSessionId: handoff.fromSessionId,
            handoffSummary: handoff.summary,
            ...(handoff.note ? { handoffNote: handoff.note } : {}),
            handoffCreatedAt: handoff.createdAt,
          }
        : {}),
    }
  }

  const buildSnapshot = (): ApsisAgentProfileSnapshot => {
    const sessionsMap: Record<string, SessionAgentModeView> = {}
    const agentsSvc = getAgentsSvc()
    if (agentsSvc && typeof agentsSvc.list === 'function') {
      for (const liveAgent of agentsSvc.list()) {
        if (!isForegroundAgent(liveAgent)) continue
        const view = buildSessionView(liveAgent)
        sessionsMap[view.sessionId] = view
      }
    }

    const storeErrMsg = store.getLastStoreError()
    const effectiveLastError: ApsisLastError | null =
      lastError ??
      (storeErrMsg
        ? {
            at: Date.now(),
            where: 'agent-profile:store',
            message: storeErrMsg,
          }
        : null)

    const orphanAgents = listOrphanAgents()

    return {
      revision,
      defaultAgentId: store.getDefaultAgentId(),
      activeAgentId: store.getActiveAgentId(),
      profiles: store.listProfileSummaries(),
      orphanAgents,
      activeUserPersonaId: store.getActiveUserPersonaId(),
      userPersonas: store.listUserPersonas(),
      availablePresets: cachedPresets,
      sessions: sessionsMap,
      lastError: effectiveLastError,
    }
  }

  const notifyPersonaMutated = (rawAgentId: string): void => {
    let agentId: string
    try {
      agentId = assertSafeAgentSlug(rawAgentId)
    } catch {
      return
    }
    store.invalidateExternalPersonaCache(agentId)
    const profile = store.getProfile(agentId)
    if (profile?.personaSource.kind === 'external') {
      if (isUncNetworkPath(profile.personaSource.filePath)) {
        void store.refreshExternalPersonaAsync(agentId)
      } else {
        store.readPersonaPromptExact(agentId, { preferCache: false })
      }
    }
    emitChange()
  }

  const EXTENDED_DISK_AGENT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

  // P1-01: Per-agentId async lifecycle mutex serializing create/restore/delete/purge so concurrent
  // restore & purge operations on the same slug can NEVER interleave and delete a freshly restored partner.
  const agentLifecycleLocks = new Map<string, Promise<unknown>>()
  const activeLifecycleAgents = new Set<string>()
  const withAgentLifecycleLock = async <T>(agentId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = agentLifecycleLocks.get(agentId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const chained = prev.then(
      () => gate,
      () => gate,
    )
    agentLifecycleLocks.set(agentId, chained)
    await prev.catch(() => {})
    activeLifecycleAgents.add(agentId)
    try {
      return await fn()
    } finally {
      activeLifecycleAgents.delete(agentId)
      release()
      if (agentLifecycleLocks.get(agentId) === chained) {
        agentLifecycleLocks.delete(agentId)
      }
    }
  }

  // P2-03: Lightweight cache for `listOrphanAgents` keyed by top-level disk slug sets + cache epoch,
  // avoiding synchronous deep directory walks on every routine `buildSnapshot()` call.
  let orphanCacheEpoch = 0
  let cachedOrphanSignature = ''
  let cachedOrphanResult: readonly OrphanAgentMemorySummary[] = []
  const invalidateOrphanCache = (): void => {
    orphanCacheEpoch += 1
  }

  interface LooseMemoryPurgeService {
    listDiskAgentIds?(): readonly string[]
    inspectAgentMemorySummary?(agentId: string): {
      readonly exists: boolean
      readonly hasSqliteIndex: boolean
      readonly activeItemCount: number
      readonly invalidatedItemCount: number
      readonly journalCount: number
      readonly fileCount: number
      readonly totalBytes: number
      readonly lastUpdatedAt: number | null
    }
    assertAgentIdleForPartnerMutation?(agentId: string): void
    clearSessionAgentBindingsForAgent?(agentId: string): number
    assertAgentMemoryPurgeable?(
      agentId: string,
      opts?: { readonly allowActiveProfile?: boolean; readonly requireAgentProfileService?: boolean },
    ): void
    purgeAgentMemory?(
      agentId: string,
      opts?: { readonly allowActiveProfile?: boolean; readonly requireAgentProfileService?: boolean },
    ): Promise<{
      readonly agentId: string
      readonly memoryDirRemoved: boolean
      readonly sqliteIndexRemoved: boolean
    }>
    reconcileAgentIndex?(
      agentId?: string,
      forceFull?: boolean,
      persistNormalizedManualTags?: boolean,
    ): Promise<unknown>
  }

  const getExtendedMemorySvc = (): LooseMemoryPurgeService | undefined =>
    getMemorySvc() as LooseMemoryPurgeService | undefined

  const assertPartnerIdleAcrossServices = (agentId: string): void => {
    const memorySvc = getExtendedMemorySvc()
    memorySvc?.assertAgentIdleForPartnerMutation?.(agentId)

    // P1-05 + G01: Also verify partner is not actively speaking/routing/queued/compacting in any Lounge group room
    const groupChatSvc = (
      ctx as unknown as {
        get(k: 'apsisGroupChat'):
          | {
              getSnapshot?(): {
                readonly groups?: readonly {
                  readonly sessionId: string
                  readonly title?: string
                  readonly memberAgentIds?: readonly string[]
                  readonly relay?: {
                    readonly phase?: string
                    readonly busy?: boolean
                    readonly thinkingAgentId?: string | null
                    readonly queuedAgentIds?: readonly string[]
                    readonly pendingUserQueueSize?: number
                  }
                }[]
              }
            }
          | undefined
      }
    ).get('apsisGroupChat')
    const groups = groupChatSvc?.getSnapshot?.()?.groups ?? []
    for (const g of groups) {
      const relay = g.relay
      if (!relay) continue
      const isActiveMember = (g.memberAgentIds ?? []).includes(agentId)
      const isDirectlyBusy =
        relay.thinkingAgentId === agentId ||
        (relay.queuedAgentIds ?? []).includes(agentId) ||
        (isActiveMember &&
          (relay.busy === true ||
            (relay.phase !== undefined && relay.phase !== 'idle') ||
            (relay.pendingUserQueueSize ?? 0) > 0))
      if (isDirectlyBusy) {
        throw new AgentProfileError(
          `Partner "${agentId}" is currently busy in Lounge room "${g.title || g.sessionId}"; wait until it finishes.`,
          'APSIS_AGENT_CONFLICT',
          409,
        )
      }
    }

    // P1-05 + A01: Also verify no background automation trigger is currently running for this partner
    // (including probe execution & session creation phases represented by `runningAgentIds` and `rules`).
    const triggersSvc = (
      ctx as unknown as {
        get(k: 'apsisTriggers'):
          | {
              getSnapshot?(): {
                readonly runningAgentIds?: readonly string[]
                readonly rules?: readonly {
                  readonly id: string
                  readonly name?: string
                  readonly agentId?: string
                  readonly running?: boolean
                  readonly status?: string
                }[]
                readonly triggers?: readonly {
                  readonly id: string
                  readonly name?: string
                  readonly agentId?: string
                  readonly running?: boolean
                  readonly status?: string
                }[]
              }
            }
          | undefined
      }
    ).get('apsisTriggers')
    const triggersSnap = triggersSvc?.getSnapshot?.()
    const runningAgentIds = Array.isArray(triggersSnap?.runningAgentIds)
      ? triggersSnap.runningAgentIds
      : []
    if (runningAgentIds.includes(agentId)) {
      throw new AgentProfileError(
        `Partner "${agentId}" has a background trigger currently running; wait until it finishes.`,
        'APSIS_AGENT_CONFLICT',
        409,
      )
    }
    const triggerRules = [
      ...(Array.isArray(triggersSnap?.rules) ? triggersSnap.rules : []),
      ...(Array.isArray(triggersSnap?.triggers) ? triggersSnap.triggers : []),
    ]
    for (const tr of triggerRules) {
      if (tr.agentId === agentId && (tr.running === true || tr.status === 'running')) {
        throw new AgentProfileError(
          `Partner "${agentId}" has a background trigger ("${tr.name || tr.id}") currently running; wait until it finishes.`,
          'APSIS_AGENT_CONFLICT',
          409,
        )
      }
    }
  }

  const listOrphanAgents = (
    options?: { readonly forceRefresh?: boolean },
  ): readonly OrphanAgentMemorySummary[] => {
    const activeProfiles = store.listProfiles()
    const activeIds = new Set(activeProfiles.map(p => p.agentId))
    const defaultId = store.getDefaultAgentId()
    const memorySvc = getExtendedMemorySvc()

    const diskMemoryIds = memorySvc?.listDiskAgentIds?.() ?? []
    const diskAgentDirs = store.listDiskAgentDirs()
    const signature = `${orphanCacheEpoch}|${defaultId}|${[...activeIds].sort().join(',')}|${diskMemoryIds.join(',')}|${diskAgentDirs.join(',')}`
    if (!options?.forceRefresh && signature === cachedOrphanSignature) {
      return cachedOrphanResult
    }

    const candidateIds = new Set<string>([...diskMemoryIds, ...diskAgentDirs])

    const results: OrphanAgentMemorySummary[] = []
    for (const id of candidateIds) {
      if (id === defaultId || activeIds.has(id)) continue
      const slugValidForProfile = isSafeAgentSlug(id)
      const archived = slugValidForProfile ? store.readArchivedProfileSnapshot(id) : null
      const hasManagedSoul = slugValidForProfile ? store.hasManagedSoulFile(id) : false
      const memSummary = memorySvc?.inspectAgentMemorySummary?.(id) ?? {
        exists: false,
        hasSqliteIndex: false,
        activeItemCount: 0,
        invalidatedItemCount: 0,
        journalCount: 0,
        fileCount: 0,
        totalBytes: 0,
        lastUpdatedAt: null,
      }
      if (!memSummary.exists && !memSummary.hasSqliteIndex && !archived && !hasManagedSoul) {
        continue
      }
      // P2-02: Only mark restorable when the id is valid for agent-profile AND there is actual
      // snapshot / SOUL.md / plain-text memory to restore (NOT an index-only locked leftover).
      const restorable =
        slugValidForProfile && Boolean(archived !== null || hasManagedSoul || memSummary.exists)
      results.push({
        agentId: id,
        displayName: archived?.displayName ?? id,
        ...(archived?.accentColor ? { accentColor: archived.accentColor } : {}),
        ...(archived?.bio ? { bio: archived.bio } : {}),
        hasArchivedProfile: archived !== null,
        hasManagedSoul,
        archivedAt: archived?.archivedAt ?? null,
        hasMemoryDir: memSummary.exists,
        hasSqliteIndex: memSummary.hasSqliteIndex,
        restorable,
        activeItemCount: memSummary.activeItemCount,
        invalidatedItemCount: memSummary.invalidatedItemCount,
        journalCount: memSummary.journalCount,
        fileCount: memSummary.fileCount,
        totalBytes: memSummary.totalBytes,
        lastUpdatedAt: memSummary.lastUpdatedAt,
      })
    }

    const sorted = results.sort((a, b) => {
      const aTs = Math.max(
        a.lastUpdatedAt ?? 0,
        a.archivedAt ? Date.parse(a.archivedAt) || 0 : 0,
      )
      const bTs = Math.max(
        b.lastUpdatedAt ?? 0,
        b.archivedAt ? Date.parse(b.archivedAt) || 0 : 0,
      )
      if (bTs !== aTs) return bTs - aTs
      return a.agentId.localeCompare(b.agentId)
    })
    cachedOrphanSignature = signature
    cachedOrphanResult = sorted
    return sorted
  }

  const runDeletePreflightChecks = (
    rawAgentId: string,
    options?: { readonly purgeMemory?: boolean; readonly expectedUpdatedAt?: string },
  ): PreflightDeleteAgentProfileResult => {
    const purgeMemory = options?.purgeMemory === true
    const safeId = assertSafeAgentSlug(rawAgentId)
    const defaultId = store.getDefaultAgentId()
    if (safeId === defaultId) {
      throw new AgentProfileError(
        `Default agent profile "${defaultId}" cannot be deleted.`,
        'APSIS_AGENT_CONFLICT',
        409,
      )
    }
    store.assertStoreWritable()
    const profile = store.getProfile(safeId)
    if (!profile) {
      throw new AgentProfileError(
        `Agent profile "${safeId}" not found.`,
        'APSIS_AGENT_NOT_FOUND',
        404,
      )
    }
    if (
      options?.expectedUpdatedAt !== undefined &&
      profile.updatedAt !== options.expectedUpdatedAt
    ) {
      throw new AgentProfileError(
        `Agent profile "${safeId}" changed concurrently; refresh and retry.`,
        'APSIS_AGENT_CONFLICT',
        409,
      )
    }

    assertPartnerIdleAcrossServices(safeId)

    const memorySvc = getExtendedMemorySvc()
    if (purgeMemory) {
      if (!memorySvc || typeof memorySvc.purgeAgentMemory !== 'function') {
        throw new AgentProfileError(
          `Memory service is unavailable; cannot permanently purge private memory for "${safeId}".`,
          'APSIS_AGENT_SERVICE_UNAVAILABLE',
          503,
        )
      }
      store.assertAgentDirStrictlyContainedForPurge(safeId)
      memorySvc.assertAgentMemoryPurgeable?.(safeId, { allowActiveProfile: true })
    } else {
      store.assertArchivedSnapshotWritable(safeId)
    }

    return {
      agentId: safeId,
      expectedUpdatedAt: profile.updatedAt,
      purgeMemory,
    }
  }

  const service: ApsisAgentProfileService = {
    get isDisposed() {
      return disposed
    },
    store,
    getDefaultAgentId: () => store.getDefaultAgentId(),
    getActiveAgentId: () => store.getActiveAgentId(),
    setActiveAgentId(agentId) {
      const next = store.setActiveAgentId(agentId)
      emitChange()
      return next
    },
    reorderProfiles(agentIds, options) {
      if (activeLifecycleAgents.size > 0) {
        throw new AgentProfileError(
          'Another partner delete/restore/purge operation is in progress; retry reordering shortly.',
          'APSIS_AGENT_CONFLICT',
          409,
        )
      }
      const res = store.reorderProfiles(agentIds, options)
      if (res.changed) {
        emitChange()
      }
      return {
        agentIds: res.agentIds,
        profiles: store.listProfileSummaries(),
      }
    },
    listProfiles: () => store.listProfiles(),
    listProfileSummaries: () => store.listProfileSummaries(),
    getProfile: agentId => store.getProfile(agentId),
    createProfile(input) {
      const requestedId = typeof input.agentId === 'string' ? input.agentId.trim() : ''
      if (requestedId && activeLifecycleAgents.has(requestedId)) {
        throw new AgentProfileError(
          `Agent "${requestedId}" is currently busy in a delete/restore/purge operation; retry shortly.`,
          'APSIS_AGENT_CONFLICT',
          409,
        )
      }
      const created = store.createProfile(input)
      invalidateOrphanCache()
      emitChange()
      return created
    },
    updateProfile(agentId, patch) {
      const updated = store.updateProfile(agentId, patch)
      notifyPersonaMutated(updated.agentId)
      return updated
    },
    deleteProfile(rawAgentId) {
      const safeId = assertSafeAgentSlug(rawAgentId)
      if (activeLifecycleAgents.has(safeId)) {
        throw new AgentProfileError(
          `Agent "${safeId}" already has a delete/restore/purge operation in progress.`,
          'APSIS_AGENT_CONFLICT',
          409,
        )
      }
      if (safeId === store.getDefaultAgentId()) {
        throw new AgentProfileError(
          `Default agent profile "${safeId}" cannot be deleted.`,
          'APSIS_AGENT_CONFLICT',
          409,
        )
      }
      if (!store.getProfile(safeId)) {
        throw new AgentProfileError(
          `Agent profile "${safeId}" not found.`,
          'APSIS_AGENT_NOT_FOUND',
          404,
        )
      }
      // A01 + G01: Enforce cross-service busy checks (active memory turn, Lounge room routing/busy,
      // running automation triggers) on the synchronous deleteProfile entry as well.
      assertPartnerIdleAcrossServices(safeId)
      const res = store.deleteProfile(safeId, {
        preserveArchivedSnapshot: false,
        purgeAgentDir: false,
      })
      try {
        getExtendedMemorySvc()?.clearSessionAgentBindingsForAgent?.(safeId)
      } catch {
        // Best-effort binding cleanup
      }
      invalidateOrphanCache()
      emitChange()
      return {
        deletedAgentId: res.deletedAgentId,
        activeAgentId: res.activeAgentId,
      }
    },
    preflightDeleteProfile(rawAgentId, options) {
      const safeId = assertSafeAgentSlug(rawAgentId)
      if (activeLifecycleAgents.has(safeId)) {
        throw new AgentProfileError(
          `Agent "${safeId}" already has a delete/restore/purge operation in progress.`,
          'APSIS_AGENT_CONFLICT',
          409,
        )
      }
      return runDeletePreflightChecks(safeId, options)
    },
    async deleteProfileAsync(rawAgentId, options) {
      const purgeMemory = options?.purgeMemory === true
      const safeId = assertSafeAgentSlug(rawAgentId)
      return withAgentLifecycleLock(safeId, async () => {
        runDeletePreflightChecks(safeId, {
          purgeMemory,
          ...(options?.expectedUpdatedAt ? { expectedUpdatedAt: options.expectedUpdatedAt } : {}),
        })
        const memorySvc = getExtendedMemorySvc()

        const res = store.deleteProfile(safeId, {
          preserveArchivedSnapshot: !purgeMemory,
          requireArchivedSnapshot: !purgeMemory,
          purgeAgentDir: false,
          ...(options?.expectedUpdatedAt ? { expectedUpdatedAt: options.expectedUpdatedAt } : {}),
        })

        // P1-06: Drop stale session-agent bindings targeting the deleted partner so blank sessions cannot resurrect it.
        try {
          memorySvc?.clearSessionAgentBindingsForAgent?.(safeId)
        } catch {
          // Best-effort binding cleanup
        }

        let memoryPurged = false
        let memoryPurgeError: string | undefined
        let agentDirRemoved = false
        let agentDirPurgeError: string | undefined

        if (purgeMemory) {
          if (memorySvc && typeof memorySvc.purgeAgentMemory === 'function') {
            try {
              await memorySvc.purgeAgentMemory(safeId, { allowActiveProfile: true })
              memoryPurged = true
            } catch (err) {
              memoryPurgeError = err instanceof Error ? err.message : String(err)
            }
          } else {
            memoryPurged = false
            memoryPurgeError = 'Memory service is not mounted; could not purge private memory.'
          }

          // P1-09: Only remove `$DSH_HOME/agents/<id>` when memory purge succeeded; otherwise preserve agent dir
          // so recovery metadata is not destroyed while private memory remains on disk.
          if (memoryPurged) {
            try {
              agentDirRemoved = store.removeAgentDirectoryStrictly(safeId)
            } catch (err) {
              agentDirPurgeError = err instanceof Error ? err.message : String(err)
            }
          }
        }

        invalidateOrphanCache()
        emitChange()
        return {
          deletedAgentId: res.deletedAgentId,
          activeAgentId: res.activeAgentId,
          memoryPurged,
          agentDirRemoved,
          ...(memoryPurgeError ? { memoryPurgeError } : {}),
          ...(agentDirPurgeError ? { agentDirPurgeError } : {}),
        }
      })
    },
    listOrphanAgents,
    async restoreOrphanAgent(rawAgentId) {
      const safeId = assertSafeAgentSlug(rawAgentId)
      return withAgentLifecycleLock(safeId, async () => {
        const memorySvc = getExtendedMemorySvc()
        const memSummary = memorySvc?.inspectAgentMemorySummary?.(safeId)
        const restored = store.restoreOrphanProfile(safeId, {
          hasMemoryDir: Boolean(memSummary?.exists),
        })
        if (memSummary?.exists && typeof memorySvc?.reconcileAgentIndex === 'function') {
          try {
            await memorySvc.reconcileAgentIndex(safeId, false, false)
          } catch {
            // Best-effort reindex after restore; never fail the committed profile restore
          }
        }
        invalidateOrphanCache()
        emitChange()
        return restored
      })
    },
    async purgeOrphanAgent(rawAgentId) {
      const trimmed = rawAgentId.trim()
      const slugValidForProfile = isSafeAgentSlug(trimmed)
      if (!slugValidForProfile && !EXTENDED_DISK_AGENT_SLUG_RE.test(trimmed)) {
        // Throws standard 400 validation error
        assertSafeAgentSlug(rawAgentId)
      }
      const safeId = trimmed
      return withAgentLifecycleLock(safeId, async () => {
        const defaultId = store.getDefaultAgentId()
        if (safeId === defaultId) {
          throw new AgentProfileError(
            `Default agent profile "${defaultId}" cannot be purged.`,
            'APSIS_AGENT_CONFLICT',
            409,
          )
        }
        if (slugValidForProfile && store.getProfile(safeId)) {
          throw new AgentProfileError(
            `Agent profile "${safeId}" is active; delete the partner profile instead of purging orphan memory.`,
            'APSIS_AGENT_CONFLICT',
            409,
          )
        }
        store.assertStoreWritable()
        if (slugValidForProfile) {
          store.assertAgentDirStrictlyContainedForPurge(safeId)
        }

        const memorySvc = getExtendedMemorySvc()
        // P1-09: Refuse to purge orphan agent dir if memory service is unavailable, so we never wipe
        // recovery metadata while private memory & SQLite index stay orphaned on disk.
        if (!memorySvc || typeof memorySvc.purgeAgentMemory !== 'function') {
          throw new AgentProfileError(
            `Memory service is unavailable; refusing to purge idle memory for "${safeId}" without clearing its memory partition.`,
            'APSIS_AGENT_SERVICE_UNAVAILABLE',
            503,
          )
        }

        const memRes = await memorySvc.purgeAgentMemory(safeId)
        const memoryDirRemoved = memRes.memoryDirRemoved
        const sqliteIndexRemoved = memRes.sqliteIndexRemoved

        // P1-01: Re-verify under lock that the partner was not restored/created before removing disk dir.
        if (slugValidForProfile && store.getProfile(safeId)) {
          throw new AgentProfileError(
            `Agent profile "${safeId}" became active concurrently; aborting agent directory removal.`,
            'APSIS_AGENT_CONFLICT',
            409,
          )
        }
        const agentDirRemoved = slugValidForProfile
          ? store.removeAgentDirectoryStrictly(safeId)
          : false
        invalidateOrphanCache()
        emitChange()
        return {
          agentId: safeId,
          memoryDirRemoved,
          sqliteIndexRemoved,
          agentDirRemoved,
        }
      })
    },
    uploadAvatar(input) {
      const res = store.uploadAvatar(input)
      emitChange()
      return res
    },
    listUserPersonas: () => store.listUserPersonas(),
    getUserPersona: personaId => store.getUserPersona(personaId),
    getActiveUserPersonaId: () => store.getActiveUserPersonaId(),
    getActiveUserPersona: () => store.getActiveUserPersona(),
    createUserPersona(input) {
      const created = store.createUserPersona(input)
      emitChange()
      return created
    },
    updateUserPersona(personaId, patch) {
      const updated = store.updateUserPersona(personaId, patch)
      emitChange()
      return updated
    },
    deleteUserPersona(personaId) {
      const res = store.deleteUserPersona(personaId)
      emitChange()
      return res
    },
    setActiveUserPersona(personaId) {
      const next = store.setActiveUserPersona(personaId)
      emitChange()
      return next
    },
    uploadUserAvatar(input) {
      const res = store.uploadUserAvatar(input)
      emitChange()
      return res
    },
    writeManagedPersona(agentId, content, options) {
      const res = store.writeManagedPersona(agentId, content, options)
      notifyPersonaMutated(res.agentId)
      return res
    },
    linkExternalPersona(agentId, filePath) {
      const res = store.linkExternalPersona(agentId, filePath)
      notifyPersonaMutated(res.agentId)
      return res
    },
    unlinkExternalPersona(agentId, copyCachedToManaged = true) {
      const res = store.unlinkExternalPersona(agentId, copyCachedToManaged)
      notifyPersonaMutated(res.agentId)
      return res
    },
    async refreshExternalPersona(agentId, options) {
      const refreshed = await store.refreshExternalPersonaAsync(agentId, options)
      emitChange()
      return refreshed
    },
    listPersonaVersions: agentId => store.listManagedPersonaVersions(agentId),
    getPersonaVersion: (agentId, versionId) => store.getManagedPersonaVersion(agentId, versionId),
    rollbackPersonaVersion(agentId, versionId) {
      const res = store.rollbackManagedPersonaVersion(agentId, versionId)
      notifyPersonaMutated(res.persona.agentId)
      return res
    },
    readPersonaPrompt: agentId => store.readPersonaPrompt(agentId),
    readPersonaPromptExact: agentId => store.readPersonaPromptExact(agentId),
    readPersonaPromptForSession: agentId => store.readPersonaPromptForSession(agentId),
    resolvePersonaTargetFilePath: agentId => store.resolvePersonaTargetFilePath(agentId),
    notifyPersonaMutated,
    hasSessionStarted,
    resolveAgentIdForSession,
    getSessionModeKind: classifyPresetModeKind,
    resolvePresetIdForMode: normalizeModeToPresetId,
    bindSessionToAgent,
    selectSessionMode,
    handoffToTaskSession,
    getTaskHandoffForSession,
    regenerateLastTurn,
    editUserPrompt,
    activateTurnVersion,
    listTurnVersions,
    getSnapshot: buildSnapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  ctx.provide('apsisAgentProfile', undefined)
  ctx.effect(() => {
    ctx.apsisAgentProfile = service
    return () => {
      disposed = true
      store.dispose()
      unregisterStreamTopic?.()
      unregisterStreamTopic = undefined
      webBridge?.dispose()
      webBridge = undefined
      listeners.clear()
      sessionBindings.clear()
      persistedBindingSessions.clear()
      sessionHandoffs.clear()
      frozenPersonaBySession.clear()
      persistedFrozenSessions.clear()
      frozenUserPersonaBySession.clear()
      persistedFrozenUserSessions.clear()
      frozenModeGuidanceBySession.clear()
      persistedFrozenModeGuidanceSessions.clear()
      frozenBlockedSkillsBySession.clear()
      warnedOverlapSessions.clear()
      startedSessions.clear()
      handoffTargetSessionIds.clear()
      ctx.apsisAgentProfile = undefined as unknown as ApsisAgentProfileService
    }
  })

  // H5/H7: Register DSH `SessionProjection` unit for `'plugin:apsis-agent-profile/turn-versions'` (`summary: false`)
  // so frontend slots reactively observe `versions`, `supersededTurns`, and `lastTurnHasTools`.
  ctx.inject(['sessionProjections' as never], child => {
    const projSvc = (
      child as unknown as {
        sessionProjections?: {
          register?: (def: unknown) => unknown
        }
      }
    ).sessionProjections
    if (!projSvc || typeof projSvc.register !== 'function') return
    for (const definition of [turnVersionsProjectionDefinition, balanceProjection]) {
      child.effect(() => {
        const reg = projSvc.register!(definition)
        if (reg && typeof (reg as PromiseLike<unknown>).then === 'function') {
          void Promise.resolve(reg).catch(err => {
            reportError(definition.key, err)
          })
        }
        return () => {
          if (typeof reg === 'function') void (reg as () => unknown)()
        }
      })
    }
  })

  // M5: Track whether `agentPreset` was explicitly supplied vs omitted on `sessionController.create` / `agents.create`
  // using per-request `AsyncLocalStorage` so explicit `'apsis-task'` is never overwritten and concurrent creations stay isolated.
  ctx.inject(['sessionController'], child => {
    child.effect(() => {
      const ctrl = child.sessionController as unknown as
        | { create?: (...args: unknown[]) => unknown }
        | undefined
      if (!ctrl || typeof ctrl.create !== 'function') return () => {}
      const hasOwnCreate = Object.prototype.hasOwnProperty.call(ctrl, 'create')
      const origCreate = ctrl.create
      ctrl.create = function wrappedSessionControllerCreate(
        this: unknown,
        ...args: unknown[]
      ) {
        if (createRequestContext.getStore() !== undefined) {
          return origCreate.apply(this, args)
        }
        const request = args[0] as { readonly agentPreset?: unknown } | undefined
        const explicitPreset =
          typeof request?.agentPreset === 'string' && request.agentPreset.trim().length > 0
        return createRequestContext.run({ explicitPreset }, () => origCreate.apply(this, args))
      }
      return () => {
        if (hasOwnCreate) ctrl.create = origCreate
        else delete (ctrl as Record<string, unknown>).create
      }
    })
  })

  ctx.inject(['agents'], child => {
    child.effect(() => {
      const agentsSvc = child.agents as unknown as
        | { create?: (...args: unknown[]) => unknown }
        | undefined
      if (!agentsSvc || typeof agentsSvc.create !== 'function') return () => {}
      const hasOwnCreate = Object.prototype.hasOwnProperty.call(agentsSvc, 'create')
      const origCreate = agentsSvc.create
      agentsSvc.create = function wrappedAgentsCreate(
        this: unknown,
        ...args: unknown[]
      ) {
        if (createRequestContext.getStore() !== undefined) {
          return origCreate.apply(this, args)
        }
        const options = args[0] as
          | { readonly meta?: { readonly agentPreset?: unknown } }
          | undefined
        const explicitPreset =
          typeof options?.meta?.agentPreset === 'string' &&
          options.meta.agentPreset.trim().length > 0
        return createRequestContext.run({ explicitPreset }, () => origCreate.apply(this, args))
      }
      return () => {
        if (hasOwnCreate) agentsSvc.create = origCreate
        else delete (agentsSvc as Record<string, unknown>).create
      }
    })
  })

  // Register `agents` topic on `/api/apsis/stream` multiplexed SSE hub
  ctx.inject(['apsisCoreInfra'], child => {
    child.effect(() => {
      unregisterStreamTopic = child.apsisCoreInfra.registerStreamTopic('agents', buildSnapshot)
      return () => {
        unregisterStreamTopic?.()
        unregisterStreamTopic = undefined
      }
    })
  })

  // Refresh available presets cache once `agentPresets` initializes
  ctx.inject(['agentPresets'], child => {
    void refreshPresetsCache()
    child.on('tools/change', () => {
      void refreshPresetsCache()
    })
  })

  // `A-P1-04`: Filter `blockedSkills` at the source (`ctx.skills` registry wrapper keyed by `options.scope`!)
  // instead of mutating `skill-catalog` messages post-hoc, so upstream `dsh-tool-skill`'s digest matches on every step!
  const resolveBlockedSkillsForScope = (scope: unknown): ReadonlySet<string> | null => {
    if (!scope || typeof scope !== 'object' || !('session' in scope)) return null
    const agent = scope as Agent
    if (!isForegroundAgent(agent) || isSharedGroupSession(agent.session)) return null
    const sid = String(agent.session.id).replace(/^s_/, '')
    const started = hasSessionStarted(agent.session)
    if (started) {
      const frozen = frozenBlockedSkillsBySession.get(sid)
      if (frozen) {
        return frozen.length > 0 ? new Set(frozen) : null
      }
    }
    const agentId = resolveAgentIdForSession(agent.session)
    const blocked = store.getProfile(agentId)?.skillFilter?.blockedSkills ?? []
    if (started) {
      frozenBlockedSkillsBySession.set(sid, [...blocked])
    }
    return blocked.length > 0 ? new Set(blocked) : null
  }

  ctx.inject(['skills'], child => {
    child.effect(() => {
      const skillsSvc = child.skills as unknown as LooseSkillsRegistry | undefined
      if (!skillsSvc || typeof skillsSvc !== 'object') return () => {}

      const hasOwnSnapshot = Object.prototype.hasOwnProperty.call(skillsSvc, 'snapshot')
      const hasOwnList = Object.prototype.hasOwnProperty.call(skillsSvc, 'list')
      const hasOwnGet = Object.prototype.hasOwnProperty.call(skillsSvc, 'get')

      const origSnapshot = typeof skillsSvc.snapshot === 'function' ? skillsSvc.snapshot : undefined
      const origList = typeof skillsSvc.list === 'function' ? skillsSvc.list : undefined
      const origGet = typeof skillsSvc.get === 'function' ? skillsSvc.get : undefined

      if (origSnapshot) {
        skillsSvc.snapshot = async function wrappedSnapshot(
          this: unknown,
          options?: SkillViewOptions,
        ): Promise<SkillCatalogSnapshot> {
          const res = await origSnapshot.call(this, options)
          const blocked = resolveBlockedSkillsForScope(options?.scope)
          if (!blocked || blocked.size === 0) return res
          const filtered = res.skills.filter(s => !blocked.has(s.name))
          return filtered.length === res.skills.length ? res : { ...res, skills: filtered }
        }
      }

      if (origList) {
        skillsSvc.list = async function wrappedList(
          this: unknown,
          options?: SkillViewOptions,
        ): Promise<SkillSummary[]> {
          const res = await origList.call(this, options)
          const blocked = resolveBlockedSkillsForScope(options?.scope)
          if (!blocked || blocked.size === 0) return res
          return res.filter(s => !blocked.has(s.name))
        }
      }

      if (origGet) {
        skillsSvc.get = async function wrappedGet(
          this: unknown,
          skillName: string,
          options?: SkillViewOptions,
        ): Promise<SkillDefinition | undefined> {
          const blocked = resolveBlockedSkillsForScope(options?.scope)
          if (blocked?.has(skillName)) return undefined
          return origGet.call(this, skillName, options)
        }
      }

      return () => {
        if (origSnapshot) {
          if (hasOwnSnapshot) skillsSvc.snapshot = origSnapshot
          else delete (skillsSvc as Record<string, unknown>).snapshot
        }
        if (origList) {
          if (hasOwnList) skillsSvc.list = origList
          else delete (skillsSvc as Record<string, unknown>).list
        }
        if (origGet) {
          if (hasOwnGet) skillsSvc.get = origGet
          else delete (skillsSvc as Record<string, unknown>).get
        }
      }
    })
  })

  // Mount `apsis:agent-persona` (`order: 100`, `interpolate: false`, `skipSubagents: true`, durably frozen per started session!)
  ctx.inject(['systemPrompt'], child => {
    child.effect(() =>
      child.systemPrompt.section({
        name: 'apsis:agent-persona',
        order: 100,
        interpolate: false,
        text({ agent }) {
          try {
            // Hard Subagent Isolation (`skipSubagents: true`): subagents NEVER inherit main companion persona!
            if (!isForegroundAgent(agent)) {
              return ''
            }
            // Shared Group Chat sessions inject speaker-specific persona per turn in `projectMessagesForSpeaker`!
            if (isSharedGroupSession(agent.session)) {
              return ''
            }

            const started = hasSessionStarted(agent.session)
            if (started) {
              const frozen = ensureSessionIdentityAndPersonaFrozen(agent.session)
              return frozen?.text ?? ''
            }

            const agentId = resolveAgentIdForSession(agent.session)
            warnIfWorkspaceAgentsMdOverlaps(agent.session, agentId)
            return store.readPersonaPromptForSession(agentId, { preferCache: true }).content.trim()
          } catch (err) {
            reportError('agent-profile:system-prompt', err)
            return ''
          }
        },
      }),
    )

    // Mount `apsis:user-profile` (`order: 150`, `interpolate: false`, `skipSubagents: true`, durably frozen per started session!)
    child.effect(() =>
      child.systemPrompt.section({
        name: 'apsis:user-profile',
        order: 150,
        interpolate: false,
        text({ agent }) {
          try {
            if (!isForegroundAgent(agent)) {
              return ''
            }
            if (isSharedGroupSession(agent.session)) {
              return ''
            }
            if (hasSessionStarted(agent.session)) {
              const frozen = ensureSessionUserPersonaFrozen(agent.session)
              return frozen?.text ?? ''
            }
            const inherited = findInheritedFrozenUserPersona(agent.session)
            if (inherited) {
              return inherited.text
            }
            // P1-11: Pre-existing session with prior messages (or forked from a pre-feature parent)
            // without a frozen-user-persona record MUST NOT backfill today's active global persona!
            if (isLegacyPreFeatureUserPersonaLineage(agent.session)) {
              return ''
            }
            return renderUserProfilePrompt(store.getActiveUserPersona())
          } catch (err) {
            reportError('agent-profile:user-profile-prompt', err)
            return ''
          }
        },
      }),
    )

    child.effect(() =>
      child.systemPrompt.section({
        name: 'apsis:feedback-guidance',
        order: 260,
        interpolate: false,
        text({ agent }) {
          if (!isForegroundAgent(agent) || isSharedGroupSession(agent.session)) return ''
          const session = agent.session
          if (hasSessionStarted(session)) {
            return ensureSessionModeGuidanceFrozen(session, agent)?.feedbackGuidance ?? ''
          }
          const inherited = findInheritedFrozenModeGuidance(session, resolvePresetForSession(session, agent))
          if (inherited) return inherited.feedbackGuidance ?? ''
          return isLegacyPreFeatureModeGuidanceLineage(session) || getCoreInfra()?.feedbackProactiveSuggest?.() === false
            ? '' : FEEDBACK_GUIDANCE
        },
      }),
    )

    // Mount `apsis:mode-guidance` (`order: 200`, `interpolate: false`, foreground non-group only, durably frozen per started session)
    child.effect(() =>
      child.systemPrompt.section({
        name: 'apsis:mode-guidance',
        order: 200,
        interpolate: false,
        text({ agent }) {
          try {
            if (!isForegroundAgent(agent)) {
              return ''
            }
            if (isSharedGroupSession(agent.session)) {
              return ''
            }
            if (hasSessionStarted(agent.session)) {
              const frozen = ensureSessionModeGuidanceFrozen(agent.session, agent)
              return frozen?.text ?? ''
            }
            const resolvedPresetId = resolvePresetForSession(agent.session, agent)
            const inherited = findInheritedFrozenModeGuidance(agent.session, resolvedPresetId)
            if (inherited) {
              return inherited.text
            }
            if (isLegacyPreFeatureModeGuidanceLineage(agent.session)) {
              return ''
            }
            return renderModeGuidancePrompt(resolvedPresetId)
          } catch (err) {
            reportError('agent-profile:mode-guidance-prompt', err)
            return ''
          }
        },
      }),
    )

    // System prompt presentation waterfall (`W-15`):
    // 1. Filter or trim `ui:deliverable-file-references` according to step-visible `read`/`present` tools.
    // 2. For foreground `apsis-chat`, omit irrelevant workspace `sandbox:policy` / `approval:policy` contexts.
    // 3. When `apsis:agent-persona` supplies a custom identity, strip exact Apsis boilerplate `deployment:persona-prefix`
    //    without touching user-authored deployment prefixes or `complete: true` sections.
    child.on('system-prompt/assemble', async (_assembly, context, next) => {
      const presented = await next()
      try {
        const assembleCtx = context as {
          agent?: Agent
          scope?: Parameters<Context['tools']['get']>[1]
          toolStep?: {
            readonly agent?: unknown
            readonly declarations?: readonly { readonly name: string }[]
            declares?(entry: unknown): boolean
          }
        }
        const agent = assembleCtx.agent
        const presetId = agent?.session ? resolvePresetForSession(agent.session, agent) : null
        const isForeground = isForegroundAgent(agent)
        const isForegroundChat = isForeground && presetId === 'apsis-chat'

        const toolsSvc = (
          ctx as unknown as { get(k: 'tools'): Context['tools'] | undefined }
        ).get('tools')
        const toolScope = assembleCtx.scope ?? agent
        const isToolVisible = (toolName: string): boolean => {
          const step = assembleCtx.toolStep
          if (step && (step.agent === undefined || step.agent === toolScope)) {
            if (Array.isArray(step.declarations)) {
              return step.declarations.some(entry => entry.name === toolName)
            }
          }
          if (!toolsSvc || toolScope === undefined) return false
          const entry = toolsSvc.get(toolName, toolScope)
          if (entry === undefined) return false
          return step?.declares ? step.declares(entry) : true
        }
        let hasReadTool = true
        let hasPresentTool = true
        if ((toolsSvc && toolScope !== undefined) || assembleCtx.toolStep !== undefined) {
          hasReadTool = isToolVisible('read')
          hasPresentTool = isToolVisible('present')
        } else if (isForegroundChat) {
          hasReadTool = false
          hasPresentTool = false
        }

        const hasCustomPersona =
          isForeground &&
          presented.sections.some(
            s => s.name === 'apsis:agent-persona' && s.text.trim().length > 0,
          )

        let sectionsChanged = false
        const nextSections = presented.sections.flatMap(sec => {
          if (sec.name === 'apsis:feedback-guidance' && !sec.text) {
            sectionsChanged = true
            return []
          }
          if (sec.name === 'ui:deliverable-file-references') {
            if (!hasReadTool && !hasPresentTool) {
              sectionsChanged = true
              return []
            }
            if (hasReadTool && !hasPresentTool) {
              const trimmed = stripPresentDeliverableGuidance(sec.text)
              if (trimmed !== sec.text) {
                sectionsChanged = true
                return trimmed.length > 0 ? [{ ...sec, text: trimmed }] : []
              }
            }
            return [sec]
          }
          if (
            hasCustomPersona &&
            sec.name === PERSONA_PREFIX_SECTION &&
            isApsisBoilerplatePersonaPrefix(sec.text)
          ) {
            sectionsChanged = true
            return []
          }
          return [sec]
        })

        let contextsChanged = false
        const nextContexts = isForegroundChat
          ? presented.contexts.filter(c => {
              if (CHAT_FILTERED_CONTEXT_NAMES.has(c.name)) {
                contextsChanged = true
                return false
              }
              return true
            })
          : presented.contexts

        if (!sectionsChanged && !contextsChanged) {
          return presented
        }
        return {
          ...presented,
          sections: sectionsChanged ? nextSections : presented.sections,
          contexts: contextsChanged ? nextContexts : presented.contexts,
        }
      } catch {
        return presented
      }
    })
  })

  // Defense-in-depth `blockedSkills` guard on `skill` tool across all modes
  ctx.inject(['tools'], child => {
    child.effect(() =>
      child.tools.guard(exec => {
        if (exec.name !== 'skill' || !isForegroundAgent(exec.agent)) return undefined
        const requestedName = (exec.arguments as { name?: unknown } | undefined)?.name
        if (typeof requestedName !== 'string') return undefined
        const blocked = resolveBlockedSkillsForScope(exec.agent)
        if (blocked?.has(requestedName)) {
          const agentId = resolveAgentIdForSession(exec.agent.session)
          return `Skill "${requestedName}" is blocked for agent profile "${agentId}".`
        }
        return undefined
      }),
    )
  })

  // Session lifecycle & `agent/pre-step` Turn 1 Step 1 `<apsis-task-handoff>` injection
  ctx.on('session/created', session => {
    try {
      if (session.header?.origin === 'subagent') return
      hydrateSessionRecords(session)
    } catch (err) {
      reportError('agent-profile:session-created', err)
    }
  })

  ctx.on('agent/created', async ({ agent }): Promise<undefined> => {
    try {
      if (!isForegroundAgent(agent) || isSharedGroupSession(agent.session)) return undefined
      hydrateSessionRecords(agent.session)
      const sid = String(agent.session.id).replace(/^s_/, '')
      if (hasSessionStarted(agent.session) || sessionHasPriorConversationHistory(agent.session)) {
        ensureSessionIdentityAndPersonaFrozen(agent.session, { legacyIfMissingUserPersona: true })
        return undefined
      }

      if (
        !sessionBindings.has(sid) &&
        !agent.session.header?.parentSession &&
        readVolatile(config.autoApplyActiveAgentOnNewSession, true)
      ) {
        const activeId = store.getActiveAgentId()
        const activeProfile = store.getProfile(activeId)
        if (activeProfile) {
          sessionBindings.set(sid, activeId)
          applyPrimaryModelToBlankAgent(agent, activeProfile)
          // Avoid appending disk records to untouched passive `default` tabs until the first turn actually starts;
          // once `turn/start` fires, `ensureSessionIdentityAndPersonaFrozen` ALWAYS persists the binding (even for `default`)!
          if (activeId !== store.getDefaultAgentId()) {
            if (
              tryAppendPluginRecord(agent.session, 'plugin:apsis-agent-profile/binding', {
                agentId: activeId,
                boundAt: new Date().toISOString(),
              })
            ) {
              persistedBindingSessions.add(sid)
            }
            getMemorySvc()?.bindSessionToAgent?.(agent.session, activeId)
          }

          // Inherit `activeProfile.defaultMode` on blank new sessions when `agentPreset` was omitted
          // (never overriding explicitly specified presets including explicit `'apsis-task'`, or task-handoff creations).
          const reqCtx = createRequestContext.getStore()
          const isHandoffTarget =
            handoffTargetSessionIds.has(sid) || reqCtx?.suppressAutoDefaultMode === true
          const hasExplicitCreatePreset = reqCtx?.explicitPreset === true
          if (!isHandoffTarget && !hasExplicitCreatePreset && !hasSessionStarted(agent.session)) {
            const events = readSessionEventsSafe(agent.session)
            const hasExplicitSelection = events.some(ev => ev.type === 'agent-preset/selected')
            if (!hasExplicitSelection) {
              const presetsSvc = getPresetsSvc()
              const globalDefaultPreset =
                presetsSvc?.defaultId ??
                cachedPresets.find(p => p.isDefault)?.presetId ??
                'apsis-task'
              const headerPreset = (
                agent.session.header as { agentPreset?: string } | undefined
              )?.agentPreset?.trim()
              const currentPreset = resolvePresetForSession(agent.session, agent)
              const atGlobalDefault =
                headerPreset !== undefined && headerPreset.length > 0
                  ? headerPreset === globalDefaultPreset
                  : currentPreset === null || currentPreset === globalDefaultPreset
              const wantedPreset = normalizeModeToPresetId(activeProfile.defaultMode)
              if (atGlobalDefault && wantedPreset !== currentPreset) {
                if (presetsSvc) {
                  try {
                    await presetsSvc.select(agent, wantedPreset)
                  } catch {
                    // Keep current preset if wantedPreset is not registered in minimal setups
                  }
                } else if (typeof (agent.session as { append?: unknown }).append === 'function') {
                  try {
                    agent.session.append('agent-preset/selected', { agentPreset: wantedPreset })
                  } catch {
                    // Stub session or session/created still announcing
                  }
                }
              }
            }
          }
        }
      }
      emitChange()
    } catch (err) {
      reportError('agent-profile:agent-created', err)
    }
    return undefined
  })

  const cleanupSession = (sidRaw: string): void => {
    const sid = sidRaw.replace(/^s_/, '')
    sessionBindings.delete(sid)
    persistedBindingSessions.delete(sid)
    sessionHandoffs.delete(sid)
    frozenPersonaBySession.delete(sid)
    persistedFrozenSessions.delete(sid)
    frozenUserPersonaBySession.delete(sid)
    persistedFrozenUserSessions.delete(sid)
    frozenModeGuidanceBySession.delete(sid)
    persistedFrozenModeGuidanceSessions.delete(sid)
    frozenBlockedSkillsBySession.delete(sid)
    warnedOverlapSessions.delete(sid)
    startedSessions.delete(sid)
  }

  ctx.on('session/disposed', session => {
    cleanupSession(String(session.id))
    emitChange()
  })

  ctx.on('agent/disposed', ({ agent }) => {
    if (agent?.session?.id) {
      cleanupSession(String(agent.session.id))
      emitChange()
    }
  })

  ctx.on('session/event', (session, event) => {
    if (session.header?.origin === 'subagent') return
    const sid = String(session.id).replace(/^s_/, '')
    if (event.type === 'turn/start') {
      startedSessions.add(sid)
      ensureSessionIdentityAndPersonaFrozen(session)
      emitChange()
    } else if (event.type === 'system/message') {
      if (!persistedFrozenModeGuidanceSessions.has(sid) && !isSharedGroupSession(session)) {
        ensureSessionModeGuidanceFrozen(session)
      }
    } else if (
      event.type === 'agent-preset/selected' ||
      event.type === 'plan/mode'
    ) {
      emitChange()
    }
  })

  /**
   * Strip any parent-inherited `<user-profile>...</user-profile>` and
   * `<apsis-session-mode>...</apsis-session-mode>` blocks from surviving
   * `system/message` surface nodes of a forked subagent session (`P1-10`, `W-15`).
   * Mutates ONLY the subagent's own cloned/seeded session via native `surfaceOp: 'replace'`,
   * never touching the parent session.
   */
  const stripUserProfileFromSubagentSessionSurface = (
    session: Session,
    position?: { readonly turn?: number; readonly step?: number },
  ): number => {
    if (session.header?.origin !== 'subagent') return 0
    const surface = (session as unknown as { surface?: { nodes?: readonly number[] } }).surface
    const appendFn = (session as unknown as { append?: Session['append'] }).append
    if (!surface || !Array.isArray(surface.nodes) || typeof appendFn !== 'function') {
      return 0
    }
    const events = readSessionEventsSafe(session)
    const eventBySeq = new Map<number, SessionEvent>()
    let lastPositiveTurn = 1
    for (const ev of events) {
      eventBySeq.set(Number(ev.seq), ev)
      if (ev.type === 'turn/start' && ev.data && typeof ev.data === 'object') {
        const t = Number((ev.data as { turn?: unknown }).turn ?? 0)
        if (Number.isInteger(t) && t >= 1) lastPositiveTurn = t
      }
    }
    const resolvedTurn = Math.max(1, Math.floor(position?.turn ?? lastPositiveTurn))
    const resolvedStep = Math.max(1, Math.floor(position?.step ?? 1))
    const activeNodes = [...surface.nodes].map(Number)
    let strippedCount = 0

    for (const nodeSeq of activeNodes) {
      const ev = eventBySeq.get(nodeSeq)
      if (!ev || ev.type !== 'system/message' || !ev.data || typeof ev.data !== 'object') continue
      const msg = (ev.data as { readonly message?: Message }).message
      if (!msg || !Array.isArray(msg.content)) continue
      const needsStrip = msg.content.some(
        b =>
          b.type === 'text' &&
          hasForegroundBlocks(b.text),
      )
      if (!needsStrip) continue

      const strippedText = msg.content
        .filter((b): b is Extract<(typeof msg.content)[number], { type: 'text' }> => b.type === 'text')
        .map(b => stripSubagentForegroundBlocks(b.text))
        .filter(t => t.length > 0)
        .join('\n\n')
      const seqBranded = SessionSeq(nodeSeq)
      try {
        session.append(
          'system/message',
          {
            turn: resolvedTurn,
            step: resolvedStep,
            message: createSystemMessage(strippedText),
          },
          {
            surfaceOp: { op: 'replace', startSeq: seqBranded, endSeq: seqBranded },
            sourceEventSeqs: [seqBranded],
          },
        )
        strippedCount += 1
      } catch {
        // Session may be detached/read-only; `llm/stream` guard below acts as defense-in-depth
      }
    }
    return strippedCount
  }

  // Defense-in-depth `llm/stream` guard for subagents (`P1-10`, `W-15`): strips any inherited
  // `<user-profile>` / `<apsis-session-mode>` blocks from outgoing subagent system prompts &
  // system messages, and filters out inherited `/btw` user notices, even when invoked directly
  // outside `agent/pre-step` or on routes using `in-history` system prompts.
  const sanitizedSubagentStreamRequests = new WeakSet<object>()
  ctx.on('llm/stream', (options, next) => {
    let requiresSanitization = false
    try {
      if (sanitizedSubagentStreamRequests.has(options)) {
        return next()
      }
      const sessionId = options.sessionId ? String(options.sessionId) : undefined
      if (!sessionId) return next()
      const liveSession = lookupLiveSession(sessionId)
      if (!liveSession || liveSession.header?.origin !== 'subagent') {
        return next()
      }

      const hasSystemTag =
        typeof options.system === 'string' &&
        hasForegroundBlocks(options.system)
      const hasMessageMutation =
        Array.isArray(options.messages) &&
        options.messages.some(m => {
          if (m.role === 'system') {
            return m.content.some(
              b =>
                b.type === 'text' &&
                hasForegroundBlocks(b.text),
            )
          }
          if (m.role === 'user') {
            const srcKind = (m.source as { kind?: string } | undefined)?.kind
            return typeof srcKind === 'string' && SUBAGENT_IGNORED_BTW_KINDS.has(srcKind)
          }
          return false
        })
      if (!hasSystemTag && !hasMessageMutation) {
        return next()
      }
      requiresSanitization = true

      const nextSystem =
        hasSystemTag && typeof options.system === 'string'
          ? stripSubagentForegroundBlocks(options.system)
          : options.system
      const nextMessages: GenerateOptions['messages'] = hasMessageMutation
        ? options.messages.flatMap((m): GenerateOptions['messages'] => {
            if (m.role === 'user') {
              const srcKind = (m.source as { kind?: string } | undefined)?.kind
              if (typeof srcKind === 'string' && SUBAGENT_IGNORED_BTW_KINDS.has(srcKind)) {
                return []
              }
              return [m]
            }
            if (m.role !== 'system') return [m]
            const needsStrip = m.content.some(
              b =>
                b.type === 'text' &&
                hasForegroundBlocks(b.text),
            )
            if (!needsStrip) return [m]
            const nextContent = m.content
              .map(b =>
                b.type === 'text' &&
                hasForegroundBlocks(b.text)
                  ? { ...b, text: stripSubagentForegroundBlocks(b.text) }
                  : b,
              )
              .filter(b => b.type !== 'text' || b.text.length > 0)
            return [{ ...m, content: nextContent }]
          })
        : options.messages

      const canAssignProp = (obj: object, prop: string): boolean => {
        const desc = Object.getOwnPropertyDescriptor(obj, prop)
        if (desc) {
          return Boolean(desc.writable || typeof desc.set === 'function')
        }
        return Object.isExtensible(obj)
      }
      const canMutateInPlace =
        (!hasSystemTag || canAssignProp(options, 'system')) &&
        (!hasMessageMutation || canAssignProp(options, 'messages'))

      if (canMutateInPlace) {
        if (hasSystemTag) options.system = nextSystem
        if (hasMessageMutation) options.messages = nextMessages
        return next()
      }

      const llmSvc = (
        ctx as unknown as {
          get(k: 'llm'): { stream?: (opts: GenerateOptions) => ReturnType<typeof next> } | undefined
        }
      ).get('llm')
      if (llmSvc && typeof llmSvc.stream === 'function') {
        const cloned: GenerateOptions = {
          ...options,
          ...(hasSystemTag ? { system: nextSystem } : {}),
          ...(hasMessageMutation ? { messages: nextMessages } : {}),
        }
        sanitizedSubagentStreamRequests.add(cloned)
        return llmSvc.stream(cloned)
      }
      throw new Error(
        'subagent foreground sanitization guard cannot forward non-writable GenerateOptions without llm service',
      )
    } catch (err) {
      reportError('agent-profile:subagent-user-profile-guard', err)
      if (requiresSanitization) {
        throw err instanceof Error
          ? err
          : new Error(`subagent foreground sanitization guard failed closed: ${String(err)}`)
      }
      return next()
    }
  })

  const balanceTracker = createBalanceTracker(() =>
    ctx.get('deepseekAuth' as never) as DeepSeekRoutes | undefined,
  )
  ctx.on('agent/request-error', async (payload, next) => {
    const recovery = await next()
    if (!recovery && !payload.signal.aborted) {
      try {
        balanceTracker.failed(payload)
      } catch {
        // Optional recovery guidance must never replace the original request failure.
      }
    }
    return recovery
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision

    try {
      const currentAgent = payload.agent as Agent | undefined
      if (!isForegroundAgent(currentAgent)) {
        const subSession = (payload.agent as Agent | undefined)?.session
        if (!subSession) return decision
        const stripped = stripUserProfileFromSubagentSessionSurface(subSession, {
          turn: payload.turn,
          step: payload.step,
        })
        return stripped > 0 ? { ...decision, startsRequestSeries: true } : decision
      }

      try {
        if (!isSharedGroupSession(currentAgent.session)) {
          balanceTracker.begin(payload, payload.modelSelection.provider)
        }
      } catch {
        // Optional route metadata is unavailable in some hosts.
      }
      const sid = String(payload.agent.session.id).replace(/^s_/, '')
      if (!startedSessions.has(sid)) {
        startedSessions.add(sid)
      }
      if (!isSharedGroupSession(payload.agent.session)) {
        ensureSessionIdentityAndPersonaFrozen(payload.agent.session)
      }

      let messages = decision.messages

      // Path-A regeneration sentinel interception:
      // replace the private wakeup sentinel with a zero-content `runtime-context` marker so DSH enters
      // the model step directly over the replacement `user/message` with zero extra user logs & zero empty LLM messages!
      const hasRegenerateSentinel =
        payload.messages.some(isRegenerateSentinelMessage) ||
        messages.some(isRegenerateSentinelMessage)
      if (hasRegenerateSentinel) {
        const remaining = messages.filter(
          m =>
            !isRegenerateSentinelMessage(m) &&
            (m.source as { kind?: string } | undefined)?.kind !== 'runtime-context',
        )
        return {
          kind: 'enter',
          messages:
            remaining.length > 0
              ? remaining
              : [
                  createUserMessage({
                    content: [],
                    source: { kind: 'runtime-context' } as never,
                  }),
                ],
        }
      }

      // Inject `<apsis-task-handoff>` context on Turn 1 Step 1 for task sessions spawned via `handoffToTaskSession`
      if (payload.turn === 1 && payload.step === 1) {
        const handoff = getTaskHandoffForSession(payload.agent.session)
        const alreadyPresent = messages.some(
          m => (m.source as { kind?: string } | undefined)?.kind === 'apsis:task-handoff',
        )
        if (handoff && !alreadyPresent) {
          const noticeMsg = buildTaskHandoffNoticeMessage(handoff)
          messages = [noticeMsg, ...messages]
        }
      }

      return messages === decision.messages ? decision : { ...decision, messages }
    } catch (err) {
      reportError('agent-profile:pre-step', err)
      return decision
    }
  })

  // Bilingual helper for slash commands
  const resolveHostIsZh = (): boolean => {
    const localeSvc = (
      ctx as unknown as { get(k: 'locale'): { current?: string | (() => string) } | undefined }
    ).get('locale')
    const raw =
      typeof localeSvc?.current === 'function'
        ? localeSvc.current()
        : typeof localeSvc?.current === 'string'
          ? localeSvc.current
          : (process.env.APSIS_LOCALE ?? '')
    return /^zh/i.test(raw.trim())
  }

  const cmdText = (enText: string, zhText: string): string =>
    resolveHostIsZh() ? zhText : enText

  // Register `/agent` and `/mode` slash commands
  ctx.inject(['commands'], child => {
    child.effect(() =>
      child.commands.register({
        definitionId:
          '@apsis-ai/agent-profile:agent' as NonNullable<CommandDefinition['definitionId']>,
        name: 'agent',
        description: cmdText(
          'Manage agent profiles, external .md personas, and blank-session identity binding (/agent list|use|active|create|link|unlink|model)',
          '查看与管理多角色档案、外部 .md 人设关联及新会话角色绑定 (/agent list|use|active|create|link|unlink|model)',
        ),
        input: {
          hint: '[list | use <agentId> | active <agentId> | create <id> <name> | link <id> <path.md> | unlink <id> | model <id> <provider>/<model>|clear]',
        },
        async handler({ agent, rawInput }) {
          const trimmed = rawInput.trim()
          const sid = String(agent.session.id).replace(/^s_/, '')
          const boundId = resolveAgentIdForSession(agent.session)
          const locked = hasSessionStarted(agent.session)
          const presetId = resolvePresetForSession(agent.session, agent)

          if (!trimmed || trimmed === 'list' || trimmed === 'status') {
            const summaries = store.listProfileSummaries()
            const activeId = store.getActiveAgentId()
            const header = cmdText(
              `[Apsis Agents · session=${boundId} (${locked ? 'locked' : 'blank'}) · preset=${presetId ?? 'default'} · defaultActive=${activeId}]`,
              `[Apsis 角色档案 · 当前会话=${boundId} (${locked ? '已锁定' : '未开聊'}) · 模式预设=${presetId ?? '默认'} · 新窗默认=${activeId}]`,
            )
            const rows = summaries.map(p => {
              const srcTag =
                p.personaSource.kind === 'external'
                  ? `external:${p.personaSource.filePath} [${p.personaStatus.state}]`
                  : `managed:SOUL.md [${p.personaStatus.state}]`
              const modelTag = p.primaryModel
                ? `${p.primaryModel.provider}/${p.primaryModel.model}`
                : 'follow-default'
              const warn = p.personaStatus.warning ? ` ⚠ ${p.personaStatus.warning}` : ''
              return `• ${p.agentId === boundId ? '★ ' : ''}${p.displayName} (@${p.agentId}) · mode=${p.defaultMode} · model=${modelTag} · ${srcTag}${warn}`
            })
            return { kind: 'success', text: [header, ...rows].join('\n') }
          }

          if (trimmed.startsWith('use ')) {
            const targetId = trimmed.slice(4).trim()
            try {
              // `/agent use` binds ONLY the current blank session without mutating the global default active agent (P3)
              const res = await bindSessionToAgent(agent.session, targetId)
              return {
                kind: 'success',
                text: cmdText(
                  `Bound current blank session to agent "@${res.agentId}" (preset: ${res.presetId ?? 'unchanged'}). Global default active agent remains "@${store.getActiveAgentId()}".`,
                  `已将当前空白会话绑定至角色 "@${res.agentId}"（模式预设：${res.presetId ?? '保持不变'}）；全局新窗默认角色仍为 "@${store.getActiveAgentId()}"。`,
                ),
              }
            } catch (err) {
              if (err instanceof AgentSessionLockedError) {
                return {
                  kind: 'error',
                  text: cmdText(
                    `Session has already started (bound to "@${boundId}"). Open a new session to talk with "@${targetId}".`,
                    `当前对话已开始（绑定为 "@${boundId}"），中途不可切换单聊角色；请新开对话与 "@${targetId}" 交流。`,
                  ),
                }
              }
              return {
                kind: 'error',
                text: err instanceof Error ? err.message : String(err),
              }
            }
          }

          if (trimmed.startsWith('active ') || trimmed.startsWith('default ')) {
            const targetId = trimmed.slice(trimmed.indexOf(' ') + 1).trim()
            try {
              const nextActive = service.setActiveAgentId(targetId)
              return {
                kind: 'success',
                text: cmdText(
                  `Set global default active agent for new sessions to "@${nextActive}".`,
                  `已将全局新窗默认角色设为 "@${nextActive}"。`,
                ),
              }
            } catch (err) {
              return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
            }
          }

          if (trimmed.startsWith('create ')) {
            const rest = trimmed.slice(7).trim()
            const sp = rest.indexOf(' ')
            if (sp === -1) {
              return {
                kind: 'error',
                text: 'Usage: /agent create <agentId> <displayName>',
              }
            }
            const idPart = rest.slice(0, sp).trim()
            const namePart = rest.slice(sp + 1).trim()
            try {
              const created = service.createProfile({
                agentId: idPart,
                displayName: namePart,
                defaultMode: 'chat',
                accentColor:
                  DEFAULT_ACCENT_PALETTE[store.listProfiles().length % DEFAULT_ACCENT_PALETTE.length],
              })
              return {
                kind: 'success',
                text: cmdText(
                  `Created agent profile "${created.displayName}" (@${created.agentId}) at ${store.managedSoulPathFor(created.agentId)}.`,
                  `已创建角色档案 "${created.displayName}" (@${created.agentId})，托管人设位于 ${store.managedSoulPathFor(created.agentId)}。`,
                ),
              }
            } catch (err) {
              return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
            }
          }

          if (trimmed.startsWith('link ')) {
            const rest = trimmed.slice(5).trim()
            const sp = rest.indexOf(' ')
            if (sp === -1) {
              return { kind: 'error', text: 'Usage: /agent link <agentId> <absolutePath.md>' }
            }
            const idPart = rest.slice(0, sp).trim()
            const pathPart = rest.slice(sp + 1).trim().replace(/^["']|["']$/g, '')
            try {
              const linked = service.linkExternalPersona(idPart, pathPart)
              return {
                kind: 'success',
                text: cmdText(
                  `Linked @${linked.agentId} to external Markdown "${linked.status.targetFilePath}" (${String(linked.status.charCount)} chars, status=${linked.status.state}).`,
                  `已将 @${linked.agentId} 关联至外部人设文件 "${linked.status.targetFilePath}"（共 ${String(linked.status.charCount)} 字符，状态=${linked.status.state}）。`,
                ),
              }
            } catch (err) {
              return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
            }
          }

          if (trimmed.startsWith('unlink ')) {
            const idPart = trimmed.slice(7).trim()
            try {
              const unlinked = service.unlinkExternalPersona(idPart, true)
              return {
                kind: 'success',
                text: cmdText(
                  `Switched @${unlinked.agentId} back to managed SOUL.md (${unlinked.status.targetFilePath}).`,
                  `已将 @${unlinked.agentId} 切回内部托管 SOUL.md（${unlinked.status.targetFilePath}）。`,
                ),
              }
            } catch (err) {
              return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
            }
          }

          if (trimmed.startsWith('model ')) {
            const rest = trimmed.slice(6).trim()
            const sp = rest.indexOf(' ')
            if (sp === -1) {
              return {
                kind: 'error',
                text: 'Usage: /agent model <agentId> <provider>/<model> | clear',
              }
            }
            const idPart = rest.slice(0, sp).trim()
            const spec = rest.slice(sp + 1).trim()
            try {
              if (spec === 'clear' || spec === 'auto') {
                service.updateProfile(idPart, { primaryModel: null })
                return {
                  kind: 'success',
                  text: cmdText(
                    `Cleared primaryModel for @${idPart} (follows deployment default).`,
                    `已清空 @${idPart} 的专属主模型（跟随全局默认）。`,
                  ),
                }
              }
              const slash = spec.indexOf('/')
              if (slash <= 0 || slash === spec.length - 1) {
                return {
                  kind: 'error',
                  text: 'Expected <provider>/<model> (e.g., gemini/gemini-2.5-pro) or "clear".',
                }
              }
              const provider = spec.slice(0, slash).trim()
              const model = spec.slice(slash + 1).trim()
              service.updateProfile(idPart, { primaryModel: { provider, model } })
              if (!locked && idPart === boundId) {
                const updated = store.getProfile(idPart)
                if (updated) applyPrimaryModelToBlankAgent(agent, updated)
              }
              return {
                kind: 'success',
                text: cmdText(
                  `Set primaryModel for @${idPart} -> ${provider}/${model}.`,
                  `已将 @${idPart} 的默认主模型设为 ${provider}/${model}。`,
                ),
              }
            } catch (err) {
              return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
            }
          }

          return {
            kind: 'error',
            text: `Unknown /agent subcommand (session=${sid}). Supported: list, use <id>, active <id>, create <id> <name>, link <id> <path.md>, unlink <id>, model <id> <provider>/<model>|clear.`,
          }
        },
      }),
    )

    child.effect(() =>
      child.commands.register({
        definitionId:
          '@apsis-ai/agent-profile:mode' as NonNullable<CommandDefinition['definitionId']>,
        name: 'mode',
        description: cmdText(
          'Select blank-session mode (chat|task|creator), or handoff an active chat into a linked Task Mode session (/mode task [note])',
          '开聊前切换会话模式 (chat|task|creator)，或在对话窗聊出任务后一键带摘要新开任务窗 (/mode task [说明])',
        ),
        input: {
          hint: '[status | chat | task [handoff note] | creator | <customPresetId>]',
        },
        async handler({ agent, rawInput }) {
          const trimmed = rawInput.trim()
          const sid = String(agent.session.id).replace(/^s_/, '')
          const locked = hasSessionStarted(agent.session)
          const currentPreset = resolvePresetForSession(agent.session, agent)
          const currentKind = classifyPresetModeKind(currentPreset)
          const boundId = resolveAgentIdForSession(agent.session)

          if (!trimmed || trimmed === 'status') {
            const handoff = getTaskHandoffForSession(agent.session)
            const handoffSuffix = handoff
              ? cmdText(
                  ` | Handoff from chat session ${handoff.fromSessionId.slice(0, 8)}`,
                  ` | 承接自对话窗 ${handoff.fromSessionId.slice(0, 8)}`,
                )
              : ''
            return {
              kind: 'success',
              text: cmdText(
                `[Apsis Mode · agent=@${boundId} · preset=${currentPreset ?? 'default'} (${currentKind}) · ${locked ? 'locked' : 'blank'}]${handoffSuffix}`,
                `[Apsis 会话模式 · 角色=@${boundId} · 预设=${currentPreset ?? '默认'} (${currentKind}) · ${locked ? '已锁定' : '未开聊'}]${handoffSuffix}`,
              ),
            }
          }

          const sp = trimmed.indexOf(' ')
          const modeToken = sp === -1 ? trimmed : trimmed.slice(0, sp).trim()
          const extraNote = sp === -1 ? undefined : trimmed.slice(sp + 1).trim() || undefined

          if (!locked) {
            try {
              const res = await selectSessionMode(agent.session, modeToken)
              return {
                kind: 'success',
                text: cmdText(
                  `Session mode set to "${res.presetId}" (${res.modeKind}); locks automatically once the first message is sent.`,
                  `当前空白会话模式已切换为 "${res.presetId}"（${res.modeKind}），发送首条消息后自动锁定。`,
                ),
              }
            } catch (err) {
              return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
            }
          }

          // Session has already started! Provide zero-friction soft bridges:
          const targetPreset = normalizeModeToPresetId(modeToken)
          if (currentKind === 'chat' && targetPreset === 'apsis-task') {
            try {
              const handoffRes = await handoffToTaskSession({
                fromSessionId: sid,
                ...(extraNote ? { note: extraNote } : {}),
              })
              return {
                kind: 'success',
                text: cmdText(
                  `Created linked Task Mode session "${handoffRes.taskSessionId}" for @${handoffRes.agentId} (cwd: ${handoffRes.cwd}) pre-seeded with discussion summary:\n${handoffRes.summary}`,
                  `已为 @${handoffRes.agentId} 一键创建关联任务窗 "${handoffRes.taskSessionId}"（工作目录：${handoffRes.cwd}），首轮将自动附带本次讨论摘要：\n${handoffRes.summary}`,
                ),
              }
            } catch (err) {
              return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
            }
          }

          if ((currentKind === 'task' || currentPreset === 'apsis') && targetPreset === 'apsis-chat') {
            return {
              kind: 'error',
              text: cmdText(
                `This Task Mode session has already started (mutating the tool catalog mid-session breaks KV Cache and thinking signatures). Tip: run "/plan" right here to discuss read-only without breaking cache, or open a new Chat Mode session.`,
                `当前任务窗已开聊（中途增删工具表会击穿整段 KV Cache 并使思考签名失效）。小贴士：可直接输入 "/plan" 进入零破缓存的只聊不改文件状态，或新开一个纯对话窗。`,
              ),
            }
          }

          return {
            kind: 'error',
            text: cmdText(
              `Session mode "${currentPreset ?? 'default'}" is locked after the first message. Please open a new session to use "${targetPreset}".`,
              `会话首句发出后模式已锁定为 "${currentPreset ?? '默认'}"；请新开会话以使用 "${targetPreset}"。`,
            ),
          }
        },
      }),
    )
  })

  // Mount `/api/apsis/agents/snapshot` & `POST /api/apsis/agents/actions` HTTP bridge
  ctx.inject(['webServer'], child => {
    const dispatchClientAction = async (payload: AgentProfileClientActionRequest): Promise<unknown> => {
      switch (payload.action) {
        case 'list_profiles':
          return {
            activeAgentId: store.getActiveAgentId(),
            defaultAgentId: store.getDefaultAgentId(),
            profiles: store.listProfileSummaries(),
          }
        case 'get_profile': {
          const profile = store.requireProfile(payload.agentId)
          const persona = payload.includePersonaContent
            ? store.readPersonaForEditor(profile.agentId)
            : store.readPersonaPrompt(profile.agentId)
          return {
            profile: { ...profile, personaStatus: persona.status },
            ...(payload.includePersonaContent ? { personaContent: persona.content } : {}),
          }
        }
        case 'create_profile':
          return service.createProfile(payload.input)
        case 'update_profile':
          return service.updateProfile(payload.agentId, payload.patch)
        case 'preflight_delete_profile':
          return service.preflightDeleteProfile(
            payload.agentId,
            payload.purgeMemory === undefined ? undefined : { purgeMemory: payload.purgeMemory },
          )
        case 'delete_profile':
          return service.deleteProfileAsync(payload.agentId, {
            ...(payload.purgeMemory === undefined ? {} : { purgeMemory: payload.purgeMemory }),
            ...(payload.expectedUpdatedAt ? { expectedUpdatedAt: payload.expectedUpdatedAt } : {}),
          })
        case 'list_orphan_agents':
          return service.listOrphanAgents({ forceRefresh: true })
        case 'restore_orphan_agent':
          return service.restoreOrphanAgent(payload.agentId)
        case 'purge_orphan_agent':
          return service.purgeOrphanAgent(payload.agentId)
        case 'set_active_agent':
          return { activeAgentId: service.setActiveAgentId(payload.agentId) }
        case 'reorder_profiles':
          return service.reorderProfiles(
            payload.agentIds,
            payload.expectedOrder !== undefined
              ? { expectedOrder: payload.expectedOrder }
              : undefined,
          )
        case 'write_managed_persona':
          return service.writeManagedPersona(
            payload.agentId,
            payload.content,
            payload.expectedBaseSha256 !== undefined
              ? { expectedBaseSha256: payload.expectedBaseSha256 }
              : undefined,
          )
        case 'link_external_persona':
          return service.linkExternalPersona(payload.agentId, payload.filePath)
        case 'unlink_external_persona':
          return service.unlinkExternalPersona(
            payload.agentId,
            payload.copyCachedToManaged ?? true,
          )
        case 'refresh_external_persona':
          return service.refreshExternalPersona(payload.agentId)
        case 'list_persona_versions':
          return service.listPersonaVersions(payload.agentId)
        case 'get_persona_version':
          return service.getPersonaVersion(payload.agentId, payload.versionId)
        case 'rollback_persona_version':
          return service.rollbackPersonaVersion(payload.agentId, payload.versionId)
        case 'bind_session':
          return bindSessionToAgent(payload.sessionId, payload.agentId, {
            ...(payload.preservePreset === undefined
              ? {}
              : { preservePreset: payload.preservePreset }),
          })
        case 'select_session_mode':
          return selectSessionMode(payload.sessionId, payload.mode)
        case 'start_first_chat': {
          // The visible workspace can be empty while other workspaces have cold history.
          // Check the whole corpus once, on explicit first connection only. Fail closed
          // for unavailable history, imported/forked sessions and explicit presets.
          const query = ctx.get('sessionQuery')
          if (!query?.listSessions) return false
          const records = await query.listSessions()
          const session = lookupLiveSession(payload.sessionId)
          if (
            !session || records.length !== 1 || !records[0]?.live ||
            records[0].header.id !== session.id || session.header.parentSession || session.header.isSeeded ||
            session.header.origin === 'subagent' || isSharedGroupSession(session) ||
            hasSessionStarted(session) || sessionHasPriorConversationHistory(session) ||
            session.snapshotEvents().some(ev => ev.type === 'agent-preset/selected')
          ) return false
          const preset = resolvePresetForSession(session, lookupLiveAgent(session))
          if (preset && preset !== 'apsis-task' && preset !== 'apsis-chat') return false
          const mode = await selectSessionMode(session, 'chat', false)
          return mode.modeKind === 'chat'
        }
        case 'handoff_to_task':
          return handoffToTaskSession({
            fromSessionId: payload.fromSessionId,
            ...(payload.summary ? { summary: payload.summary } : {}),
            ...(payload.note ? { note: payload.note } : {}),
            ...(payload.cwd ? { cwd: payload.cwd } : {}),
          })
        case 'retry_balance_turn': {
          const sid = payload.sessionId.trim().replace(/^s_/, '')
          const agent = await resolveOrResumeLiveAgent(payload.sessionId, sid)
          if (!isForegroundAgent(agent) || isSharedGroupSession(agent.session)) {
            throw new AgentProfileError('Single-chat session required.', 'APSIS_AGENT_BAD_REQUEST', 400)
          }
          return agent.runMaintenance(async () => {
            const events = readSessionEventsSafe(agent.session)
            const marker = events.reduce<ReturnType<typeof applyBalanceEvent>>(applyBalanceEvent, null)
            const surface = new Set(resolveActiveSurfaceNodes(agent.session, events))
            const prompt = events.findLast(e =>
              e.type === 'user/message' && e.data.source.kind === 'user' && surface.has(e.seq),
            )
            if (!Number.isSafeInteger(payload.endSeq) || marker?.endSeq !== payload.endSeq ||
                !isOrdinaryUserSurfaceEvent(prompt) || Number(prompt.seq) >= payload.endSeq) {
              throw new AgentProfileError('The failed turn is no longer current.', 'APSIS_AGENT_CONFLICT', 409)
            }
            if (agent.inbox.nextTurn.length || agent.inbox.nextStep.some(m => m.source.kind === 'user')) {
              throw new AgentProfileError('Queued input is waiting to run.', 'APSIS_AGENT_SESSION_BUSY', 409)
            }
            // Wake the model over the existing surface. Never edit, duplicate or
            // flatten the question, attachments or previously completed tool calls.
            const start = events.findLastIndex(e => e.type === 'turn/start')
            const hasOutput = start === -1 || events.slice(start).some(e =>
              e.type === 'assistant/message' || e.type.startsWith('tool/') ||
              (e.type === 'step/start' && e.data.step > 1),
            )
            agent.followup(createUserMessage({
              content: [],
              source: {
                kind: REGENERATE_SENTINEL_SOURCE_KIND, sessionId: sid, token: randomUUID(),
                ...(hasOutput ? {} : { retryEmptyTurn: marker.turn }),
              },
            }))
            return true
          })
        }
        case 'regenerate_last_turn':
          return regenerateLastTurn(payload.sessionId)
        case 'edit_user_prompt':
          return editUserPrompt(payload.sessionId, {
            text: payload.text,
            ...(payload.targetSeq === undefined ? {} : { targetSeq: payload.targetSeq }),
            ...(payload.targetMessageId === undefined
              ? {}
              : { targetMessageId: payload.targetMessageId }),
            ...(payload.expectedCurrentSeq === undefined
              ? {}
              : { expectedCurrentSeq: payload.expectedCurrentSeq }),
            ...(payload.forceFork === undefined ? {} : { forceFork: payload.forceFork }),
          })
        case 'list_turn_versions':
          return listTurnVersions(payload.sessionId)
        case 'activate_turn_version':
          return activateTurnVersion(payload.sessionId, {
            targetVersion: payload.targetVersion,
          })
        case 'list_user_personas':
          return {
            activeUserPersonaId: store.getActiveUserPersonaId(),
            userPersonas: store.listUserPersonas(),
          }
        case 'create_user_persona':
          return service.createUserPersona(payload.input)
        case 'update_user_persona':
          return service.updateUserPersona(payload.personaId, payload.patch)
        case 'delete_user_persona':
          return service.deleteUserPersona(payload.personaId)
        case 'set_active_user_persona': {
          if (payload.personaId !== null && typeof payload.personaId !== 'string') {
            throw new AgentProfileError(
              'personaId must be a string or null.',
              'APSIS_AGENT_BAD_REQUEST',
              400,
            )
          }
          return { activeUserPersonaId: service.setActiveUserPersona(payload.personaId) }
        }
        default: {
          const unknownAction = String((payload as { action?: unknown }).action)
          throw new AgentProfileError(
            `Unsupported agent profile action "${unknownAction}"`,
            'APSIS_AGENT_BAD_REQUEST',
            400,
          )
        }
      }
    }

    child.effect(() => {
      webBridge = mountAgentProfileWebRoutes(
        child.webServer,
        buildSnapshot,
        req => {
          const conn = (
            child as unknown as { get(k: 'connection'): HostConnectionAuthLike | undefined }
          ).get('connection')
          return resolveConnectionRequestRejection(conn, req, 503)
        },
        dispatchClientAction,
        {
          uploadAvatar: input => service.uploadAvatar(input),
          readAvatar: (agentId, filename) => store.readLocalAvatar(agentId, filename),
          isActiveAvatar: (agentId, filename) => store.isActiveLocalAvatar(agentId, filename),
        },
        {
          uploadUserAvatar: input => service.uploadUserAvatar(input),
          readUserAvatar: (personaId, filename) => store.readLocalUserAvatar(personaId, filename),
          isActiveUserAvatar: (personaId, filename) =>
            store.isActiveUserPersonaAvatar(personaId, filename),
        },
      )
      return () => {
        webBridge?.dispose()
        webBridge = undefined
      }
    })
  })
}

export default {
  name,
  Config,
  apply,
}
export {
  AGENT_PROFILE_ACTIONS_PATH,
  AGENT_PROFILE_AVATARS_PATH,
  AGENT_PROFILE_SNAPSHOT_PATH,
  AGENT_PROFILE_USER_AVATARS_PATH,
  validateDefaultWorkspacePath,
  validateExternalPersonaFilePath,
}
