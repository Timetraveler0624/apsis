import type { ReactNode } from 'react'
import { cleanupMetalFxStyleResidue } from '../fx/index.js'
import { APSIS_SHELL_LOCALE_NS, type ShellTranslate } from '../i18n.js'
import {
  createApsisStoreHooks,
  readApsisClients,
  type ApsisServiceLookupLike,
} from './apsis-stores.js'
import {
  createApsisComposerFxBridge,
  createApsisInputAttachSlot,
  type ComposerModelSetupGate,
} from './ComposerFxBridge.js'
import type { ApsisDraftStore } from '../navigation/draft-store.js'
import {
  createApsisHeaderAgentSlot,
  createApsisHeaderMemorySlot,
  createApsisHeaderUtilitiesSlot,
  type HeaderSlotFactoryDeps,
} from './HeaderWidgets.js'
import {
  createApsisSidebarBrandMarkSlot,
  createApsisSidebarBrandNameSlot,
} from './HeroBrand.js'
import {
  createApsisWindowSillBrandMarkSlot,
  createApsisWindowSillHeroOptionsSlot,
} from '../home/index.js'
import { createApsisContextNodeSlot } from './MemoryRecallNode.js'
import { createApsisTurnProcessSlot } from './TurnProcessNode.js'
import { createApsisTurnTriggerNodeSlot } from './TriggerWakeNode.js'
import {
  createApsisHistoryLookupToolViewSlot,
  SESSION_HISTORY_LOOKUP_TOOL_NAME,
} from './HistoryLookupToolRow.js'
import {
  createApsisCompactionNodeSlot,
  extractCompactionSummaryText,
} from './ApsisCompactionNode.js'
import {
  createApsisModelRetryNodeSlot,
  createApsisTurnErrorNodeSlot,
  createApsisTurnMaxTokensNodeSlot,
  type TurnRecoveryContext,
} from './ApsisTurnStatusNodes.js'
import {
  APSIS_LOCALIZED_TOOL_NAMES,
  createApsisLocalizedToolViewSlot,
} from './ApsisToolRows.js'
import { createApsisEditPromptSlot, isEditableUserSource } from './ApsisEditPromptAction.js'
import {
  registerBtwInputTrigger,
  type BtwInputTriggerContextLike,
} from './register-btw-trigger.js'
import {
  registerScopedAttachmentsSlot,
  type StoredAttachmentEntryLike,
} from './scoped-attachment-drop.js'

export {
  APSIS_SCOPED_ATTACHMENTS_SLOT_ID,
  CONVERSATION_INPUT_ATTACHMENTS_SLOT,
  isDropScopeEligibleForNode,
  isNodeDropInactive,
  registerScopedAttachmentsSlot,
  resolveTargetDropScope,
} from './scoped-attachment-drop.js'

export interface Batch1SlotRegisterOptions {
  readonly name: string
  readonly id?: string
  readonly key?: string
  readonly order?: number
  readonly priority?: number
  readonly locale?: string
  readonly select?: (owner: never) => unknown
}

export interface Batch1SlotRegistryLike {
  register(
    options: Batch1SlotRegisterOptions,
    component: (props: never) => ReactNode,
  ): () => void
  /**
   * Optional declaration-aware slot injector (provided by DSH `ui-renderer`).
   * Waits until the owning parent declares `slotName` and automatically re-applies across reloads.
   */
  inject?(slotName: string, callback: () => () => void): () => void
  entries?(slotName: string): readonly StoredAttachmentEntryLike[]
  entriesOfSlot?(slotName: string): readonly StoredAttachmentEntryLike[]
  subscribe?(slotName: string, fn: () => void): () => void
}

export interface Batch1ChatSlotContextLike extends ApsisServiceLookupLike {
  readonly slots: Batch1SlotRegistryLike
}

export type ResolveShellTranslate = (
  slotT?: (key: string, params?: Record<string, unknown>) => string,
) => ShellTranslate

/** localStorage key read synchronously by DSH `ConversationWidthControls` on drag start. */
export const DSH_CONTENT_WIDTH_STORAGE_KEY = 'dsh.conversation.contentWidth'

const DEFAULT_APSIS_READ_WIDTH_PX = 704
const MIN_MEASURED_CHAT_WIDTH_PX = 320
const PIXEL_VALUE_RE = /^\d+(?:\.\d+)?px$/

type MinimalWidthStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function readRenderedChatWidth(handleEl: Element): number {
  const contentEl =
    typeof handleEl.closest === 'function'
      ? handleEl.closest('[data-conversation-content]')
      : null

  if (contentEl && typeof contentEl.querySelector === 'function') {
    const flowEl = contentEl.querySelector('[data-chat-flow]')
    if (flowEl && typeof flowEl.getBoundingClientRect === 'function') {
      const width = flowEl.getBoundingClientRect().width
      if (Number.isFinite(width) && width >= MIN_MEASURED_CHAT_WIDTH_PX) {
        return Math.round(width)
      }
    }

    const cardEl = contentEl.querySelector('[data-composer-card]')
    if (cardEl && typeof cardEl.getBoundingClientRect === 'function') {
      const width = cardEl.getBoundingClientRect().width
      if (Number.isFinite(width) && width >= MIN_MEASURED_CHAT_WIDTH_PX) {
        return Math.round(width)
      }
    }

    if (typeof getComputedStyle === 'function') {
      try {
        const raw = getComputedStyle(contentEl).getPropertyValue('--dsh-chat-content-width').trim()
        if (PIXEL_VALUE_RE.test(raw)) {
          const parsed = Number.parseFloat(raw)
          if (Number.isFinite(parsed) && parsed >= MIN_MEASURED_CHAT_WIDTH_PX) {
            return Math.round(parsed)
          }
        }
      } catch {
        // Ignore computed-style lookup failures in minimal DOM environments.
      }
    }
  }

  return DEFAULT_APSIS_READ_WIDTH_PX
}

type EventTargetLike = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>

/**
 * Prevents the first drag of DSH's reading-column width handle from jumping away from Apsis's
 * rendered width (default 704px) to DSH's fallback formula (`Math.max(680, Math.min(col * 0.64, 920))`).
 *
 * When `dsh.conversation.contentWidth` is unset, seeds it in capture-phase `pointerdown` so React's
 * `WidthHandle.onPointerDown -> onStart()` reads the real rendered width synchronously (never cleared
 * by a microtask before React runs). Then attaches one-shot bubble-phase `window` `pointerup` /
 * `pointercancel` listeners that clear the temporary seed in `setTimeout(..., 0)` AFTER React's
 * `onCommit` finishes — preserving real user drags while leaving press-without-drag spotless.
 */
export function installWidthHandleSeedBridge(
  doc?: EventTargetLike & { readonly defaultView?: EventTargetLike | null },
  storage?: MinimalWidthStorage,
  win?: EventTargetLike,
): () => void {
  const targetDoc =
    doc ??
    (typeof document !== 'undefined'
      ? (document as EventTargetLike & { readonly defaultView?: EventTargetLike | null })
      : undefined)
  if (
    !targetDoc ||
    typeof targetDoc.addEventListener !== 'function' ||
    typeof targetDoc.removeEventListener !== 'function'
  ) {
    return () => {}
  }

  const releaseTarget: EventTargetLike =
    win ??
    (targetDoc.defaultView && typeof targetDoc.defaultView.addEventListener === 'function'
      ? targetDoc.defaultView
      : typeof window !== 'undefined' && typeof window.addEventListener === 'function'
        ? window
        : targetDoc)

  const getStorage = (): MinimalWidthStorage | undefined => {
    if (storage) return storage
    try {
      return typeof localStorage !== 'undefined' ? localStorage : undefined
    } catch {
      return undefined
    }
  }

  let activeSeedCleanup: (() => void) | null = null

  const onPointerDown = (event: Event): void => {
    if ('button' in event && typeof (event as PointerEvent).button === 'number') {
      if ((event as PointerEvent).button !== 0) return
    }

    const target = event.target as Element | null
    if (!target || typeof target.closest !== 'function') return

    const handle = target.closest('[data-width-handle]')
    if (!handle || typeof handle.closest !== 'function' || !handle.closest('[data-apsis-root-shell]')) {
      return
    }

    const store = getStorage()
    if (!store) return

    // Flush any previous unfinished seed cleanup before evaluating current storage.
    activeSeedCleanup?.()

    try {
      if (store.getItem(DSH_CONTENT_WIDTH_STORAGE_KEY) !== null) return
      const widthStr = String(readRenderedChatWidth(handle))
      const contentEl = handle.closest('[data-conversation-content]') as HTMLElement | null
      const styleTarget = contentEl?.parentElement ?? contentEl

      store.setItem(DSH_CONTENT_WIDTH_STORAGE_KEY, widthStr)

      let cleaned = false
      let releaseTimer: ReturnType<typeof setTimeout> | null = null

      const finalizeSeedCleanup = (): void => {
        if (cleaned) return
        cleaned = true
        if (releaseTimer !== null) {
          clearTimeout(releaseTimer)
          releaseTimer = null
        }
        releaseTarget.removeEventListener('pointerup', onPointerRelease, false)
        releaseTarget.removeEventListener('pointercancel', onPointerRelease, false)
        if (activeSeedCleanup === finalizeSeedCleanup) {
          activeSeedCleanup = null
        }
        try {
          if (store.getItem(DSH_CONTENT_WIDTH_STORAGE_KEY) === widthStr) {
            store.removeItem(DSH_CONTENT_WIDTH_STORAGE_KEY)
            if (
              styleTarget?.style &&
              typeof styleTarget.style.getPropertyValue === 'function' &&
              styleTarget.style.getPropertyValue('--dsh-chat-user-width').trim() === `${widthStr}px`
            ) {
              styleTarget.style.removeProperty('--dsh-chat-user-width')
            }
          }
        } catch {
          // Ignore storage removal errors.
        }
      }

      const onPointerRelease = (): void => {
        releaseTarget.removeEventListener('pointerup', onPointerRelease, false)
        releaseTarget.removeEventListener('pointercancel', onPointerRelease, false)
        if (cleaned || releaseTimer !== null) return
        // Run after React's synchronous `onPointerUp -> onCommit()` finishes writing any real drag width.
        releaseTimer = setTimeout(() => {
          releaseTimer = null
          finalizeSeedCleanup()
        }, 0)
      }

      activeSeedCleanup = finalizeSeedCleanup
      releaseTarget.addEventListener('pointerup', onPointerRelease, false)
      releaseTarget.addEventListener('pointercancel', onPointerRelease, false)
    } catch {
      // Ignore storage access errors (e.g., restricted environments).
    }
  }

  targetDoc.addEventListener('pointerdown', onPointerDown, true)

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    targetDoc.removeEventListener('pointerdown', onPointerDown, true)
    activeSeedCleanup?.()
  }
}

