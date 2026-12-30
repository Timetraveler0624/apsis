import {
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createPortal } from 'react-dom'
import {
  APSIS_ATTACH_MENU_DEFAULTS,
  ApsisAttachMenu,
  ApsisBorderBeam,
  ApsisMetalContextKeeper,
  ApsisMetalSend,
  resolveChatFxStage,
  type ApsisAttachMenuItem,
  type ApsisMetalSendMode,
} from '../fx/index.js'
import type { ShellTranslate } from '../i18n.js'
import { FirstChatStarters, type StarterEditor } from '../onboarding/FirstChatStarters.js'
import type { ApsisOnboardingController } from '../onboarding/onboarding-store.js'
import {
  getSessionMemoryError,
  hasPendingSessionMemorySwitch,
  normalizeApsisSessionId,
  readApsisClients,
  resolveSessionAgentView,
  subscribeSessionMemorySync,
  waitForSessionMemorySwitch,
  type ApsisServiceLookupLike,
  type ApsisStoreHooks,
} from './apsis-stores.js'
import {
  buildHomeDraftKey,
  type ApsisDraftStore,
} from '../navigation/draft-store.js'
import type { HostObservable } from '../shell/layout-store.js'
import {
  clearTurnVersionPreviewForSession,
  getActiveTurnVersionPreview,
} from '../prism/ApsisRegenerateAction.js'
import { sanitizeApsisDiagnosticText } from './ApsisTurnStatusNodes.js'
import { deriveLiveTurnPhase, type LiveChatSnapshotLike } from './TurnProcessNode.js'
import styles from './ComposerFxBridge.module.css'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

const MODEL_TRIGGER_SELECTOR = '[data-slot="conversation.input.model"] button[aria-haspopup="menu"]'
const NATIVE_COMMAND_BTN_SELECTOR = 'button[aria-haspopup="listbox"]'
const NATIVE_FILE_INPUT_SELECTOR = 'input[type="file"]'
const EXCLUDED_SEND_ANCESTORS =
  '[data-slot="conversation.input.model"], [data-slot="conversation.input.right"], [data-slot="conversation.input.attachments"], [data-slot="conversation.input.left"], [data-slot="conversation.input.activity"], [data-apsis-send-proxy]'
const NON_TRAILING_CONTAINER_MARKERS =
  '[data-slot="conversation.input.attachments"], [data-slot="conversation.input.left"], input[type="file"], [contenteditable]'
const OPEN_COMPOSER_OVERLAY_SELECTOR =
  '[data-composer-overlay] [role="listbox"], [data-composer-overlay] [role="menu"], [data-composer-overlay] [role="option"], [data-composer-overlay] [aria-selected]'
const IMAGE_ACCEPT_FOCUS_RESTORE_DELAY_MS = 300
const COMPOSER_BELOW_MIN_H_PX = 160
const COMPOSER_BELOW_VIEWPORT_GAP_PX = 16
const COMPOSER_BELOW_CSS_VAR = '--apsis-composer-below-h'
const EMPTY_ATTACHMENT_IDS: readonly string[] = Object.freeze([])

function findPhaseAncestors(cardEl: HTMLElement): {
  readonly heroFrameEl: HTMLElement | null
  readonly contentEl: HTMLElement | null
} {
  if (typeof cardEl.closest !== 'function') {
    return { heroFrameEl: null, contentEl: null }
  }
  const heroFrameEl = cardEl.closest<HTMLElement>('[data-apsis-hero-frame]')
  const contentEl =
    cardEl.closest<HTMLElement>('[data-conversation-content]') ??
    cardEl.closest<HTMLElement>('[data-content-phase]')
  return { heroFrameEl, contentEl }
}

function isHeroComposer(cardEl: HTMLElement | null): boolean {
  if (!cardEl) return false
  const { heroFrameEl, contentEl } = findPhaseAncestors(cardEl)
  if (heroFrameEl) {
    return heroFrameEl.getAttribute('data-hero') === 'true'
  }
  return contentEl?.getAttribute('data-content-phase') === 'hero'
}

function hasExpandedPopupControl(el: Element | null): boolean {
  if (!el || typeof el.getAttribute !== 'function') return false
  if (el.getAttribute('aria-expanded') === 'true') return true
  const controls = el.getAttribute('aria-controls')
  return typeof controls === 'string' && controls.trim().length > 0
}

// ---------------------------------------------------------------------------
// Crisp icons for ApsisAttachMenu items (strictly currentColor)
// ---------------------------------------------------------------------------

const FILE_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.menuIcon}
    aria-hidden="true"
  >
    <path d="M9.5 2.25H4.75a1.5 1.5 0 0 0-1.5 1.5v8.5a1.5 1.5 0 0 0 1.5 1.5h6.5a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2.25Z" />
    <path d="M9.25 2.5v3.25h3.25" />
  </svg>
)

const IMAGE_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.menuIcon}
    aria-hidden="true"
  >
    <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.75" />
    <circle cx="5.75" cy="6.25" r="1.1" fill="currentColor" stroke="none" />
    <path d="m13.5 10.75-3.1-3.1a.9.9 0 0 0-1.28 0L4 12.75" />
  </svg>
)

const COMMAND_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    className={styles.menuIcon}
    aria-hidden="true"
  >
    <path d="M10.25 3 5.75 13" />
  </svg>
)

// ---------------------------------------------------------------------------
// Runtime slot prop contracts (decoupled from DSH plugin packages)
// ---------------------------------------------------------------------------

export interface InputSlotSessionSnapshotLike {
  readonly running?: boolean
  readonly blank?: boolean
}

export interface InputSlotInputSnapshotLike {
  readonly draft?: string
  readonly attachmentIds?: readonly string[]
  readonly phase?: string
}

export interface InputSlotActionsLike extends StarterEditor {
  setDraft?(text: string): void
  persistDraft?(): void
}

export interface ComposerSlotRuntimeProps {
  readonly sessionId?: string
  readonly useSession?: <R>(selector: (snapshot: InputSlotSessionSnapshotLike | undefined) => R) => R
  readonly useInput?: <R>(selector: (snapshot: InputSlotInputSnapshotLike | undefined) => R) => R
  readonly useChat?: <R>(selector: (snapshot: LiveChatSnapshotLike) => R) => R
  readonly useProjection?: <R = unknown>(key: string, selector?: (value: unknown) => R) => R
  readonly inputActions?: InputSlotActionsLike
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface ComposerModelSetupGate {
  readonly getController?: () => ApsisOnboardingController | null
  readonly needsSetup: () => boolean
  readonly requestSetup: () => void
}

export interface ComposerDraftBridgeDeps {
  readonly draftStore: ApsisDraftStore
  readonly ctx?: ApsisServiceLookupLike
  readonly hooks?: ApsisStoreHooks
}

export interface ComposerStreamingControlsDeps {
  readonly onStopSession?: (sessionId: string) => void | Promise<void>
  readonly getStopSequenceMs?: () => number
  readonly onActivateTurnVersion?: (sessionId: string, targetVersion: number) => Promise<void>
}

const STOP_SQUARE_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="currentColor"
    className={styles.companionStopIcon}
    aria-hidden="true"
  >
    <rect x="3.5" y="3.5" width="9" height="9" rx="2.2" />
  </svg>
)

