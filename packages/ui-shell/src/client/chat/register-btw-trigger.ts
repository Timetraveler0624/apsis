import { createElement, type ComponentType, type ReactElement } from 'react'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import {
  captureBtwHostFocusToken,
  captureBtwSelectionToken,
  commitBtwSelectionIfCurrent,
  isUnpromotedBtwBranchSession,
  normalizeApsisSessionId,
  readApsisClients,
  type ApsisBtwClientLike,
  type ApsisGroupChatSnapshotLike,
  type ApsisMemorySnapshotLike,
  type ApsisServiceLookupLike,
} from './apsis-stores.js'

// ---------------------------------------------------------------------------
// Defensive DSH `ui-input-trigger` service contracts (zero runtime coupling)
// ---------------------------------------------------------------------------

export interface InputTriggerSessionProjectionLike {
  readonly sessionId: string
  readonly blank?: boolean
  readonly running?: boolean
}

export interface InputTriggerIconPropsLike {
  readonly size?: number
}

export interface InputTriggerCandidateLike {
  readonly name: string
  readonly label?: string
  readonly description?: string
  readonly hint?: string
  readonly icon?: string | ComponentType<InputTriggerIconPropsLike>
  readonly section?: string
}

export function ApsisBtwCommandIcon({ size = 14 }: InputTriggerIconPropsLike): ReactElement {
  return createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.45,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    },
    createElement('path', { d: 'M4 3v5a3 3 0 0 0 3 3h6' }),
    createElement('path', { d: 'M10.5 8.5 13 11l-2.5 2.5' }),
  )
}

export interface InputTriggerCandidateRequestLike {
  readonly query: string
  readonly position: 'leading' | 'inline' | string
  readonly signal?: AbortSignal
}

export interface InputTriggerSubmitOutcomeLike {
  readonly kind: 'success' | 'error'
  readonly text?: string
}

export interface InputTriggerCommandClaimLike {
  readonly name: string
  readonly token: string
  readonly hint?: string
  readonly attachments?: boolean
  submit(
    args: string,
    actx?: unknown,
    attachments?: readonly unknown[],
  ): Promise<InputTriggerSubmitOutcomeLike>
}

export interface InputTriggerPickLike {
  readonly candidate: InputTriggerCandidateLike
  readonly session: InputTriggerSessionProjectionLike
  readonly span?: unknown
}

export type InputTriggerPickOutcomeLike =
  | undefined
  | 'handled'
  | { readonly claim: InputTriggerCommandClaimLike }

export interface InputTriggerSourceLike {
  readonly trigger: string
  readonly name: string
  readonly order?: number
  readonly showGroupTitle?: boolean
  candidates(
    session: InputTriggerSessionProjectionLike,
    req: InputTriggerCandidateRequestLike,
  ): Promise<readonly InputTriggerCandidateLike[]>
  onPick(pick: InputTriggerPickLike): InputTriggerPickOutcomeLike | { readonly text: string }
  matchSpace?(session: InputTriggerSessionProjectionLike, token: string): InputTriggerPickOutcomeLike
  matchEnter?(
    session: InputTriggerSessionProjectionLike,
    line: string,
    signal: AbortSignal,
    envelope?: { readonly attachments?: number },
  ): Promise<InputTriggerPickOutcomeLike>
  matchClaim?(
    session: InputTriggerSessionProjectionLike,
    token: string,
    signal: AbortSignal,
  ): Promise<InputTriggerCommandClaimLike | undefined>
}

export interface InputTriggersServiceLike {
  registerSource(source: InputTriggerSourceLike): () => void
}

export interface BtwInputTriggerContextLike extends ApsisServiceLookupLike {
  inject?(
    deps: readonly string[],
    callback: (scope: BtwInputTriggerContextLike & { effect?(fn: () => () => void, label?: string): void }) => void,
  ): (() => void) | { dispose(): void } | void
}

export interface RegisterBtwInputTriggerOptions {
  readonly resolveT?: () => ShellTranslate
  readonly getBtwClient?: () => ApsisBtwClientLike | undefined
  readonly isSessionBlank?: (sessionId: string) => boolean
  readonly onBranchCreated?: (parentSessionId: string, branchSessionId: string) => void
}