/** The 9 distinct DSH slots touched by Phase 4 Batch 1 (7 single-chat + 2 sidebar brand leaves; zero child slots declared). */
export const BATCH1_CHAT_SLOT_NAMES = Object.freeze([
  'conversation.session.header.actions',
  'conversation.session.header.utilities',
  'conversation.hero.brand.mark',
  'conversation.hero.options',
  'conversation.chat.node',
  'conversation.input.left',
  'conversation.input.right',
  'sidebar.brand.mark',
  'sidebar.brand.name',
] as const)

/**
 * Registers all Phase 4 Batch 1 UI slots (7 single-chat + 2 sidebar brand leaves) cleanly with
 * ZERO declared child slots (100% SlotCore safe — never touches `conversation.session.header.corner`
 * or `conversation.composer`).
 *
 * Uses `ctx.slots.inject` when available so registration gracefully waits for `ui-conversation`,
 * `ui-chat`, and `ui-sidebar` to declare their child slots and re-binds cleanly on slot reloads.
 *
 * @returns A single idempotent `dispose()` function unregistering all entries in reverse order.
 */
interface HostSessionFaceLike {
  prompt?(
    content: readonly unknown[],
    mode: 'queue' | 'steer',
  ): Promise<{ readonly ok?: boolean } | unknown>
  command?(commandLine: string): Promise<unknown>
  executeCommand?(commandLine: string): Promise<unknown>
  cancel?(): Promise<unknown>
}

function getHostSessionFace(
  ctx: Batch1ChatSlotContextLike,
  sessionId: string,
): HostSessionFaceLike | undefined {
  const sessionsCarrier = ctx as unknown as {
    get?(
      key: string,
    ): { binding?(sid: string): { readonly session?: unknown } | undefined } | undefined
    sessions?: { binding?(sid: string): { readonly session?: unknown } | undefined }
  }
  // The slot is registered outside a sessions injection scope. Direct property
  // access on a live Cordis context throws before a nullish fallback can run.
  const svc = sessionsCarrier.get ? sessionsCarrier.get('sessions') : sessionsCarrier.sessions
  const binding = svc?.binding?.(sessionId)
  return binding?.session as HostSessionFaceLike | undefined
}