const DOUBLE_ESC_EXCLUDED_ANCESTORS =
  '[data-approval-key], [data-question-key], [data-plan-review-key], [data-apsis-edit-prompt-editor], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], iframe, .xterm, [inert]'
const PENDING_INTERACTION_SELECTOR =
  '[data-approval-key], [data-question-key], [data-plan-review-key]'
const DEFAULT_STOP_SEQUENCE_MS = 500
const DOUBLE_ESC_HINT_GRACE_MS = 120
const COMPANION_STOP_ERROR_MS = 2400

// ---------------------------------------------------------------------------
// 1. ApsisInputAttachSlot (`conversation.input.left`, id: 'apsis-attach-menu')
// ---------------------------------------------------------------------------

interface ActiveAcceptOverride {
  readonly input: HTMLInputElement
  readonly originalAccept: string | null
  readonly restore: () => void
}

function triggerNativeFilePicker(
  cardEl: HTMLElement | null,
  acceptImageOnly: boolean,
  activeOverrideRef: { current: ActiveAcceptOverride | null },
): void {
  const fileInput = cardEl?.querySelector<HTMLInputElement>(NATIVE_FILE_INPUT_SELECTOR)
  if (!fileInput || fileInput.disabled) return

  if (!acceptImageOnly) {
    // Restore any active image-only override so regular file uploads see the original accept filter.
    activeOverrideRef.current?.restore()
    fileInput.click()
    return
  }

  // Capture originalAccept ONLY when no override is currently active for this input.
  let originalAccept: string | null
  if (activeOverrideRef.current && activeOverrideRef.current.input === fileInput) {
    originalAccept = activeOverrideRef.current.originalAccept
    activeOverrideRef.current.restore()
  } else {
    activeOverrideRef.current?.restore()
    originalAccept = fileInput.getAttribute('accept')
  }

  fileInput.setAttribute('accept', 'image/*')

  let restored = false
  let focusTimer: ReturnType<typeof setTimeout> | null = null

  const onDone = (): void => {
    restore()
  }

  const onWindowFocus = (): void => {
    if (restored || focusTimer !== null) return
    focusTimer = setTimeout(() => {
      focusTimer = null
      restore()
    }, IMAGE_ACCEPT_FOCUS_RESTORE_DELAY_MS)
  }

  const restore = (): void => {
    if (restored) return
    restored = true
    if (focusTimer !== null) {
      clearTimeout(focusTimer)
      focusTimer = null
    }
    fileInput.removeEventListener('change', onDone)
    fileInput.removeEventListener('cancel', onDone)
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', onWindowFocus)
    }
    if (originalAccept === null) {
      fileInput.removeAttribute('accept')
    } else {
      fileInput.setAttribute('accept', originalAccept)
    }
    if (activeOverrideRef.current?.restore === restore) {
      activeOverrideRef.current = null
    }
  }

  activeOverrideRef.current = {
    input: fileInput,
    originalAccept,
    restore,
  }

  fileInput.addEventListener('change', onDone)
  fileInput.addEventListener('cancel', onDone)
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', onWindowFocus)
  }

  fileInput.click()
}

function triggerNativeCommandMenu(cardEl: HTMLElement | null): void {
  const cmdBtn = cardEl?.querySelector<HTMLButtonElement>(NATIVE_COMMAND_BTN_SELECTOR)
  if (!cmdBtn || cmdBtn.disabled) return
  cmdBtn.click()
}