interface HostSessionsLookupLike {
  readonly list?: {
    getSnapshot?(): {
      readonly byId?: Readonly<Record<string, { readonly id?: string; readonly blank?: boolean } | undefined>>
    }
  }
}

/**
 * Resolves live blank-session status from DSH's `sessions.list` store so `/btw`
 * uses the exact same blank-session truth as the shell (DSH rc.3's `ui-input-trigger`
 * session projection omits `blank`).
 */
export function readLiveSessionBlank(
  ctx: ApsisServiceLookupLike | null | undefined,
  sessionId: string | undefined | null,
): boolean {
  const trimmed = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!trimmed) return true
  if (!ctx || typeof ctx.get !== 'function') return false
  try {
    const sessionsSvc = ctx.get('sessions') as HostSessionsLookupLike | undefined
    const byId = sessionsSvc?.list?.getSnapshot?.()?.byId
    if (!byId || typeof byId !== 'object') return false
    const direct = byId[trimmed]
    if (direct && typeof direct.blank === 'boolean') return direct.blank
    const norm = normalizeApsisSessionId(trimmed)
    if (!norm) return false
    for (const entry of Object.values(byId)) {
      if (!entry) continue
      if (normalizeApsisSessionId(entry.id) === norm && typeof entry.blank === 'boolean') {
        return entry.blank
      }
    }
  } catch {
    // Ignore uninjected service errors.
  }
  return false
}

const BTW_COMMAND_NAME = 'btw'
const BTW_COMMAND_TOKEN = '/btw '
const BTW_ENTER_RE = /^\/btw(?:\s+([\s\S]*))?$/iu

function matchesBtwQuery(query: string, label: string): boolean {
  const q = query.trim().toLowerCase()
  if (q === '') return true
  if (BTW_COMMAND_NAME.includes(q)) return true
  if (label.toLowerCase().includes(q)) return true
  if ('side'.includes(q) || '旁路'.includes(q)) return true
  return false
}

/**
 * Builds the pure `InputTriggerSource` for `/btw <question>`.
 * Fires via DSH's client-side `ui-input-trigger` pipeline — works immediately even
 * while the main parent session is `running === true` with ZERO events written to
 * the parent session log.
 */
export function readLiveSessionSubagent(
  ctx: ApsisServiceLookupLike | null | undefined,
  sessionId: string | undefined | null,
): boolean {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!sid || !ctx || typeof ctx.get !== 'function') return false
  try {
    const sessionsSvc = ctx.get('sessions') as
      | {
          list?: {
            getSnapshot?():
              | {
                  readonly byId?: Readonly<
                    Record<
                      string,
                      | {
                          readonly id?: string
                          readonly origin?: string
                          readonly meta?: { readonly origin?: string }
                        }
                      | undefined
                    >
                  >
                }
              | readonly Record<string, unknown>[]
          }
          binding?(id: string): {
            readonly header?: { readonly origin?: string }
            readonly session?: { readonly header?: { readonly origin?: string } }
          } | undefined
        }
      | undefined
    const binding = sessionsSvc?.binding?.(sid)
    if (binding?.header?.origin === 'subagent' || binding?.session?.header?.origin === 'subagent') {
      return true
    }
    const snap = sessionsSvc?.list?.getSnapshot?.()
    const norm = normalizeApsisSessionId(sid)
    if (snap && !Array.isArray(snap) && 'byId' in snap && snap.byId && typeof snap.byId === 'object') {
      const byId = snap.byId
      const direct = byId[sid]
      if (direct && (direct.origin === 'subagent' || direct.meta?.origin === 'subagent')) {
        return true
      }
      if (norm) {
        for (const entry of Object.values(byId)) {
          if (!entry) continue
          if (
            normalizeApsisSessionId(entry.id) === norm &&
            (entry.origin === 'subagent' || entry.meta?.origin === 'subagent')
          ) {
            return true
          }
        }
      }
    } else if (Array.isArray(snap)) {
      const matched = snap.find(
        item =>
          item &&
          (item.id === sid ||
            item.sessionId === sid ||
            (norm && normalizeApsisSessionId(String(item.id ?? item.sessionId ?? '')) === norm)),
      )
      if (matched) {
        if (matched.origin === 'subagent') return true
        const meta = matched.meta as { readonly origin?: string } | undefined
        if (meta?.origin === 'subagent') return true
      }
    }
  } catch {
    // Ignore transient lookup failures
  }
  return false
}

