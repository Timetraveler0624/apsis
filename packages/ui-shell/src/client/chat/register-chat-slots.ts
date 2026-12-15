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
  registerBtwInputTrigger,
  type BtwInputTriggerContextLike,
} from './register-btw-trigger.js'

export interface Batch1SlotRegisterOptions {
  readonly name: string
  readonly id?: string
  readonly key?: string
  readonly order?: number
  readonly priority?: number
  readonly locale?: string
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
}

export interface Batch1ChatSlotContextLike extends ApsisServiceLookupLike {
  readonly slots: Batch1SlotRegistryLike
  readonly on?: (event: string, listener: () => void) => () => void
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
export function registerBatch1ChatSlots(
  ctx: Batch1ChatSlotContextLike,
  resolveT: ResolveShellTranslate,
  options?: {
    readonly onMinimizeToAtlas?: (sessionId: string) => void
    readonly draftStore?: ApsisDraftStore
    readonly subscribeRightbarState?: (listener: () => void) => () => void
  },
): () => void {
  const getClients = () => readApsisClients(ctx)
  const hooks = createApsisStoreHooks(getClients)
  const headerDeps: HeaderSlotFactoryDeps = {
    hooks,
    getClients,
    resolveT,
    ctx,
    ...(options?.onMinimizeToAtlas ? { onMinimizeToAtlas: options.onMinimizeToAtlas } : {}),
    ...(options?.subscribeRightbarState
      ? { subscribeRightbarState: options.subscribeRightbarState }
      : {}),
  }

  const ApsisHeaderAgentSlot = createApsisHeaderAgentSlot(headerDeps)
  const ApsisHeaderMemorySlot = createApsisHeaderMemorySlot(headerDeps)
  const ApsisHeaderUtilitiesSlot = createApsisHeaderUtilitiesSlot(headerDeps)
  const ApsisHeroBrandMarkSlot = createApsisWindowSillBrandMarkSlot(headerDeps)
  const ApsisHeroMemoryQuickRowSlot = createApsisWindowSillHeroOptionsSlot(headerDeps)
  const ApsisSidebarBrandMarkSlot = createApsisSidebarBrandMarkSlot()
  const ApsisSidebarBrandNameSlot = createApsisSidebarBrandNameSlot()
  const ApsisTurnProcessSlot = createApsisTurnProcessSlot(resolveT)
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