export function createApsisInputAttachSlot(
  resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate,
): (props: ComposerSlotRuntimeProps) => ReactNode {
  return function ApsisInputAttachSlot(props: ComposerSlotRuntimeProps): ReactNode {
    const t = resolveT(props.t)
    const anchorRef = useRef<HTMLSpanElement | null>(null)
    const cardRef = useRef<HTMLElement | null>(null)
    const activeAcceptOverrideRef = useRef<ActiveAcceptOverride | null>(null)
    const [isHero, setIsHero] = useState(false)
    const [availability, setAvailability] = useState<{
      readonly canUpload: boolean
      readonly canCommand: boolean
    }>({ canUpload: true, canCommand: true })

    useEffect(() => {
      return () => {
        activeAcceptOverrideRef.current?.restore()
      }
    }, [])

    const syncAvailability = useCallback((cardEl: HTMLElement | null) => {
      if (!cardEl) return
      const fileInput = cardEl.querySelector<HTMLInputElement>(NATIVE_FILE_INPUT_SELECTOR)
      const cmdBtn = cardEl.querySelector<HTMLButtonElement>(NATIVE_COMMAND_BTN_SELECTOR)
      const canUpload = Boolean(fileInput && !fileInput.disabled)
      const canCommand = Boolean(cmdBtn && !cmdBtn.disabled)
      setAvailability(prev =>
        prev.canUpload === canUpload && prev.canCommand === canCommand
          ? prev
          : { canUpload, canCommand },
      )
    }, [])

    useIsomorphicLayoutEffect(() => {
      const cardEl = anchorRef.current?.closest<HTMLElement>('[data-composer-card]') ?? null
      cardRef.current = cardEl
      if (!cardEl) return

      cardEl.setAttribute('data-apsis-attach-active', 'true')
      syncAvailability(cardEl)

      let belowRafId: number | null = null

      const measureBelowHeightNow = (): void => {
        const hero = isHeroComposer(cardEl)
        if (
          hero &&
          typeof window !== 'undefined' &&
          typeof window.innerHeight === 'number' &&
          window.innerHeight > 0 &&
          typeof cardEl.getBoundingClientRect === 'function' &&
          cardEl.style &&
          typeof cardEl.style.setProperty === 'function'
        ) {
          const rect = cardEl.getBoundingClientRect()
          if (rect.height > 0 || rect.bottom > 0) {
            const belowPx = Math.max(
              COMPOSER_BELOW_MIN_H_PX,
              Math.floor(window.innerHeight - rect.bottom - COMPOSER_BELOW_VIEWPORT_GAP_PX),
            )
            cardEl.style.setProperty(COMPOSER_BELOW_CSS_VAR, `${belowPx}px`)
          } else if (typeof cardEl.style.removeProperty === 'function') {
            cardEl.style.removeProperty(COMPOSER_BELOW_CSS_VAR)
          }
        } else if (cardEl.style && typeof cardEl.style.removeProperty === 'function') {
          cardEl.style.removeProperty(COMPOSER_BELOW_CSS_VAR)
        }
      }

      const scheduleBelowHeight = (): void => {
        if (typeof requestAnimationFrame !== 'function') {
          measureBelowHeightNow()
          return
        }
        if (belowRafId !== null) return
        belowRafId = requestAnimationFrame(() => {
          belowRafId = null
          measureBelowHeightNow()
        })
      }

      const cancelBelowRaf = (): void => {
        if (belowRafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(belowRafId)
        }
        belowRafId = null
      }

      const syncHeroAndBelowHeight = (): void => {
        const hero = isHeroComposer(cardEl)
        setIsHero(prev => (prev === hero ? prev : hero))
        if (!hero) {
          cancelBelowRaf()
          if (cardEl.style && typeof cardEl.style.removeProperty === 'function') {
            cardEl.style.removeProperty(COMPOSER_BELOW_CSS_VAR)
          }
          return
        }
        scheduleBelowHeight()
      }

      syncHeroAndBelowHeight()

      let observer: MutationObserver | null = null
      let phaseObserver: MutationObserver | null = null
      let resizeObserver: ResizeObserver | null = null
      const { heroFrameEl, contentEl } = findPhaseAncestors(cardEl)

      if (typeof MutationObserver !== 'undefined') {
        observer = new MutationObserver(() => {
          syncAvailability(cardEl)
          syncHeroAndBelowHeight()
        })
        observer.observe(cardEl, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['disabled'],
        })

        if (heroFrameEl || contentEl) {
          phaseObserver = new MutationObserver(() => {
            syncHeroAndBelowHeight()
          })
          if (heroFrameEl) {
            phaseObserver.observe(heroFrameEl, {
              attributes: true,
              attributeFilter: ['data-hero'],
            })
          }
          if (contentEl && contentEl !== heroFrameEl) {
            phaseObserver.observe(contentEl, {
              attributes: true,
              attributeFilter: ['data-content-phase'],
            })
          }
        }
      }

      const heroWelcomeEl = heroFrameEl?.querySelector<HTMLElement>('[data-apsis-hero-welcome]') ?? null

      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => {
          syncHeroAndBelowHeight()
        })
        resizeObserver.observe(cardEl)
        if (heroFrameEl && heroFrameEl !== cardEl) {
          resizeObserver.observe(heroFrameEl)
        }
        if (heroWelcomeEl && heroWelcomeEl !== cardEl && heroWelcomeEl !== heroFrameEl) {
          resizeObserver.observe(heroWelcomeEl)
        }
      }

      if (heroFrameEl && typeof heroFrameEl.addEventListener === 'function') {
        heroFrameEl.addEventListener('scroll', syncHeroAndBelowHeight, { passive: true })
      }

      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('resize', syncHeroAndBelowHeight)
      }

      return () => {
        if (belowRafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(belowRafId)
          belowRafId = null
        }
        observer?.disconnect()
        phaseObserver?.disconnect()
        resizeObserver?.disconnect()
        if (heroFrameEl && typeof heroFrameEl.removeEventListener === 'function') {
          heroFrameEl.removeEventListener('scroll', syncHeroAndBelowHeight)
        }
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('resize', syncHeroAndBelowHeight)
        }
        activeAcceptOverrideRef.current?.restore()
        cardEl.removeAttribute('data-apsis-attach-active')
        if (cardEl.style && typeof cardEl.style.removeProperty === 'function') {
          cardEl.style.removeProperty(COMPOSER_BELOW_CSS_VAR)
        }
        if (cardRef.current === cardEl) {
          cardRef.current = null
        }
      }
    }, [syncAvailability])

    const items = useMemo<readonly ApsisAttachMenuItem[]>(
      () => [
        {
          id: 'upload-file',
          label: t('chat.composer.attach.uploadFile'),
          icon: FILE_ICON,
          disabled: !availability.canUpload,
          onSelect: () => triggerNativeFilePicker(cardRef.current, false, activeAcceptOverrideRef),
        },
        {
          id: 'upload-image',
          label: t('chat.composer.attach.uploadImage'),
          icon: IMAGE_ICON,
          disabled: !availability.canUpload,
          onSelect: () => triggerNativeFilePicker(cardRef.current, true, activeAcceptOverrideRef),
        },
        {
          id: 'command',
          label: t('chat.composer.attach.command'),
          icon: COMMAND_ICON,
          disabled: !availability.canCommand,
          onSelect: () => triggerNativeCommandMenu(cardRef.current),
        },
      ],
      [t, availability.canUpload, availability.canCommand],
    )

    const allDisabled = !availability.canUpload && !availability.canCommand

    return (
      <>
        <span ref={anchorRef} className={styles.anchor} aria-hidden="true" />
        <ApsisAttachMenu
          direction={isHero ? 'down' : 'up'}
          mode={APSIS_ATTACH_MENU_DEFAULTS.mode}
          gooeyBlurPx={APSIS_ATTACH_MENU_DEFAULTS.gooeyBlurPx}
          items={items}
          disabled={allDisabled}
          triggerLabel={t('chat.composer.attach.trigger')}
        />
      </>
    )
  }
}

// ---------------------------------------------------------------------------
// 2. ApsisComposerFxBridge (`conversation.input.right`, id: 'apsis-composer-fx')
// ---------------------------------------------------------------------------

interface NativeSendBtnState {
  readonly disabled: boolean
  readonly ariaBusy: boolean
  readonly ariaLabel: string
  readonly hasStopRect: boolean
}

const DEFAULT_NATIVE_BTN_STATE: NativeSendBtnState = {
  disabled: true,
  ariaBusy: false,
  ariaLabel: '',
  hasStopRect: false,
}

function readNativeSendBtnState(btn: HTMLButtonElement | null): NativeSendBtnState {
  if (!btn) return DEFAULT_NATIVE_BTN_STATE
  return {
    disabled: btn.disabled,
    ariaBusy: btn.getAttribute('aria-busy') === 'true' || btn.hasAttribute('data-sending'),
    ariaLabel: btn.getAttribute('aria-label') ?? '',
    hasStopRect: btn.querySelector('rect') !== null,
  }
}

function sameNativeSendBtnState(a: NativeSendBtnState, b: NativeSendBtnState): boolean {
  return (
    a.disabled === b.disabled &&
    a.ariaBusy === b.ariaBusy &&
    a.ariaLabel === b.ariaLabel &&
    a.hasStopRect === b.hasStopRect
  )
}

/**
 * Walks up from the `conversation.input.right` anchor strictly within the bottom toolbar's
 * trailing container (never crossing into `[data-slot="conversation.input.attachments"]`,
 * `[data-slot="conversation.input.left"]`, `input[type="file"]`, or `[contenteditable]`)
 * and selects the LAST matching `button[aria-busy]` (DSH's primary Send/Stop button).
 */
export function findTrailingSendButton(
  anchor: HTMLElement | null,
  card: HTMLElement,
): {
  readonly trailingRoot: HTMLElement | null
  readonly sendBtn: HTMLButtonElement | null
  readonly hasNativeCompanionStop: boolean
} {
  let trailingRoot: HTMLElement | null = null
  let cur: HTMLElement | null = anchor?.parentElement ?? null

  while (cur && cur !== card) {
    if (
      typeof cur.querySelector === 'function' &&
      cur.querySelector(NON_TRAILING_CONTAINER_MARKERS) !== null
    ) {
      break
    }
    trailingRoot = cur
    cur = cur.parentElement
  }

  if (!trailingRoot || typeof trailingRoot.querySelectorAll !== 'function') {
    return { trailingRoot, sendBtn: null, hasNativeCompanionStop: false }
  }

  const rawCandidates = Array.from(
    trailingRoot.querySelectorAll<HTMLButtonElement>('button[aria-busy]'),
  )
  const filtered = rawCandidates.filter(
    btn => typeof btn.closest !== 'function' || btn.closest(EXCLUDED_SEND_ANCESTORS) === null,
  )
  const sendBtn = filtered.length > 0 ? (filtered[filtered.length - 1] ?? null) : null

  const nativeStopCandidates = Array.from(
    trailingRoot.querySelectorAll<HTMLButtonElement>('button:not([aria-busy])'),
  ).filter(
    btn =>
      btn !== sendBtn &&
      (typeof btn.closest !== 'function' || btn.closest(EXCLUDED_SEND_ANCESTORS) === null) &&
      btn.querySelector('rect') !== null,
  )
  const hasNativeCompanionStop = nativeStopCandidates.length > 0

  return { trailingRoot, sendBtn, hasNativeCompanionStop }
}