export type BtwSessionEligibilityReason = 'ok' | 'blank' | 'subagent' | 'group'

export interface BtwSessionEligibility {
  readonly eligible: boolean
  readonly reason: BtwSessionEligibilityReason
}

/**
 * Checks whether `sessionId` is a shared Lounge group chat session across live stores
 * (`apsisGroupChat`, `apsisMemory.groupSessionIds`, and `sessions.binding(id)`).
 */
export function readLiveSessionGroupChat(
  ctx: ApsisServiceLookupLike | null | undefined,
  sessionId: string | undefined | null,
  overrides?: {
    readonly groupChatSnapshot?: ApsisGroupChatSnapshotLike | null
    readonly memorySnapshot?: ApsisMemorySnapshotLike | null
  },
): boolean {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!sid) return false
  const clients = ctx ? readApsisClients(ctx) : undefined
  const groupSnap =
    overrides?.groupChatSnapshot !== undefined
      ? overrides.groupChatSnapshot
      : clients?.groupChat?.store?.getSnapshot?.()
  const norm = normalizeApsisSessionId(sid)
  if (groupSnap?.groups && Array.isArray(groupSnap.groups)) {
    for (const grp of groupSnap.groups) {
      if (grp?.sessionId === sid || (norm && normalizeApsisSessionId(grp?.sessionId) === norm)) {
        return true
      }
    }
  }
  const memSnap =
    overrides?.memorySnapshot !== undefined
      ? overrides.memorySnapshot
      : clients?.memory?.store?.getSnapshot?.()
  if (memSnap?.groupSessionIds && Array.isArray(memSnap.groupSessionIds)) {
    for (const gid of memSnap.groupSessionIds) {
      if (gid === sid || (norm && normalizeApsisSessionId(gid) === norm)) {
        return true
      }
    }
  }
  if (memSnap?.sessionModeReasons && typeof memSnap.sessionModeReasons === 'object') {
    const reason =
      memSnap.sessionModeReasons[sid] ?? (norm ? memSnap.sessionModeReasons[norm] : undefined)
    if (reason === 'group') return true
  }
  return false
}

/**
 * Unified `/btw` session eligibility check shared by BOTH the main composer `/` trigger
 * and the docked right-sidebar `/btw` tab (`UX4-P2-08`), matching `@apsis-ai/btw`'s backend
 * parent guards (`btw/src/fork.ts:982-996`): rejects subagent, shared group chat, and blank sessions.
 */
export function resolveBtwSessionEligibility(
  ctx: ApsisServiceLookupLike | null | undefined,
  sessionId: string | undefined | null,
  overrides?: {
    readonly blank?: boolean
    readonly groupChatSnapshot?: ApsisGroupChatSnapshotLike | null
    readonly memorySnapshot?: ApsisMemorySnapshotLike | null
  },
): BtwSessionEligibility {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!sid) return { eligible: false, reason: 'blank' }
  if (readLiveSessionSubagent(ctx, sid)) {
    return { eligible: false, reason: 'subagent' }
  }
  if (readLiveSessionGroupChat(ctx, sid, overrides)) {
    return { eligible: false, reason: 'group' }
  }
  const isBlank =
    typeof overrides?.blank === 'boolean' ? overrides.blank : readLiveSessionBlank(ctx, sid)
  if (isBlank) {
    return { eligible: false, reason: 'blank' }
  }
  return { eligible: true, reason: 'ok' }
}