function getHostStopSequenceMs(ctx: Batch1ChatSlotContextLike): number {
  const shortcutsCarrier = ctx as unknown as {
    get?(key: string): { readonly stopSequenceMs?: unknown } | undefined
    shortcuts?: { readonly stopSequenceMs?: unknown }
  }
  const shortcuts = shortcutsCarrier.shortcuts ?? shortcutsCarrier.get?.('shortcuts')
  const raw = shortcuts?.stopSequenceMs
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 500
}

export function registerBatch1ChatSlots(
  ctx: Batch1ChatSlotContextLike,
  resolveT: ResolveShellTranslate,
  options?: {
    readonly onMinimizeToAtlas?: (sessionId: string) => void
    readonly draftStore?: ApsisDraftStore
    readonly modelSetupGate?: ComposerModelSetupGate
  },
): () => void {
  const getClients = () => readApsisClients(ctx)
  const hooks = createApsisStoreHooks(getClients)
  const headerDeps: HeaderSlotFactoryDeps = {
    hooks,
    getClients,
    resolveT,
    ...(options?.onMinimizeToAtlas ? { onMinimizeToAtlas: options.onMinimizeToAtlas } : {}),
  }

  const ApsisHeaderAgentSlot = createApsisHeaderAgentSlot(headerDeps)
  const ApsisHeaderMemorySlot = createApsisHeaderMemorySlot(headerDeps)
  const ApsisHeaderUtilitiesSlot = createApsisHeaderUtilitiesSlot(headerDeps)
  const ApsisHeroBrandMarkSlot = createApsisWindowSillBrandMarkSlot(headerDeps)
  const ApsisHeroMemoryQuickRowSlot = createApsisWindowSillHeroOptionsSlot(headerDeps)
  const ApsisSidebarBrandMarkSlot = createApsisSidebarBrandMarkSlot()
  const ApsisSidebarBrandNameSlot = createApsisSidebarBrandNameSlot()
  const ApsisTurnProcessSlot = createApsisTurnProcessSlot(resolveT, { hooks, getClients })
  const ApsisContextNodeSlot = createApsisContextNodeSlot(resolveT, {
    getMemoryClient: () => getClients().memory,
    hooks,
  })
  const ApsisInputAttachSlot = createApsisInputAttachSlot(resolveT)
  const ApsisComposerFxBridge = createApsisComposerFxBridge(
    resolveT,
    options?.draftStore
      ? { draftStore: options.draftStore, ctx, hooks }
      : undefined,
    options?.modelSetupGate,
    {
      onStopSession: async sessionId => {
        const session = getHostSessionFace(ctx, sessionId)
        if (typeof session?.cancel !== 'function') {
          throw new Error(resolveT()('chat.composer.stopFailed'))
        }
        const res = (await session.cancel()) as
          | { readonly ok?: boolean; readonly error?: { readonly message?: string } }
          | undefined
        if (res && res.ok === false) {
          throw new Error(res.error?.message || resolveT()('chat.composer.stopFailed'))
        }
      },
      getStopSequenceMs: () => getHostStopSequenceMs(ctx),
      onActivateTurnVersion: async (sessionId, targetVersion) => {
        const agentProfile = getClients().agentProfile
        if (typeof agentProfile?.activateTurnVersion !== 'function') {
          throw new Error(resolveT()('chat.message.versionActivateFailed'))
        }
        await agentProfile.activateTurnVersion(sessionId, { targetVersion })
      },
    },
  )

  const registerLeaf = (
    options: Batch1SlotRegisterOptions,
    component: (props: never) => ReactNode,
  ): (() => void) => {
    const doRegister = (): (() => void) => ctx.slots.register(options, component)
    if (typeof ctx.slots.inject === 'function') {
      return ctx.slots.inject(options.name, doRegister)
    }
    return doRegister()
  }

  const disposers: Array<() => void> = [
    // 1. Header agent + mode lock pill (cleanly shadows ui-agent-preset at id='agent-preset', order=-10)
    registerLeaf(
      {
        name: 'conversation.session.header.actions',
        id: 'agent-preset',
        order: -10,
        priority: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisHeaderAgentSlot as (props: never) => ReactNode,
    ),
    // 2. Header memory mode control (ghost default write / pill for readonly & incognito)
    registerLeaf(
      {
        name: 'conversation.session.header.actions',
        id: 'apsis-memory-mode',
        order: -5,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisHeaderMemorySlot as (props: never) => ReactNode,
    ),
    // 3. Header utilities (web readiness + active background / dreaming indicators; never touches header.corner)
    registerLeaf(
      {
        name: 'conversation.session.header.utilities',
        id: 'apsis-status-pills',
        order: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisHeaderUtilitiesSlot as (props: never) => ReactNode,
    ),
    // 4. Hero orbital apsis brand mark
    registerLeaf(
      {
        name: 'conversation.hero.brand.mark',
        priority: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisHeroBrandMarkSlot as (props: never) => ReactNode,
    ),
    // 5. Hero pre-first-turn memory mode quick row
    registerLeaf(
      {
        name: 'conversation.hero.options',
        id: 'apsis-hero-memory',
        order: 10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisHeroMemoryQuickRowSlot as (props: never) => ReactNode,
    ),
    // 6. Two-stage turn-process node (Stage 1 live 22px warm-white orb -> §5 prose mutex -> Stage 2 muted summary)
    registerLeaf(
      {
        name: 'conversation.chat.node',
        key: 'turn-process',
        priority: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisTurnProcessSlot as (props: never) => ReactNode,
    ),
    // 7. Context node (apsis:memory-recall provenance card + clean neutral fallback)
    registerLeaf(
      {
        name: 'conversation.chat.node',
        key: 'context',
        priority: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisContextNodeSlot as (props: never) => ReactNode,
    ),
    // 8. Composer leading liquid-gooey attach menu (wired to native file picker & slash commands)
    registerLeaf(
      {
        name: 'conversation.input.left',
        id: 'apsis-attach-menu',
        order: -20,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisInputAttachSlot as (props: never) => ReactNode,
    ),
    // 9. Composer FX bridge (portals overlayOnly BorderBeam + liquid-metal Send proxy with zero-residue teardown)
    registerLeaf(
      {
        name: 'conversation.input.right',
        id: 'apsis-composer-fx',
        order: 10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisComposerFxBridge as (props: never) => ReactNode,
    ),
    // 10. Sidebar brand mark (orbital apsis emblem, cleanly reverts to native whale on dispose)
    registerLeaf(
      {
        name: 'sidebar.brand.mark',
        priority: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisSidebarBrandMarkSlot as (props: never) => ReactNode,
    ),
    // 11. Sidebar brand name (`apsis.` wordmark, cleanly reverts to native brand on dispose)
    registerLeaf(
      {
        name: 'sidebar.brand.name',
        priority: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisSidebarBrandNameSlot as (props: never) => ReactNode,
    ),
    // 12. Zero-residue capture-phase width-handle seed bridge (prevents 704px -> DSH formula jump on first drag)
    installWidthHandleSeedBridge(),
    // 13. Site-accurate cross-window file-drop router wrapping native `conversation.input.attachments` (`R5-P1-01`)
    registerScopedAttachmentsSlot(ctx, resolveT),
  ]

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      disposers[i]?.()
    }
    disposers.length = 0
    cleanupMetalFxStyleResidue()
  }
}

/**
 * Registers Step 5B chat-surface extensions cleanly with zero declared child slots:
 *   1. `conversation.chat.node[key='turn-trigger']` (`priority: -10`) — quiet trigger wake hairline
 *      divider & invisible `apsis:trigger-stateless-anchor` suppression.
 *   2. `/btw <question>` client-side `ui-input-trigger` source (fires immediately while `running`,
 *      zero mutation to parent session log).
 */
export function registerStep5bChatSlots(
  ctx: Batch1ChatSlotContextLike & BtwInputTriggerContextLike,
  resolveT: ResolveShellTranslate,
  options?: { readonly isSessionBlank?: (sessionId: string) => boolean },
): () => void {
  const ApsisTurnTriggerSlot = createApsisTurnTriggerNodeSlot(resolveT)

  const doRegisterTriggerNode = (): (() => void) =>
    ctx.slots.register(
      {
        name: 'conversation.chat.node',
        key: 'turn-trigger',
        priority: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisTurnTriggerSlot as (props: never) => ReactNode,
    )

  const disposeTriggerNode =
    typeof ctx.slots.inject === 'function'
      ? ctx.slots.inject('conversation.chat.node', doRegisterTriggerNode)
      : doRegisterTriggerNode()

  const disposeBtwInput = registerBtwInputTrigger(ctx, {
    resolveT: () => resolveT(),
    ...(options?.isSessionBlank ? { isSessionBlank: options.isSessionBlank } : {}),
  })

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    disposeBtwInput()
    disposeTriggerNode()
  }
}

/**
 * Registers the restrained keyed `tool.call.toolview` renderer for `session_history_lookup`
 * (`@apsis-ai/core-infra/session-history-lookup`) with zero hard coupling to `ui-tool`.
 */
export function registerHistoryLookupToolView(
  ctx: Batch1ChatSlotContextLike,
  resolveT: ResolveShellTranslate,
): () => void {
  const HistoryLookupSlot = createApsisHistoryLookupToolViewSlot(resolveT)

  const doRegister = (): (() => void) =>
    ctx.slots.register(
      {
        name: 'tool.call.toolview',
        key: SESSION_HISTORY_LOOKUP_TOOL_NAME,
        priority: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      HistoryLookupSlot as (props: never) => ReactNode,
    )

  const dispose =
    typeof ctx.slots.inject === 'function'
      ? ctx.slots.inject('tool.call.toolview', doRegister)
      : doRegister()

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    dispose()
  }
}

export interface RegisterUx3ChatSlotsOptions {
  readonly onOpenModelSettings?: () => void
  readonly onOpenSession?: (sessionId: string) => void | Promise<void>
}

/**
 * Registers all UX-3 single-chat leaf slots cleanly with ZERO declared child slots:
 *   1. `compaction` & `manual-compaction` (`conversation.chat.node`)
 *   2. `turn-error`, `turn-max-tokens`, `model-retry` (`conversation.chat.node`)
 *   3. Inline prompt editing (`conversation.chat.user.before`, chain priority 50 — yields to Liveshare)
 *   4. 17 localized `tool.call.toolview` renderers (`APSIS_LOCALIZED_TOOL_NAMES`)
 */
export function registerUx3ChatSlots(
  ctx: Batch1ChatSlotContextLike,
  resolveT: ResolveShellTranslate,
  options?: RegisterUx3ChatSlotsOptions,
): () => void {
  const getClients = () => readApsisClients(ctx)

  const assertPromptOk = (
    res: unknown,
    fallbackMsg: string,
  ): void => {
    if (!res || typeof res !== 'object') return
    const rec = res as {
      readonly ok?: boolean
      readonly error?: { readonly message?: string }
    }
    if (rec.ok === false) {
      throw new Error(rec.error?.message || fallbackMsg)
    }
  }

  const assertCommandOk = (res: unknown, fallbackMsg: string): void => {
    if (!res || typeof res !== 'object') return
    const rec = res as {
      readonly ok?: boolean
      readonly matched?: boolean
      readonly error?: { readonly message?: string }
      readonly result?: { readonly kind?: string; readonly text?: string }
      readonly value?: {
        readonly matched?: boolean
        readonly result?: { readonly kind?: string; readonly text?: string }
      }
    }
    if (rec.ok === false) {
      throw new Error(rec.error?.message || fallbackMsg)
    }
    if (rec.matched === false || rec.value?.matched === false) {
      throw new Error(fallbackMsg)
    }
    const outcome = rec.value?.result ?? rec.result
    if (outcome?.kind === 'error') {
      throw new Error(outcome.text || fallbackMsg)
    }
  }

  const retrySessionTurn = async (recovery: TurnRecoveryContext): Promise<void> => {
    const t = resolveT()
    const { sessionId, canContinueFromProjection, hasAssistantReplyInTurn, userPromptSeq, userPromptText } =
      recovery
    if (recovery.retryBalance) {
      const profile = getClients().agentProfile
      if (!profile?.invokeAction || recovery.endSeq === undefined) {
        throw new Error(t('chat.error.noRetryableTarget'))
      }
      await profile.invokeAction({ action: 'retry_balance_turn', sessionId, endSeq: recovery.endSeq })
      return
    }
    const session = getHostSessionFace(ctx, sessionId)

    // 1. Only use DSH empty-queue continuation when `conversationContinuation` projection authorizes it.
    // Never automatically double-send a second mutation after an uncertain transport failure.
    if (canContinueFromProjection && typeof session?.prompt === 'function') {
      const res = await session.prompt([], 'queue')
      assertPromptOk(res, t('chat.error.generic'))
      return
    }

    const agentProfile = getClients().agentProfile

    // 2. When this turn already has a finalized assistant reply, regenerate it in place.
    if (hasAssistantReplyInTurn && typeof agentProfile?.regenerateLastTurn === 'function') {
      await agentProfile.regenerateLastTurn(sessionId)
      return
    }

    // 3. For failed turns with no assistant reply (e.g. AUTH / INTERRUPTED / CONTEXT_OVERFLOW),
    // re-submit the failed turn's user prompt in place so the failed turn is cleanly superseded.
    if (
      typeof userPromptSeq === 'number' &&
      typeof userPromptText === 'string' &&
      userPromptText.trim().length > 0 &&
      typeof agentProfile?.editUserPrompt === 'function'
    ) {
      await agentProfile.editUserPrompt(sessionId, {
        targetSeq: userPromptSeq,
        expectedCurrentSeq: userPromptSeq,
        text: userPromptText,
      })
      return
    }

    throw new Error(t('chat.error.noRetryableTarget'))
  }

  const continueSessionTurn = async (recovery: TurnRecoveryContext): Promise<void> => {
    const t = resolveT()
    const session = getHostSessionFace(ctx, recovery.sessionId)
    if (typeof session?.prompt !== 'function') {
      throw new Error(t('chat.error.generic'))
    }
    // Max-tokens continuation always submits a single explicit continuation text turn
    // (never sends an unsupported empty prompt first).
    const res = await session.prompt(
      [{ type: 'text', text: t('chat.error.continueBtn') }],
      'queue',
    )
    assertPromptOk(res, t('chat.error.generic'))
  }

  const compactAndRetryTurn = async (recovery: TurnRecoveryContext): Promise<void> => {
    const t = resolveT()
    const compactFailedMsg = t('chat.error.compactFailed')
    const session = getHostSessionFace(ctx, recovery.sessionId)
    if (typeof session?.command === 'function') {
      const res = await session.command('/compact')
      assertCommandOk(res, compactFailedMsg)
    } else if (typeof session?.executeCommand === 'function') {
      const res = await session.executeCommand('/compact')
      assertCommandOk(res, compactFailedMsg)
    } else {
      throw new Error(compactFailedMsg)
    }
    await retrySessionTurn(recovery)
  }

  const resolveCompactionAddress = (
    sessionId: string,
  ):
    | { readonly kind: 'session'; readonly sessionId: string }
    | {
        readonly kind: 'subagent'
        readonly parentSessionId: string
        readonly childSessionId: string
        readonly mode: string
      } => {
    try {
      const sessionsCarrier = ctx as unknown as {
        get?(
          key: string,
        ): {
          subagentAddress?(
            sid: string,
          ):
            | {
                readonly parentSessionId: string
                readonly childSessionId: string
                readonly mode: string
              }
            | undefined
        } | undefined
      }
      const child = sessionsCarrier.get?.('sessions')?.subagentAddress?.(sessionId)
      if (child) {
        return { kind: 'subagent', ...child }
      }
    } catch {
      // Fall back to regular session address.
    }
    return { kind: 'session', sessionId }
  }

  const readRemoteSessionEvents = ():
    | {
        events?(
          req: {
            readonly address: unknown
            readonly throughSeq: number
            readonly maxMessages: number
          },
          signal?: AbortSignal,
        ): Promise<
          | {
              readonly ok: true
              readonly value: {
                readonly records: readonly {
                  readonly event: {
                    readonly seq?: number
                    readonly type?: unknown
                    readonly data?: unknown
                  }
                }[]
              }
            }
          | { readonly ok: false; readonly error?: { readonly message?: string } }
        >
      }
    | undefined => {
    try {
      const dotted = ctx.get?.('remote.session') as
        | { events?: unknown }
        | undefined
      if (dotted && typeof dotted.events === 'function') {
        return dotted as ReturnType<typeof readRemoteSessionEvents>
      }
    } catch {
      // Ignore missing dotted Cordis subservice.
    }
    try {
      const remote = ctx.get?.('remote') as
        | { readonly session?: { events?: unknown } }
        | undefined
      if (remote?.session && typeof remote.session.events === 'function') {
        return remote.session as ReturnType<typeof readRemoteSessionEvents>
      }
    } catch {
      // Ignore Cordis 4 uninjected proxy errors.
    }
    return undefined
  }

  const readSidebarRightOpener = ():
    | {
        openContent?(
          kind: string,
          payload: Record<string, unknown>,
          opts?: { readonly key?: string },
        ): void
      }
    | undefined => {
    try {
      const hasPreviews = Boolean(ctx.get?.('documentPreviews'))
      if (!hasPreviews) return undefined
      const sidebarRight = ctx.get?.('sidebarRight') as
        | { openContent?: unknown }
        | undefined
      if (sidebarRight && typeof sidebarRight.openContent === 'function') {
        return sidebarRight as ReturnType<typeof readSidebarRightOpener>
      }
    } catch {
      // Ignore missing sidebarRight / documentPreviews services.
    }
    return undefined
  }

  const ApsisCompactionSlot = createApsisCompactionNodeSlot(resolveT, {
    loadSummary: async (sessionId, summaryEventSeq, signal) => {
      if (signal.aborted) return null
      const remoteSession = readRemoteSessionEvents()
      if (!remoteSession?.events) return null
      const address = resolveCompactionAddress(sessionId)
      const res = await remoteSession.events(
        { address, throughSeq: summaryEventSeq, maxMessages: 1 },
        signal,
      )
      if (signal.aborted) return null
      if (!res.ok) {
        throw new Error(res.error?.message || resolveT()('chat.compaction.loadFailed'))
      }
      const matched = res.value?.records?.find(entry => entry.event?.seq === summaryEventSeq)?.event
      return extractCompactionSummaryText(matched)
    },
    canOpenSidebarPreview: () => Boolean(readSidebarRightOpener()),
    openSidebarPreview: (sessionId, summaryEventSeq, summaryMarkdown) => {
      const sidebarRight = readSidebarRightOpener()
      if (!sidebarRight?.openContent) return
      const address = resolveCompactionAddress(sessionId)
      const identity =
        address.kind === 'session'
          ? [address.sessionId]
          : [address.parentSessionId, address.childSessionId, address.mode]
      sidebarRight.openContent(
        'compaction-summary',
        { summaryMarkdown },
        { key: JSON.stringify([...identity, summaryEventSeq]) },
      )
    },
  })
  const turnStatusDeps = {
    resolveT,
    onRetryTurn: retrySessionTurn,
    onContinueTurn: continueSessionTurn,
    onCompactAndRetry: compactAndRetryTurn,
    ...(options?.onOpenModelSettings ? { onOpenModelSettings: options.onOpenModelSettings } : {}),
  }
  const ApsisTurnErrorSlot = createApsisTurnErrorNodeSlot(turnStatusDeps)
  const ApsisTurnMaxTokensSlot = createApsisTurnMaxTokensNodeSlot(turnStatusDeps)
  const ApsisModelRetrySlot = createApsisModelRetryNodeSlot(resolveT)
  const ApsisEditPromptSlot = createApsisEditPromptSlot({
    getClients,
    resolveT,
    ...(options?.onOpenSession ? { onOpenSession: options.onOpenSession } : {}),
  })

  const registerLeaf = (
    slotOptions: Batch1SlotRegisterOptions,
    component: (props: never) => ReactNode,
  ): (() => void) => {
    const doRegister = (): (() => void) => ctx.slots.register(slotOptions, component)
    return typeof ctx.slots.inject === 'function'
      ? ctx.slots.inject(slotOptions.name, doRegister)
      : doRegister()
  }

  const disposers: Array<() => void> = [
    registerLeaf(
      {
        name: 'conversation.chat.node',
        key: 'compaction',
        priority: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisCompactionSlot as (props: never) => ReactNode,
    ),
    registerLeaf(
      {
        name: 'conversation.chat.node',
        key: 'manual-compaction',
        priority: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisCompactionSlot as (props: never) => ReactNode,
    ),
    registerLeaf(
      {
        name: 'conversation.chat.node',
        key: 'turn-error',
        priority: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisTurnErrorSlot as (props: never) => ReactNode,
    ),
    registerLeaf(
      {
        name: 'conversation.chat.node',
        key: 'turn-max-tokens',
        priority: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisTurnMaxTokensSlot as (props: never) => ReactNode,
    ),
    registerLeaf(
      {
        name: 'conversation.chat.node',
        key: 'model-retry',
        priority: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisModelRetrySlot as (props: never) => ReactNode,
    ),
    registerLeaf(
      {
        name: 'conversation.chat.user.before',
        priority: 50,
        locale: APSIS_SHELL_LOCALE_NS,
        select: ((owner: { readonly kind?: string; readonly source?: unknown }) => {
          if (owner?.kind !== 'user') return null
          if (!isEditableUserSource(owner.source)) return null
          return { apsisEditable: true }
        }) as (owner: never) => unknown,
      },
      ApsisEditPromptSlot as (props: never) => ReactNode,
    ),
    ...APSIS_LOCALIZED_TOOL_NAMES.map(toolName =>
      registerLeaf(
        {
          name: 'tool.call.toolview',
          key: toolName,
          priority: -10,
          locale: APSIS_SHELL_LOCALE_NS,
        },
        createApsisLocalizedToolViewSlot(toolName, resolveT) as (props: never) => ReactNode,
      ),
    ),
  ]

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      disposers[i]?.()
    }
    disposers.length = 0
  }
}