interface DraftSyncHostSessionsSnapshot {
  readonly byId?: Readonly<Record<string, { readonly id: string; readonly cwd?: string } | undefined>>
}

interface DraftSyncHostWorkspacesSnapshot {
  readonly phase?: string
  readonly items?: readonly {
    readonly workspaceId: string
    readonly path?: string
    readonly sessionIds?: readonly string[]
  }[]
}

const NOOP_DRAFT_UNSUB = (): void => {}
const NOOP_DRAFT_SUB = (): (() => void) => NOOP_DRAFT_UNSUB

function getHostObservableFromCtx<T>(
  ctx: ApsisServiceLookupLike | undefined,
  serviceName: 'sessions' | 'workspaces',
): HostObservable<T> | undefined {
  if (!ctx || typeof ctx.get !== 'function') return undefined
  try {
    const svc = ctx.get(serviceName) as { readonly list?: HostObservable<T> } | undefined
    if (
      svc?.list &&
      typeof svc.list.getSnapshot === 'function' &&
      typeof svc.list.subscribe === 'function'
    ) {
      return svc.list
    }
    return undefined
  } catch {
    return undefined
  }
}

function useOptionalDraftHostObservable<T>(obs: HostObservable<T> | undefined): T | undefined {
  const subscribe = useCallback(
    (listener: () => void) => (obs ? obs.subscribe(listener) : NOOP_DRAFT_SUB()),
    [obs],
  )
  const getSnapshot = useCallback(() => (obs ? obs.getSnapshot() : undefined), [obs])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function isComposerBusyPhase(phase: string): boolean {
  return phase === 'sending' || phase === 'submitting' || phase === 'adjudicating'
}

interface ApsisComposerDraftSyncProps {
  readonly sessionId: string | undefined
  readonly sessionBlank: boolean
  readonly draft: string
  readonly attachmentCount: number
  readonly inputPhase: string
  readonly setDraft: ((text: string) => void) | undefined
  readonly draftStore: ApsisDraftStore
  readonly ctx: ApsisServiceLookupLike | undefined
  readonly hooks: ApsisStoreHooks | undefined
}

function ApsisComposerDraftSync({
  sessionId,
  sessionBlank,
  draft,
  attachmentCount,
  inputPhase,
  setDraft,
  draftStore,
  ctx,
  hooks,
}: ApsisComposerDraftSyncProps): null {
  const agentsSnapshot = hooks ? hooks.useAgents() : null
  const memorySnapshot = hooks ? hooks.useMemory() : null

  const sessionsObs = useMemo(
    () => getHostObservableFromCtx<DraftSyncHostSessionsSnapshot>(ctx, 'sessions'),
    [ctx],
  )
  const workspacesObs = useMemo(
    () => getHostObservableFromCtx<DraftSyncHostWorkspacesSnapshot>(ctx, 'workspaces'),
    [ctx],
  )
  const sessionsState = useOptionalDraftHostObservable(sessionsObs)
  const workspacesState = useOptionalDraftHostObservable(workspacesObs)

  const hasAgentClient = Boolean(hooks && readApsisClients(ctx).agentProfile)
  const agentsReady = !hasAgentClient || agentsSnapshot !== null
  const workspacesReady =
    !workspacesObs ||
    workspacesState === undefined ||
    workspacesState.phase === 'ready' ||
    Array.isArray(workspacesState.items)

  const homeKey = useMemo<string | null>(() => {
    if (!sessionId || !sessionBlank || !agentsReady || !workspacesReady) return null
    const resolvedAgent = resolveSessionAgentView({
      sessionId,
      sessionBlank: true,
      agentsSnapshot,
      memorySnapshot,
    })
    const agentId =
      resolvedAgent.agentId ??
      agentsSnapshot?.activeAgentId ??
      agentsSnapshot?.defaultAgentId ??
      'default'

    const sessionNorm = normalizeApsisSessionId(sessionId)
    let workspaceId: string | null = null
    if (sessionNorm && Array.isArray(workspacesState?.items)) {
      for (const ws of workspacesState.items) {
        if (
          Array.isArray(ws.sessionIds) &&
          ws.sessionIds.some(
            (sid: string) => sid === sessionId || normalizeApsisSessionId(sid) === sessionNorm,
          )
        ) {
          workspaceId = ws.workspaceId
          break
        }
      }
    }

    let cwd: string | null = null
    const byId = sessionsState?.byId
    if (byId) {
      const direct = byId[sessionId]
      if (direct?.cwd) {
        cwd = direct.cwd
      } else if (sessionNorm) {
        for (const s of Object.values(byId)) {
          if (s && normalizeApsisSessionId(s.id) === sessionNorm && s.cwd) {
            cwd = s.cwd
            break
          }
        }
      }
    }

    return buildHomeDraftKey(agentId, { workspaceId, cwd })
  }, [
    sessionId,
    sessionBlank,
    agentsReady,
    workspacesReady,
    agentsSnapshot,
    memorySnapshot,
    workspacesState,
    sessionsState,
  ])

  const setDraftRef = useRef(setDraft)
  setDraftRef.current = setDraft

  const activeHomeRef = useRef<{ readonly sessionId: string; readonly homeKey: string } | null>(null)
  const submittingHomeRef = useRef<{ readonly sessionId: string; readonly homeKey: string } | null>(
    null,
  )
  const suppressEchoRef = useRef<{
    readonly homeKey: string
    readonly expectedText: string
    readonly previousDraft: string
  } | null>(null)

  useEffect(() => {
    if (!sessionId) {
      activeHomeRef.current = null
      submittingHomeRef.current = null
      suppressEchoRef.current = null
      return
    }

    // 1. Existing non-blank session: report live draft state so drawer pencil updates immediately
    //    and clear any Home draft that just graduated from this exact sessionId on first turn.
    if (!sessionBlank) {
      const normCurrent = normalizeApsisSessionId(sessionId)
      if (
        submittingHomeRef.current &&
        normalizeApsisSessionId(submittingHomeRef.current.sessionId) === normCurrent
      ) {
        draftStore.clearHomeDraftByKey(submittingHomeRef.current.homeKey)
      }
      if (
        activeHomeRef.current &&
        normalizeApsisSessionId(activeHomeRef.current.sessionId) === normCurrent
      ) {
        draftStore.clearHomeDraftByKey(activeHomeRef.current.homeKey)
      }
      submittingHomeRef.current = null
      activeHomeRef.current = null
      suppressEchoRef.current = null
      draftStore.reportLiveSessionDraft(sessionId, draft, attachmentCount > 0)
      return
    }

    // 2. Blank Home new-session state: wait until agent/workspace context is ready.
    if (!homeKey) return

    if (isComposerBusyPhase(inputPhase)) {
      submittingHomeRef.current = { sessionId, homeKey }
      return
    }

    if (
      submittingHomeRef.current &&
      normalizeApsisSessionId(submittingHomeRef.current.sessionId) ===
        normalizeApsisSessionId(sessionId)
    ) {
      const submittedKey = submittingHomeRef.current.homeKey
      submittingHomeRef.current = null
      if (draft.trim().length === 0 && attachmentCount === 0) {
        draftStore.clearHomeDraftByKey(submittedKey)
      }
    }

    const prevActive = activeHomeRef.current
    const contextChanged =
      !prevActive || prevActive.sessionId !== sessionId || prevActive.homeKey !== homeKey

    if (contextChanged) {
      activeHomeRef.current = { sessionId, homeKey }
      const saved = draftStore.getHomeDraftByKey(homeKey)
      let targetText = ''
      if (saved !== undefined) {
        targetText = saved
      } else if (prevActive === null && !draftStore.hasAnyHomeDraft() && draft.trim().length > 0) {
        // Adopt legacy DSH blank-session draft on first boot into the active (partner, workspace) slot.
        draftStore.setHomeDraftByKey(homeKey, draft)
        targetText = draft
      }

      if (draft !== targetText && typeof setDraftRef.current === 'function') {
        suppressEchoRef.current = {
          homeKey,
          expectedText: targetText,
          previousDraft: draft,
        }
        setDraftRef.current(targetText)
      } else {
        suppressEchoRef.current = null
      }
      return
    }

    const pendingEcho = suppressEchoRef.current
    if (pendingEcho && pendingEcho.homeKey === homeKey) {
      if (draft === pendingEcho.expectedText) {
        suppressEchoRef.current = null
        return
      }
      if (draft === pendingEcho.previousDraft) {
        return
      }
      suppressEchoRef.current = null
    }

    draftStore.setHomeDraftByKey(homeKey, draft)
  }, [sessionId, sessionBlank, homeKey, draft, attachmentCount, inputPhase, draftStore])

  return null
}

export function createApsisComposerFxBridge(
  resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate,
  draftDeps?: ComposerDraftBridgeDeps,
  modelSetupGate?: ComposerModelSetupGate,
  streamingControls?: ComposerStreamingControlsDeps,
): (props: ComposerSlotRuntimeProps) => ReactNode {
  function ApsisComposerFxBridgeInner(props: ComposerSlotRuntimeProps): ReactNode {
    useEffect(() => {
      const actions = props.inputActions
      if (!actions?.persistDraft || typeof window === 'undefined') return
      const persist = (event: Event) => {
        try {
          actions.persistDraft?.()
        } catch {
          event.preventDefault()
        }
      }
      window.addEventListener('apsis:before-update', persist)
      return () => window.removeEventListener('apsis:before-update', persist)
    }, [props.inputActions])

    const t = resolveT(props.t)
    const sessionId = props.sessionId
    const anchorRef = useRef<HTMLSpanElement | null>(null)
    const mountedRef = useRef(true)
    const activeSessionIdRef = useRef<string | undefined>(sessionId)
    activeSessionIdRef.current = sessionId
    const sendBtnRef = useRef<HTMLButtonElement | null>(null)
    const waitingForMemoryRef = useRef(false)
    const memoryWaitSeqRef = useRef(0)

    const [cardEl, setCardEl] = useState<HTMLElement | null>(null)
    const [sendBtn, setSendBtn] = useState<HTMLButtonElement | null>(null)
    const [sendProxyHost, setSendProxyHost] = useState<HTMLSpanElement | null>(null)
    const [modelTriggerBtn, setModelTriggerBtn] = useState<HTMLButtonElement | null>(null)
    const [nativeBtnState, setNativeBtnState] = useState<NativeSendBtnState>(DEFAULT_NATIVE_BTN_STATE)
    const [hasNativeCompanionStop, setHasNativeCompanionStop] = useState(false)
    const [waitingForMemory, setWaitingForMemory] = useState(false)
    const [stoppingCompanion, setStoppingCompanion] = useState(false)
    const [companionStopError, setCompanionStopError] = useState<string | null>(null)
    const [showDoubleEscHint, setShowDoubleEscHint] = useState(false)
    const stopErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

    useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
        if (stopErrorTimerRef.current !== null) {
          clearTimeout(stopErrorTimerRef.current)
          stopErrorTimerRef.current = null
        }
      }
    }, [])

    useEffect(() => {
      memoryWaitSeqRef.current += 1
      waitingForMemoryRef.current = false
      setWaitingForMemory(false)
      setCompanionStopError(null)
    }, [sessionId])

    const memorySwitchPending = useSyncExternalStore(
      subscribeSessionMemorySync,
      () => hasPendingSessionMemorySwitch(sessionId),
      () => false,
    )

    // Subscribe to DSH session, input, continuation, and live chat phase.
    // Hook presence is invariant for this keyed inner instance (outer wrapper keys on hook signature).
    const running =
      typeof props.useSession === 'function' ? Boolean(props.useSession(s => s?.running)) : false
    const sessionBlank =
      typeof props.useSession === 'function' ? Boolean(props.useSession(s => s?.blank)) : false
    const draft =
      typeof props.useInput === 'function' ? (props.useInput(s => s?.draft) ?? '') : ''
    const attachmentIds =
      typeof props.useInput === 'function'
        ? (props.useInput(s => s?.attachmentIds) ?? EMPTY_ATTACHMENT_IDS)
        : EMPTY_ATTACHMENT_IDS
    const attachmentCount = attachmentIds.length
    const inputPhase =
      typeof props.useInput === 'function' ? (props.useInput(s => s?.phase) ?? 'plain') : 'plain'
    const continuationSeq =
      typeof props.useProjection === 'function'
        ? props.useProjection<unknown>('conversationContinuation', v => v)
        : undefined
    const livePhase =
      typeof props.useChat === 'function'
        ? props.useChat(snapshot => deriveLiveTurnPhase(snapshot, running))
        : deriveLiveTurnPhase(undefined, running)

    const hasSendableText = draft.trim().length > 0 || attachmentCount > 0
    const draftSignature = `${draft}\u0000${attachmentIds.join(',')}`
    const draftSignatureRef = useRef(draftSignature)
    draftSignatureRef.current = draftSignature

    const isSending =
      nativeBtnState.ariaBusy || inputPhase === 'sending' || inputPhase === 'submitting'
    const isStopMode =
      running && !isSending && (nativeBtnState.hasStopRect || !hasSendableText)
    const isRetryMode =
      !running &&
      !isSending &&
      !hasSendableText &&
      continuationSeq !== null &&
      continuationSeq !== undefined &&
      !nativeBtnState.disabled

    const buttonMode: ApsisMetalSendMode = isStopMode
      ? 'stop'
      : isRetryMode
        ? 'retry'
        : 'send'

    const buttonModeRef = useRef<ApsisMetalSendMode>(buttonMode)
    buttonModeRef.current = buttonMode
    const nativeDisabledRef = useRef<boolean>(nativeBtnState.disabled)
    nativeDisabledRef.current = nativeBtnState.disabled
    const draftTextRef = useRef<string>(draft)
    draftTextRef.current = draft

    const fxStage = useMemo(
      () =>
        resolveChatFxStage({
          running,
          hasSendableText,
          phase: livePhase.phase,
        }),
      [running, hasSendableText, livePhase.phase],
    )

    // Discover [data-composer-card], native Send/Stop button, and model trigger pill;
    // re-bind safely if InputBar re-renders and clean up all stamped attributes on teardown.
    useIsomorphicLayoutEffect(() => {
      const card = anchorRef.current?.closest<HTMLElement>('[data-composer-card]') ?? null
      setCardEl(card)
      if (!card) return

      card.setAttribute('data-apsis-beam-host', 'true')
      const conversationContentEl =
        typeof card.closest === 'function'
          ? card.closest<HTMLElement>('[data-conversation-content]')
          : null
      conversationContentEl?.setAttribute('data-apsis-has-composer-seat', 'true')

      let boundSendBtn: HTMLButtonElement | null = null
      let proxyHost: HTMLSpanElement | null = null

      const detachSendProxy = (): void => {
        if (boundSendBtn) {
          boundSendBtn.removeAttribute('data-apsis-native-send-hidden')
          boundSendBtn = null
        }
        if (proxyHost) {
          proxyHost.remove()
          proxyHost = null
        }
        sendBtnRef.current = null
      }

      const syncDomTargets = (): void => {
        const {
          trailingRoot,
          sendBtn: nextSendBtn,
          hasNativeCompanionStop: nextNativeStop,
        } = findTrailingSendButton(anchorRef.current, card)
        const nextModelBtn =
          trailingRoot?.querySelector<HTMLButtonElement>(MODEL_TRIGGER_SELECTOR) ??
          card.querySelector<HTMLButtonElement>(MODEL_TRIGGER_SELECTOR)

        if (nextSendBtn !== boundSendBtn) {
          detachSendProxy()
          if (nextSendBtn && nextSendBtn.parentElement) {
            boundSendBtn = nextSendBtn
            boundSendBtn.setAttribute('data-apsis-native-send-hidden', 'true')
            proxyHost = document.createElement('span')
            proxyHost.className = styles.sendProxyHost ?? ''
            proxyHost.setAttribute('data-apsis-send-proxy', 'true')
            boundSendBtn.insertAdjacentElement('afterend', proxyHost)
          }
          sendBtnRef.current = boundSendBtn
          setSendBtn(boundSendBtn)
          setSendProxyHost(proxyHost)
        } else if (boundSendBtn && proxyHost && !proxyHost.isConnected && boundSendBtn.parentElement) {
          boundSendBtn.insertAdjacentElement('afterend', proxyHost)
        }

        setModelTriggerBtn(prev => (prev === nextModelBtn ? prev : nextModelBtn))
        setHasNativeCompanionStop(prev => (prev === nextNativeStop ? prev : nextNativeStop))

        const nextBtnState = readNativeSendBtnState(boundSendBtn)
        setNativeBtnState(prev => (sameNativeSendBtnState(prev, nextBtnState) ? prev : nextBtnState))
      }

      syncDomTargets()

      let observer: MutationObserver | null = null
      if (typeof MutationObserver !== 'undefined') {
        observer = new MutationObserver(() => {
          syncDomTargets()
        })
        observer.observe(card, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['disabled', 'aria-busy', 'aria-label', 'data-sending'],
        })
      }

      return () => {
        observer?.disconnect()
        detachSendProxy()
        card.removeAttribute('data-apsis-beam-host')
        conversationContentEl?.removeAttribute('data-apsis-has-composer-seat')
        setSendBtn(null)
        setSendProxyHost(null)
        setModelTriggerBtn(null)
        setCardEl(null)
      }
    }, [])

    const isBeamStreaming = fxStage.stage === 'streaming'
    // Stamp explicit `data-apsis-beam-on="true"` onto `[data-composer-seat]` and
    // `[data-conversation-content]` so Rule 2a / 15 dim the warm pool with zero ancestor `:has()`.
    useIsomorphicLayoutEffect(() => {
      if (!cardEl || !isBeamStreaming || typeof cardEl.closest !== 'function') return
      const seatEl = cardEl.closest<HTMLElement>('[data-composer-seat]')
      const contentEl = cardEl.closest<HTMLElement>('[data-conversation-content]')
      seatEl?.setAttribute('data-apsis-beam-on', 'true')
      contentEl?.setAttribute('data-apsis-beam-on', 'true')
      return () => {
        seatEl?.removeAttribute('data-apsis-beam-on')
        contentEl?.removeAttribute('data-apsis-beam-on')
      }
    }, [cardEl, isBeamStreaming])

    // Create a fresh RefObject whenever the model trigger element identity changes so
    // ApsisMetalSend re-binds its chromatic reflection target cleanly.
    const modelTriggerRef = useMemo<RefObject<HTMLElement | null>>(
      () => ({ current: modelTriggerBtn }),
      [modelTriggerBtn],
    )

    const handleKeepFocus = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
      event.preventDefault()
    }, [])

    const isSlashCommandDraft = (raw: string): boolean =>
      /^\/[a-zA-Z][\w-]*(?:\s|$)/u.test(raw.trimStart())

    const dispatchSendWithMemoryGate = useCallback(() => {
      if (
        buttonModeRef.current === 'send' &&
        modelSetupGate?.needsSetup() &&
        !isSlashCommandDraft(draftTextRef.current)
      ) {
        modelSetupGate.requestSetup()
        return
      }
      const targetSessionId = activeSessionIdRef.current
      const pendingVersionPreview =
        typeof streamingControls?.onActivateTurnVersion === 'function'
          ? getActiveTurnVersionPreview(targetSessionId)
          : null
      const needsMemoryWait = hasPendingSessionMemorySwitch(targetSessionId)
      if (!needsMemoryWait && !pendingVersionPreview) {
        const currentSendBtn = sendBtnRef.current
        if (currentSendBtn && !currentSendBtn.disabled) {
          currentSendBtn.click()
        }
        return
      }

      if (buttonModeRef.current !== 'send' || nativeDisabledRef.current) return
      if (waitingForMemoryRef.current) return

      const expectedSessionId = targetSessionId
      const expectedDraftSignature = draftSignatureRef.current
      const expectedMode = 'send' as const

      waitingForMemoryRef.current = true
      const seq = ++memoryWaitSeqRef.current
      setWaitingForMemory(true)
      setCompanionStopError(null)

      void (async () => {
        if (needsMemoryWait) {
          await waitForSessionMemorySwitch(expectedSessionId)
        }
        if (!mountedRef.current || activeSessionIdRef.current !== expectedSessionId) return
        if (memoryWaitSeqRef.current !== seq) return
        // Do not silently dispatch under the wrong mode when switching (e.g. to incognito) failed.
        if (getSessionMemoryError(expectedSessionId) !== null) return
        // Abort if the user edited/replaced the draft or attachments while waiting.
        if (draftSignatureRef.current !== expectedDraftSignature) return
        // Abort if the primary button flipped away from 'send' (e.g. to 'stop') or became disabled.
        if (buttonModeRef.current !== expectedMode || nativeDisabledRef.current) return
        // Re-check zero-model gate after async memory-switch wait so deleting models mid-wait cannot bypass onboarding.
        if (modelSetupGate?.needsSetup() && !isSlashCommandDraft(draftTextRef.current)) {
          modelSetupGate.requestSetup()
          return
        }

        const latestPreview = getActiveTurnVersionPreview(expectedSessionId)
        let activatedVersion = false
        if (
          latestPreview &&
          expectedSessionId &&
          typeof streamingControls?.onActivateTurnVersion === 'function'
        ) {
          try {
            await streamingControls.onActivateTurnVersion(expectedSessionId, latestPreview.version)
            activatedVersion = true
          } catch (err) {
            if (!mountedRef.current || activeSessionIdRef.current !== expectedSessionId) return
            const msg =
              err instanceof Error && err.message.trim().length > 0
                ? sanitizeApsisDiagnosticText(err.message.trim())
                : t('chat.message.versionActivateFailed')
            setCompanionStopError(msg)
            if (stopErrorTimerRef.current !== null) {
              clearTimeout(stopErrorTimerRef.current)
            }
            stopErrorTimerRef.current = setTimeout(() => {
              stopErrorTimerRef.current = null
              if (mountedRef.current) setCompanionStopError(null)
            }, 4000)
            return
          }
        }

        if (!mountedRef.current || activeSessionIdRef.current !== expectedSessionId) {
          if (activatedVersion) clearTurnVersionPreviewForSession(expectedSessionId)
          return
        }
        if (memoryWaitSeqRef.current !== seq) {
          if (activatedVersion) clearTurnVersionPreviewForSession(expectedSessionId)
          return
        }
        if (
          draftSignatureRef.current !== expectedDraftSignature ||
          buttonModeRef.current !== expectedMode ||
          nativeDisabledRef.current
        ) {
          if (activatedVersion) clearTurnVersionPreviewForSession(expectedSessionId)
          return
        }
        if (modelSetupGate?.needsSetup() && !isSlashCommandDraft(draftTextRef.current)) {
          if (activatedVersion) clearTurnVersionPreviewForSession(expectedSessionId)
          modelSetupGate.requestSetup()
          return
        }

        const currentSendBtn = sendBtnRef.current
        if (!currentSendBtn || currentSendBtn.disabled) {
          if (activatedVersion) clearTurnVersionPreviewForSession(expectedSessionId)
          return
        }
        if (
          typeof currentSendBtn.querySelector === 'function' &&
          currentSendBtn.querySelector('rect') !== null
        ) {
          if (activatedVersion) clearTurnVersionPreviewForSession(expectedSessionId)
          return
        }
        currentSendBtn.click()
      })().finally(() => {
        if (memoryWaitSeqRef.current === seq) {
          waitingForMemoryRef.current = false
          if (mountedRef.current) {
            setWaitingForMemory(false)
          }
        }
      })
    }, [t])

    // Gate Enter / Ctrl+Enter / Meta+Enter at capture phase while `set_session_mode` is in flight
    // so the first prompt never races ahead of an incognito/readonly switch, while leaving slash
    // command overlays and expanded popup menus untouched.
    useEffect(() => {
      if (!cardEl || typeof cardEl.addEventListener !== 'function') return
      const onKeyDownCapture = (event: KeyboardEvent): void => {
        if (event.key !== 'Enter') return
        if (event.isComposing || event.keyCode === 229) return
        if (event.shiftKey || event.altKey) return
        const target = event.target as Element | null
        if (
          target &&
          typeof target.closest === 'function' &&
          target.closest('button, [role="menuitem"], [role="option"], [data-composer-overlay]')
        ) {
          return
        }
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null
        if (hasExpandedPopupControl(target) || hasExpandedPopupControl(activeEl)) {
          return
        }
        if (
          typeof cardEl.querySelector === 'function' &&
          cardEl.querySelector(OPEN_COMPOSER_OVERLAY_SELECTOR) !== null
        ) {
          return
        }
        if (buttonModeRef.current !== 'send' || nativeDisabledRef.current) return
        if (
          modelSetupGate?.needsSetup() &&
          !isSlashCommandDraft(draftTextRef.current)
        ) {
          event.preventDefault()
          event.stopImmediatePropagation()
          modelSetupGate.requestSetup()
          return
        }
        const sid = activeSessionIdRef.current
        const hasPendingVersionActivation =
          typeof streamingControls?.onActivateTurnVersion === 'function' &&
          getActiveTurnVersionPreview(sid) !== null
        if (
          !hasPendingSessionMemorySwitch(sid) &&
          !hasPendingVersionActivation &&
          !waitingForMemoryRef.current
        ) {
          return
        }
        event.preventDefault()
        event.stopImmediatePropagation()
        dispatchSendWithMemoryGate()
      }
      cardEl.addEventListener('keydown', onKeyDownCapture, true)
      return () => {
        cardEl.removeEventListener('keydown', onKeyDownCapture, true)
      }
    }, [cardEl, dispatchSendWithMemoryGate])

    useEffect(() => {
      if (!running) {
        setStoppingCompanion(false)
        setCompanionStopError(null)
        setShowDoubleEscHint(false)
      }
    }, [running, sessionId])

    // UX-3: Quiet floating "Press Esc again to stop" pill on the 1st eligible Escape press while streaming.
    // Runs in bubble phase so consumed Escape presses (`defaultPrevented`) never arm the hint,
    // disarms on blur/focus-leave/pending interactions/session or phase transitions, and tracks
    // the host's actual `stopSequenceMs` deadline honestly.
    useEffect(() => {
      if (!running || !cardEl || typeof document === 'undefined') {
        setShowDoubleEscHint(false)
        return
      }

      let timer: ReturnType<typeof setTimeout> | null = null
      let armedUntil = 0
      const clearTimer = (): void => {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
      }
      const disarm = (): void => {
        clearTimer()
        armedUntil = 0
        setShowDoubleEscHint(false)
      }

      const cardScope =
        cardEl.closest('[data-conversation-session]') ??
        cardEl.closest('[data-conversation-content]')

      const hasPendingInteraction = (): boolean => {
        const scopeRoot = cardScope ?? document
        return scopeRoot.querySelector(PENDING_INTERACTION_SELECTOR) !== null
      }

      const onKeyDown = (event: KeyboardEvent): void => {
        if (event.repeat || event.isComposing || event.keyCode === 229) return
        if (event.key !== 'Escape' && event.code !== 'Escape') {
          if (armedUntil > 0) disarm()
          return
        }
        if (event.defaultPrevented) {
          if (armedUntil > 0) disarm()
          return
        }
        if (event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) {
          if (armedUntil > 0) disarm()
          return
        }

        const rawTarget = event.target as { readonly closest?: unknown } | null
        const target =
          rawTarget && typeof rawTarget.closest === 'function' ? (rawTarget as Element) : null
        if (!target) {
          disarm()
          return
        }
        if (target.closest(DOUBLE_ESC_EXCLUDED_ANCESTORS) !== null) {
          disarm()
          return
        }
        if (hasPendingInteraction()) {
          disarm()
          return
        }
        if (hasExpandedPopupControl(target) || hasExpandedPopupControl(document.activeElement)) {
          disarm()
          return
        }
        if (
          typeof cardEl.querySelector === 'function' &&
          cardEl.querySelector(OPEN_COMPOSER_OVERLAY_SELECTOR) !== null
        ) {
          disarm()
          return
        }

        const targetScope =
          target.closest('[data-conversation-session]') ??
          target.closest('[data-conversation-content]')
        if (cardScope && targetScope !== cardScope && !cardEl.contains(target)) {
          disarm()
          return
        }

        const now = Date.now()
        if (armedUntil > 0 && now <= armedUntil) {
          // Second Escape inside sequence window triggers DSH's stop shortcut; dismiss hint immediately.
          disarm()
          return
        }

        const seqMs = Math.max(
          200,
          streamingControls?.getStopSequenceMs?.() ?? DEFAULT_STOP_SEQUENCE_MS,
        )
        armedUntil = now + seqMs
        setShowDoubleEscHint(true)
        clearTimer()
        timer = setTimeout(() => {
          timer = null
          armedUntil = 0
          if (mountedRef.current) setShowDoubleEscHint(false)
        }, seqMs + DOUBLE_ESC_HINT_GRACE_MS)
      }

      const onFocusIn = (event: FocusEvent): void => {
        if (armedUntil === 0) return
        const rawTarget = event.target as { readonly closest?: unknown } | null
        const target =
          rawTarget && typeof rawTarget.closest === 'function' ? (rawTarget as Element) : null
        if (!target) {
          disarm()
          return
        }
        if (target.closest(DOUBLE_ESC_EXCLUDED_ANCESTORS) !== null) {
          disarm()
          return
        }
        const targetScope =
          target.closest('[data-conversation-session]') ??
          target.closest('[data-conversation-content]')
        if (cardScope && targetScope !== cardScope && !cardEl.contains(target)) {
          disarm()
        }
      }

      const onWindowBlur = (): void => {
        if (armedUntil > 0) disarm()
      }

      document.addEventListener('keydown', onKeyDown, false)
      document.addEventListener('focusin', onFocusIn, true)
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('blur', onWindowBlur)
      }
      return () => {
        document.removeEventListener('keydown', onKeyDown, false)
        document.removeEventListener('focusin', onFocusIn, true)
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('blur', onWindowBlur)
        }
        clearTimer()
        setShowDoubleEscHint(false)
      }
    }, [running, sessionId, livePhase.phase, cardEl, streamingControls])

    const handleStopClick = useCallback(() => {
      sendBtnRef.current?.click()
    }, [])

    const handleCompanionStopClick = useCallback(() => {
      const sid = activeSessionIdRef.current
      if (!sid || stoppingCompanion || !streamingControls?.onStopSession) return
      setStoppingCompanion(true)
      setCompanionStopError(null)
      void Promise.resolve(streamingControls.onStopSession(sid))
        .catch(() => {
          if (!mountedRef.current || activeSessionIdRef.current !== sid) return
          setCompanionStopError(t('chat.composer.stopFailed'))
          if (stopErrorTimerRef.current !== null) {
            clearTimeout(stopErrorTimerRef.current)
          }
          stopErrorTimerRef.current = setTimeout(() => {
            stopErrorTimerRef.current = null
            if (mountedRef.current) setCompanionStopError(null)
          }, COMPANION_STOP_ERROR_MS)
        })
        .finally(() => {
          if (mountedRef.current) setStoppingCompanion(false)
        })
    }, [stoppingCompanion, streamingControls, t])

    const showCompanionStop =
      running &&
      hasSendableText &&
      !isStopMode &&
      !isSending &&
      !hasNativeCompanionStop &&
      Boolean(sessionId) &&
      typeof streamingControls?.onStopSession === 'function'

    const isMemoryGateBusy = buttonMode !== 'stop' && (memorySwitchPending || waitingForMemory)
    const proxyDisabled =
      nativeBtnState.disabled || (buttonMode !== 'stop' && waitingForMemory)

    const canSend = isRetryMode
      ? !proxyDisabled
      : hasSendableText && !proxyDisabled && !isSending

    const onboarding = modelSetupGate?.getController?.()
    const proxyTitle =
      nativeBtnState.ariaLabel ||
      (running && hasSendableText && !isStopMode ? t('chat.composer.queueHint') : undefined)

    return (
      <>
        <span ref={anchorRef} className={styles.anchor} aria-hidden="true" />
        <ApsisMetalContextKeeper />
        {onboarding && sessionId && cardEl && props.inputActions?.captureInsertion && props.inputActions.insertText ? (
          <FirstChatStarters
            controller={onboarding}
            sessionId={sessionId}
            blank={sessionBlank}
            running={running}
            occupied={draft.length > 0 || attachmentCount > 0 || isComposerBusyPhase(inputPhase)}
            card={cardEl}
            actions={props.inputActions}
            t={t}
          />
        ) : null}
        {draftDeps ? (
          <ApsisComposerDraftSync
            sessionId={sessionId}
            sessionBlank={sessionBlank}
            draft={draft}
            attachmentCount={attachmentCount}
            inputPhase={inputPhase}
            setDraft={props.inputActions?.setDraft}
            draftStore={draftDeps.draftStore}
            ctx={draftDeps.ctx}
            hooks={draftDeps.hooks}
          />
        ) : null}

        {cardEl && typeof document !== 'undefined'
          ? createPortal(
              <>
                <ApsisBorderBeam overlayOnly active={fxStage.stage === 'streaming'} />
                {showDoubleEscHint || companionStopError ? (
                  <div
                    className={styles.doubleEscPill}
                    role={companionStopError ? 'alert' : 'status'}
                    aria-live="polite"
                    data-apsis-double-esc-hint={showDoubleEscHint ? 'true' : undefined}
                    data-apsis-stop-error={companionStopError ? 'true' : undefined}
                  >
                    {companionStopError ?? t('chat.composer.doubleEscHint')}
                  </div>
                ) : null}
              </>,
              cardEl,
            )
          : null}

        {sendProxyHost && sendBtn && typeof document !== 'undefined'
          ? createPortal(
              <>
                {showCompanionStop ? (
                  <button
                    type="button"
                    className={styles.companionStopBtn}
                    onMouseDown={handleKeepFocus}
                    onClick={handleCompanionStopClick}
                    disabled={stoppingCompanion}
                    aria-label={t('chat.composer.stopNow')}
                    title={t('chat.composer.stopNow')}
                    data-apsis-companion-stop="true"
                  >
                    {STOP_SQUARE_ICON}
                  </button>
                ) : null}
                <ApsisMetalSend
                  canSend={canSend}
                  running={running}
                  mode={buttonMode}
                  disabled={proxyDisabled}
                  ariaBusy={isSending || isMemoryGateBusy}
                  reflectTargetRef={modelTriggerRef}
                  onMouseDown={handleKeepFocus}
                  onSend={dispatchSendWithMemoryGate}
                  onStop={handleStopClick}
                  sendLabel={t('chat.composer.send')}
                  stopLabel={t('chat.composer.stop')}
                  retryLabel={t('chat.composer.retryFailed')}
                  {...(proxyTitle ? { title: proxyTitle } : {})}
                />
              </>,
              sendProxyHost,
            )
          : null}
      </>
    )
  }

  return function ApsisComposerFxBridge(props: ComposerSlotRuntimeProps): ReactNode {
    const hookKey = `${Number(Boolean(props.sessionId))}:${Number(typeof props.useSession === 'function')}:${Number(typeof props.useInput === 'function')}:${Number(typeof props.useProjection === 'function')}:${Number(typeof props.useChat === 'function')}`
    return <ApsisComposerFxBridgeInner key={hookKey} {...props} />
  }
}