export function createBtwInputTriggerSource(
  options: {
    readonly getT: () => ShellTranslate
    readonly getBtwClient: () => ApsisBtwClientLike | undefined
    readonly isSessionBlank?: (sessionId: string) => boolean
    readonly isSessionSubagent?: (sessionId: string) => boolean
    readonly isSessionGroup?: (sessionId: string) => boolean
    readonly isSessionBtwBranch?: (sessionId: string) => boolean
    readonly onBranchCreated?: (parentSessionId: string, branchSessionId: string) => void
  },
): InputTriggerSourceLike {
  const isBtwBranch = (sessionId: string): boolean => {
    if (!sessionId) return false
    if (options.isSessionBtwBranch) return Boolean(options.isSessionBtwBranch(sessionId))
    const btwSnap = options.getBtwClient()?.store?.getSnapshot?.()
    return isUnpromotedBtwBranchSession(btwSnap, sessionId)
  }

  const isBlankSession = (session: InputTriggerSessionProjectionLike): boolean => {
    const sid = typeof session?.sessionId === 'string' ? session.sessionId.trim() : ''
    if (!sid) return true
    if (session.blank === true) return true
    return Boolean(options.isSessionBlank?.(sid))
  }

  const isDisallowedSession = (session: InputTriggerSessionProjectionLike): boolean => {
    if (isBlankSession(session)) return true
    const sid = typeof session?.sessionId === 'string' ? session.sessionId.trim() : ''
    if (!sid) return true
    return Boolean(
      options.isSessionSubagent?.(sid) ||
        options.isSessionGroup?.(sid) ||
        isBtwBranch(sid),
    )
  }

  const buildClaim = (session: InputTriggerSessionProjectionLike): InputTriggerCommandClaimLike => {
    const t = options.getT()
    return {
      name: BTW_COMMAND_NAME,
      token: BTW_COMMAND_TOKEN,
      hint: t('btw.command.hint'),
      submit: async (args: string): Promise<InputTriggerSubmitOutcomeLike> => {
        const currentT = options.getT()
        const sid = typeof session?.sessionId === 'string' ? session.sessionId.trim() : ''
        if (sid && options.isSessionSubagent?.(sid)) {
          return { kind: 'error', text: currentT('btw.card.subagentDisabled') }
        }
        if (sid && options.isSessionGroup?.(sid)) {
          return { kind: 'error', text: currentT('btw.card.groupDisabled') }
        }
        if (sid && isBtwBranch(sid)) {
          return { kind: 'error', text: currentT('btw.card.nestedBtwDisabled') }
        }
        if (isBlankSession(session)) {
          return { kind: 'error', text: currentT('btw.command.blankSession') }
        }
        const question = args.trim()
        if (!question) {
          return { kind: 'error', text: currentT('btw.command.emptyQuestion') }
        }
        const btwClient = options.getBtwClient()
        if (!btwClient || typeof btwClient.create !== 'function') {
          return { kind: 'error', text: currentT('btw.command.desc') }
        }
        const commitToken = captureBtwSelectionToken(session.sessionId)
        const focusToken = captureBtwHostFocusToken(session.sessionId)
        try {
          const result = await btwClient.create(session.sessionId, question)
          const branchSessionId = result?.branch?.sessionId
          commitBtwSelectionIfCurrent(session.sessionId, commitToken, {
            open: true,
            ...(branchSessionId ? { activeBranchSessionId: branchSessionId } : {}),
            composingNew: false,
            openHostTab: true,
            expectedFocusToken: focusToken,
          })
          if (branchSessionId) {
            options.onBranchCreated?.(session.sessionId, branchSessionId)
          }
          return { kind: 'success' }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          return { kind: 'error', text: msg }
        }
      },
    }
  }

  return {
    trigger: '/',
    name: 'apsis-btw',
    order: 0.5,
    showGroupTitle: false,

    async candidates(session, req) {
      if (req.position !== 'leading') return []
      if (isDisallowedSession(session)) return []
      const btwClient = options.getBtwClient()
      if (!btwClient) return []
      const t = options.getT()
      const label = t('btw.command.label')
      if (!matchesBtwQuery(req.query, label)) return []
      return [
        {
          name: BTW_COMMAND_NAME,
          label,
          description: t('btw.command.desc'),
          hint: t('btw.command.hint'),
          icon: ApsisBtwCommandIcon,
        },
      ]
    },

    onPick(pick) {
      if (pick.candidate.name !== BTW_COMMAND_NAME) return undefined
      if (isDisallowedSession(pick.session)) return undefined
      return { claim: buildClaim(pick.session) }
    },

    matchSpace(session, token) {
      if (token.trim().toLowerCase() !== '/btw') return undefined
      if (isDisallowedSession(session)) return undefined
      if (!options.getBtwClient()) return undefined
      return { claim: buildClaim(session) }
    },

    async matchClaim(session, token) {
      if (token.trim().toLowerCase() !== '/btw') return undefined
      if (isDisallowedSession(session)) return undefined
      if (!options.getBtwClient()) return undefined
      return buildClaim(session)
    },

    async matchEnter(session, line) {
      const match = BTW_ENTER_RE.exec(line.trim())
      if (!match) return undefined
      const t = options.getT()
      if (options.isSessionSubagent?.(session.sessionId)) {
        throw new Error(t('btw.card.subagentDisabled'))
      }
      if (options.isSessionGroup?.(session.sessionId)) {
        throw new Error(t('btw.card.groupDisabled'))
      }
      if (isBtwBranch(session.sessionId)) {
        throw new Error(t('btw.card.nestedBtwDisabled'))
      }
      if (isBlankSession(session)) {
        throw new Error(t('btw.command.blankSession'))
      }
      const btwClient = options.getBtwClient()
      if (!btwClient) {
        return undefined
      }
      const question = (match[1] ?? '').trim()
      if (!question) {
        throw new Error(t('btw.command.emptyQuestion'))
      }
      return { claim: buildClaim(session) }
    },
  }
}

/**
 * Registers the `/btw` composer input trigger cleanly on DSH `ctx.inputTriggers`,
 * waiting dynamically if `ui-input-trigger` mounts after `ui-shell`, and returning
 * an idempotent disposer for zero-residue teardown.
 */
export function registerBtwInputTrigger(
  ctx: BtwInputTriggerContextLike,
  options: RegisterBtwInputTriggerOptions = {},
): () => void {
  const fallbackT = createShellTranslator()
  const getT = options.resolveT ?? (() => fallbackT)
  const getBtwClient = options.getBtwClient ?? (() => readApsisClients(ctx).btw)
  const isSessionBlank =
    options.isSessionBlank ?? ((sessionId: string) => readLiveSessionBlank(ctx, sessionId))
  const isSessionSubagent = (sessionId: string) => readLiveSessionSubagent(ctx, sessionId)
  const isSessionGroup = (sessionId: string) => readLiveSessionGroupChat(ctx, sessionId)
  const isSessionBtwBranch = (sessionId: string) =>
    isUnpromotedBtwBranchSession(getBtwClient()?.store?.getSnapshot?.(), sessionId)

  const source = createBtwInputTriggerSource({
    getT,
    getBtwClient,
    isSessionBlank,
    isSessionSubagent,
    isSessionGroup,
    isSessionBtwBranch,
    onBranchCreated: options.onBranchCreated,
  })

  return registerShellInputSource(ctx, source)
}

export function registerShellInputSource(
  ctx: BtwInputTriggerContextLike,
  source: InputTriggerSourceLike,
): () => void {
  const bindOn = (targetCtx: BtwInputTriggerContextLike): (() => void) => {
    try {
      const svc =
        (targetCtx.get?.('inputTriggers') as InputTriggersServiceLike | undefined) ??
        ((targetCtx as { readonly inputTriggers?: InputTriggersServiceLike }).inputTriggers)
      if (svc && typeof svc.registerSource === 'function') {
        return svc.registerSource(source)
      }
    } catch {
      // Service unavailable in minimal/headless environments.
    }
    return () => {}
  }

  if (typeof ctx.inject === 'function') {
    let activeCleanup: (() => void) | null = null
    const scope = ctx.inject(['inputTriggers'], child => {
      if (typeof child.effect === 'function') {
        child.effect(() => {
          activeCleanup = bindOn(child)
          return () => {
            activeCleanup?.()
            activeCleanup = null
          }
        }, `apsis-ui-shell: ${source.name} input trigger`)
      } else {
        activeCleanup = bindOn(child)
      }
    })
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      activeCleanup?.()
      activeCleanup = null
      if (typeof scope === 'function') {
        scope()
      } else if (scope && typeof scope.dispose === 'function') {
        scope.dispose()
      }
    }
  }

  return bindOn(ctx)
}

/**
 * Legacy Phase 2/3 CLI slash commands whose functionality is fully covered by Apsis's
 * graphical shell (Partners & Memory page, Home/Header mode & memory controls, Lounge).
 * Hidden from the `/` dropdown menu while Apsis UI is active so the menu stays crisp and
 * concise, while direct typed execution (e.g. `/memory dream`, `/mode task`) and Native
 * DSH UI mode remain 100% intact.
 */
export const APSIS_HIDDEN_LEGACY_CLI_COMMANDS: ReadonlySet<string> = new Set([
  'agent',
  'group',
  'memory',
  'mode',
])

interface CommandUiMenuLike {
  candidates?(
    session: InputTriggerSessionProjectionLike,
    req: InputTriggerCandidateRequestLike,
  ): Promise<readonly InputTriggerCandidateLike[]> | readonly InputTriggerCandidateLike[]
}

export function filterHiddenLegacyCliCandidates(
  items: readonly InputTriggerCandidateLike[],
  hidden: ReadonlySet<string> = APSIS_HIDDEN_LEGACY_CLI_COMMANDS,
): readonly InputTriggerCandidateLike[] {
  let pendingSection: string | undefined
  const out: InputTriggerCandidateLike[] = []
  for (const item of items) {
    if (item.section !== undefined) {
      pendingSection = item.section
    }
    if (hidden.has(item.name)) continue
    if (item.section === undefined && pendingSection !== undefined) {
      out.push({ ...item, section: pendingSection })
      pendingSection = undefined
    } else {
      out.push(item)
      if (item.section !== undefined) pendingSection = undefined
    }
  }
  return out
}

/**
 * Temporarily hides legacy CLI slash commands (`agent`, `group`, `memory`, `mode`) from
 * `ctx.commandUi.candidates` while `@apsis-ai/ui-shell` is active, without touching
 * `commandUi.directory` or Enter/Space command dispatch. Restores the exact original
 * property descriptor on teardown / hot-switch back to Native DSH UI.
 */
export function installApsisLegacyCommandMenuFilter(
  ctx: BtwInputTriggerContextLike,
): () => void {
  const patchOn = (targetCtx: BtwInputTriggerContextLike): (() => void) => {
    try {
      const commandUi =
        (targetCtx.get?.('commandUi') as CommandUiMenuLike | undefined) ??
        ((targetCtx as { readonly commandUi?: CommandUiMenuLike }).commandUi)
      if (!commandUi || typeof commandUi.candidates !== 'function') return () => {}
      const hadOwn = Object.prototype.hasOwnProperty.call(commandUi, 'candidates')
      const originalDescriptor = hadOwn
        ? Object.getOwnPropertyDescriptor(commandUi, 'candidates')
        : undefined
      const original = commandUi.candidates
      const wrapped: NonNullable<CommandUiMenuLike['candidates']> = async function (
        this: CommandUiMenuLike,
        session,
        req,
      ) {
        const result = await original.call(this, session, req)
        if (!Array.isArray(result) || result.length === 0) return result
        return filterHiddenLegacyCliCandidates(result)
      }
      commandUi.candidates = wrapped
      let restored = false
      return () => {
        if (restored) return
        restored = true
        // Cordis Service proxies bind methods on every property read, so compare via the
        // own property descriptor rather than `commandUi.candidates !== wrapped`.
        const currentDescriptor = Object.getOwnPropertyDescriptor(commandUi, 'candidates')
        if (!currentDescriptor || currentDescriptor.value !== wrapped) return
        if (hadOwn && originalDescriptor) {
          Object.defineProperty(commandUi, 'candidates', originalDescriptor)
        } else {
          delete commandUi.candidates
        }
      }
    } catch {
      return () => {}
    }
  }

  if (typeof ctx.inject === 'function') {
    let activeCleanup: (() => void) | null = null
    const scope = ctx.inject(['commandUi'], child => {
      if (typeof child.effect === 'function') {
        child.effect(() => {
          activeCleanup = patchOn(child)
          return () => {
            activeCleanup?.()
            activeCleanup = null
          }
        }, 'apsis-ui-shell: legacy cli command menu filter')
      } else {
        activeCleanup = patchOn(child)
      }
    })
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      activeCleanup?.()
      activeCleanup = null
      if (typeof scope === 'function') {
        scope()
      } else if (scope && typeof scope.dispose === 'function') {
        scope.dispose()
      }
    }
  }

  return patchOn(ctx)
}
