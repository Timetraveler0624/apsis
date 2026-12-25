import { createElement, type ReactElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {
  ShortcutBinding,
  ShortcutCommand,
  ShortcutCommandId,
  Shortcuts,
} from '@deepseek-ai/dsh-client-shortcuts/client'
import type { CommandContribution, CommandUiContract } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { ApsisUiMode, ApsisUiModeStatus, ApsisUiModeSwitchResult } from '../types.js'
import type { CoreInfraLocaleKey } from './locales.js'

export const UI_MODE_ENDPOINT = '/api/apsis/ui-mode'
export const UI_MODE_SLASH_COMMAND_NAME = 'ui-mode'
export const UI_MODE_SHORTCUT_ID = 'apsis.ui.toggle' as ShortcutCommandId
export const APSIS_SIDEBAR_SLOT_NAME = 'apsis.slot.sidebar'
export const SIDEBAR_FOOTER_ACTION_SLOT_NAME = 'sidebar.footer.action'
export const RETURN_TO_APSIS_SIDEBAR_ENTRY_ID = 'apsis-return-to-apsis'
export const RETURN_TO_APSIS_SIDEBAR_ENTRY_ORDER = 10

/**
 * Priority for the transient `'root'` transition bridge.
 * Verified against `dsh-client-ui-slots@0.2.2-rc.3`: entries sort ascending by numeric
 * priority (lowest renders), so `10_000` never shadows `ui-layout` or `apsis-ui-shell`
 * (priority `0`) and only prevents `RootOutlet` from throwing `SlotAssemblyError` while
 * `ClientEntries.reconcile()` disposes one `'root'` plugin before mounting its replacement.
 */
export const ROOT_TRANSITION_BRIDGE_PRIORITY = 10_000

/**
 * Default binding for `apsis.ui.toggle`:
 * - Windows/Linux: `Ctrl+Alt+Shift+U`
 * - macOS: `⌘⌥⇧U` (`Meta+Alt+Shift+U`)
 * Avoids desktop global hotkey (`Alt+Shift+S`), every DSH shortcut (including `session.toggleRead` on
 * `Primary+Shift+U`), macOS browser View Source (`⌘⌥U`), and passes `isWebBindingAllowed` on web.
 * `web:linux` is intentionally omitted (matching all DSH host commands) so Linux web stays valid and rebindable.
 */
export const UI_MODE_SHORTCUT_DEFAULTS: ShortcutCommand['defaults'] = Object.freeze({
  'desktop:macos': { code: 'KeyU', modifiers: ['primary', 'alt', 'shift'] } satisfies ShortcutBinding,
  'desktop:windows': { code: 'KeyU', modifiers: ['primary', 'alt', 'shift'] } satisfies ShortcutBinding,
  'desktop:linux': { code: 'KeyU', modifiers: ['primary', 'alt', 'shift'] } satisfies ShortcutBinding,
  'web:macos': { code: 'KeyU', modifiers: ['primary', 'alt', 'shift'] } satisfies ShortcutBinding,
  'web:windows': { code: 'KeyU', modifiers: ['primary', 'alt', 'shift'] } satisfies ShortcutBinding,
})

const APSIS_ROOT_SHELL_SELECTOR = '[data-apsis-root-shell="active"]'

const UI_MODE_SHORTCUT_ALIASES: readonly string[] = Object.freeze([
  'apsis',
  'native',
  'ui mode',
  'switch ui',
  'toggle ui',
  '切换到 Apsis 界面',
  '切换到原生界面',
  'Switch to Apsis UI',
  'Switch to native UI',
])

const UI_MODE_ALLOWED_MODALS: readonly string[] = Object.freeze([
  'settings',
  'shortcuts',
  'sidebar',
  'platform',
  'other',
])

export interface UiModeClientBridgeOptions {
  readonly fetchImpl?: typeof fetch
  readonly getDocument?: () => Document | undefined
  readonly onWarn?: (message: string, err?: unknown) => void
}

export interface UiModeClientState {
  readonly mode: ApsisUiMode
  readonly switching: boolean
  readonly error: string | null
}

export interface UiModeClientBridge {
  /** Synchronously read current UI mode (DOM-aware with Host-synced cache). */
  getCurrentMode(): ApsisUiMode
  /** Synchronously read reactive UI mode state snapshot (stable reference for useSyncExternalStore). */
  getState(): UiModeClientState
  /** Subscribe to mode, switching, and error state transitions. */
  subscribe(listener: () => void): () => void
  /** Refresh cached mode from `GET /api/apsis/ui-mode`. */
  syncMode(): Promise<ApsisUiMode>
  /** Switch to a target UI mode (or toggle from authoritative current mode when omitted). */
  switchMode(targetMode?: ApsisUiMode): Promise<ApsisUiModeSwitchResult | null>
  /** Dispose internal state and ignore subsequent async responses. */
  dispose(): void
}

function isApsisMode(value: unknown): value is ApsisUiMode {
  return value === 'apsis' || value === 'native'
}

export function createUiModeClientBridge(options: UiModeClientBridgeOptions = {}): UiModeClientBridge {
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const getDoc = options.getDocument ?? (() => (typeof document === 'undefined' ? undefined : document))
  const warn =
    options.onWarn ??
    ((message: string, err?: unknown) => {
      if (err !== undefined) {
        console.warn(`[apsis-core-infra] ${message}`, err)
      } else {
        console.warn(`[apsis-core-infra] ${message}`)
      }
    })

  let disposed = false
  let cachedMode: ApsisUiMode = 'native'
  let sawApsisShellInDom = false
  let switching = false
  let lastError: string | null = null
  let requestSeq = 0
  let inFlightSwitch: Promise<ApsisUiModeSwitchResult | null> | null = null
  const listeners = new Set<() => void>()

  const hasApsisRootShellInDom = (): boolean | null => {
    const doc = getDoc()
    if (!doc || typeof doc.querySelector !== 'function') return null
    return doc.querySelector(APSIS_ROOT_SHELL_SELECTOR) !== null
  }

  const getCurrentMode = (): ApsisUiMode => {
    const domActive = hasApsisRootShellInDom()
    if (domActive === true) {
      sawApsisShellInDom = true
      cachedMode = 'apsis'
      return 'apsis'
    }
    if (domActive === false && sawApsisShellInDom) {
      sawApsisShellInDom = false
      cachedMode = 'native'
      return 'native'
    }
    return cachedMode
  }

  let snapshot: UiModeClientState = Object.freeze({
    mode: getCurrentMode(),
    switching: false,
    error: null,
  })

  const refreshSnapshot = (): boolean => {
    const mode = getCurrentMode()
    if (
      snapshot.mode === mode &&
      snapshot.switching === switching &&
      snapshot.error === lastError
    ) {
      return false
    }
    snapshot = Object.freeze({
      mode,
      switching,
      error: lastError,
    })
    return true
  }

  const notifyListeners = (): void => {
    if (disposed || listeners.size === 0) return
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // Isolate subscriber exceptions from bridge state transitions
      }
    }
  }

  const commitState = (): void => {
    if (refreshSnapshot()) {
      notifyListeners()
    }
  }

  const getState = (): UiModeClientState => {
    refreshSnapshot()
    return snapshot
  }

  const subscribe = (listener: () => void): (() => void) => {
    if (disposed) return () => {}
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  const syncMode = async (): Promise<ApsisUiMode> => {
    if (disposed) return getCurrentMode()
    const seq = ++requestSeq
    if (lastError !== null) {
      lastError = null
      commitState()
    }
    if (typeof fetchFn !== 'function') return getCurrentMode()
    try {
      const resp = await fetchFn(UI_MODE_ENDPOINT, {
        method: 'GET',
        credentials: 'same-origin',
      })
      if (disposed || seq !== requestSeq || !resp.ok) return getCurrentMode()
      const data = (await resp.json()) as Partial<ApsisUiModeStatus>
      if (!disposed && seq === requestSeq && isApsisMode(data?.mode)) {
        cachedMode = data.mode
        sawApsisShellInDom = data.mode === 'apsis' && hasApsisRootShellInDom() === true
        commitState()
      }
    } catch {
      // Non-fatal; fall back to DOM / cached state
    }
    return getCurrentMode()
  }

  const switchMode = (explicitTarget?: ApsisUiMode): Promise<ApsisUiModeSwitchResult | null> => {
    if (disposed || typeof fetchFn !== 'function') return Promise.resolve(null)
    if (inFlightSwitch) return inFlightSwitch

    // Invalidate any earlier in-flight GET syncMode() so stale responses cannot overwrite this switch
    requestSeq += 1
    switching = true
    lastError = null
    commitState()

    const run = (async (): Promise<ApsisUiModeSwitchResult | null> => {
      try {
        const current = explicitTarget !== undefined ? getCurrentMode() : await syncMode()
        if (disposed) return null
        const targetMode: ApsisUiMode = explicitTarget ?? (current === 'apsis' ? 'native' : 'apsis')

        // Bump again right before POST so any GET started concurrently with syncMode cannot win later
        requestSeq += 1
        const resp = await fetchFn(UI_MODE_ENDPOINT, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'setUiMode', mode: targetMode }),
        })
        const payload = (await resp.json().catch(() => null)) as
          | { ok?: boolean; result?: ApsisUiModeSwitchResult; error?: string }
          | null

        if (!resp.ok || !payload?.ok || !payload.result) {
          const detail =
            typeof payload?.error === 'string' && payload.error.trim().length > 0
              ? payload.error.trim()
              : `HTTP ${String(resp.status)}`
          const errorMessage = `Failed to switch UI mode to "${targetMode}": ${detail}`
          warn(errorMessage)
          if (!disposed) {
            lastError = errorMessage
          }
          return null
        }

        if (!disposed && isApsisMode(payload.result.mode)) {
          // Bump at commit so any GET that started while POST was in flight is also ignored
          requestSeq += 1
          cachedMode = payload.result.mode
          sawApsisShellInDom = payload.result.mode === 'apsis' && hasApsisRootShellInDom() === true
          lastError = null
        }
        return payload.result
      } catch (err) {
        warn('UI mode switch request failed', err)
        if (!disposed) {
          const detail =
            err instanceof Error && err.message.trim().length > 0
              ? err.message.trim()
              : String(err || 'Network error')
          lastError = `UI mode switch request failed: ${detail}`
        }
        return null
      } finally {
        inFlightSwitch = null
        switching = false
        if (!disposed) {
          commitState()
        }
      }
    })()

    inFlightSwitch = run
    return run
  }

  return {
    getCurrentMode,
    getState,
    subscribe,
    syncMode,
    switchMode,
    dispose() {
      disposed = true
      requestSeq += 1
      listeners.clear()
    },
  }
}

export interface SlotsInspectionLike {
  spec?(slotName: never): unknown
  entries?(slotName: never): readonly {
    readonly children?: Readonly<Record<string, unknown>> | undefined
  }[]
}

interface ErasedSlotsInspection {
  spec?(slotName: string): unknown
  entries?(slotName: string): readonly {
    readonly children?: Readonly<Record<string, unknown>> | undefined
  }[]
}

function isApsisShellDeclaredInSlots(slots: SlotsInspectionLike | null | undefined): boolean {
  if (!slots) return false
  const erased = slots as unknown as ErasedSlotsInspection
  if (typeof erased.spec === 'function') {
    try {
      if (erased.spec(APSIS_SIDEBAR_SLOT_NAME) !== undefined) {
        return true
      }
    } catch {
      // Ignore stub errors
    }
  }
  if (typeof erased.entries === 'function') {
    try {
      const rootEntries = erased.entries('root')
      if (Array.isArray(rootEntries)) {
        for (const entry of rootEntries) {
          if (
            entry &&
            typeof entry === 'object' &&
            entry.children &&
            Object.prototype.hasOwnProperty.call(entry.children, APSIS_SIDEBAR_SLOT_NAME) &&
            entry.children[APSIS_SIDEBAR_SLOT_NAME] !== undefined
          ) {
            return true
          }
        }
      }
    } catch {
      // Ignore stub errors
    }
  }
  return false
}

function isApsisRootShellMountedInDom(
  getDocument?: () => Pick<Document, 'querySelector'> | undefined,
): boolean {
  const doc = getDocument
    ? getDocument()
    : typeof document !== 'undefined'
      ? document
      : undefined
  if (!doc || typeof doc.querySelector !== 'function') return false
  return doc.querySelector(APSIS_ROOT_SHELL_SELECTOR) !== null
}

/**
 * Determine whether `apsis-ui-shell` is currently active as the root shell.
 * Checks slot declaration (`apsis.slot.sidebar`), `'root'` entry children declarations,
 * and active DOM marker (`[data-apsis-root-shell="active"]`).
 */
export function isApsisShellActive(
  slots: SlotsInspectionLike | null | undefined,
  getDocument?: () => Pick<Document, 'querySelector'> | undefined,
): boolean {
  return isApsisShellDeclaredInSlots(slots) || isApsisRootShellMountedInDom(getDocument)
}

export interface SidebarFooterActionSlotsLike extends SlotsInspectionLike {
  inject(slotName: never, callback: () => () => void): () => void
  register(options: never, component: never): () => void
  subscribe?(slotName: never, listener: () => void): () => void
}

interface ErasedSidebarFooterActionSlots extends ErasedSlotsInspection {
  inject(slotName: string, callback: () => () => void): () => void
  register(
    options: { readonly name: string; readonly id: string; readonly order: number },
    component: unknown,
  ): () => void
  subscribe?(slotName: string, listener: () => void): () => void
}

export interface RegisterReturnToApsisSidebarActionOptions {
  readonly slots: SidebarFooterActionSlotsLike
  readonly component: unknown
  readonly getDocument?: () => Document | undefined
}

/**
 * Register the Classic DSH -> Apsis return button into `'sidebar.footer.action'`
 * with strictly zero slot/React/DOM residue while `apsis-ui-shell` is active.
 */
export function registerReturnToApsisSidebarAction(
  options: RegisterReturnToApsisSidebarActionOptions,
): () => void {
  const { slots, component, getDocument } = options
  const erasedSlots = slots as unknown as ErasedSidebarFooterActionSlots

  if (typeof erasedSlots.inject !== 'function' || typeof erasedSlots.register !== 'function') {
    return () => {}
  }

  return erasedSlots.inject(SIDEBAR_FOOTER_ACTION_SLOT_NAME, () => {
    let scopeDisposed = false
    let disposeEntry: (() => void) | null = null
    let domObserver: MutationObserver | null = null

    const clearDomObserver = (): void => {
      if (domObserver !== null) {
        domObserver.disconnect()
        domObserver = null
      }
    }

    const disposeCurrentEntry = (): void => {
      if (disposeEntry !== null) {
        const fn = disposeEntry
        disposeEntry = null
        fn()
      }
    }

    const watchPendingApsisDomUnmount = (): void => {
      if (domObserver !== null || scopeDisposed) return
      if (typeof MutationObserver === 'undefined') return
      const doc = getDocument
        ? getDocument()
        : typeof document !== 'undefined'
          ? document
          : undefined
      const observeTarget = doc?.documentElement ?? doc?.body
      if (!observeTarget) return
      try {
        domObserver = new MutationObserver(() => {
          if (!isApsisRootShellMountedInDom(getDocument)) {
            clearDomObserver()
            syncRegistration()
          }
        })
        domObserver.observe(observeTarget, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-apsis-root-shell'],
        })
      } catch {
        clearDomObserver()
      }
    }

    const syncRegistration = (): void => {
      if (scopeDisposed) return

      const declaredInSlots = isApsisShellDeclaredInSlots(slots)
      const mountedInDom = isApsisRootShellMountedInDom(getDocument)

      if (declaredInSlots || mountedInDom) {
        disposeCurrentEntry()
        // If slots already switched to native but React hasn't finished unmounting the old Apsis DOM yet,
        // observe until the stale marker disappears so the button mounts on the next commit without steady-state overhead.
        if (!declaredInSlots && mountedInDom) {
          watchPendingApsisDomUnmount()
        } else {
          clearDomObserver()
        }
        return
      }

      clearDomObserver()

      if (
        typeof erasedSlots.spec === 'function' &&
        erasedSlots.spec(SIDEBAR_FOOTER_ACTION_SLOT_NAME) === undefined
      ) {
        disposeCurrentEntry()
        return
      }

      if (disposeEntry === null) {
        try {
          disposeEntry = erasedSlots.register(
            {
              name: SIDEBAR_FOOTER_ACTION_SLOT_NAME,
              id: RETURN_TO_APSIS_SIDEBAR_ENTRY_ID,
              order: RETURN_TO_APSIS_SIDEBAR_ENTRY_ORDER,
            },
            component,
          )
        } catch {
          // Ignore if the slot collapsed concurrently or id is already occupied
        }
      }
    }

    const unsubscribeRoot =
      typeof erasedSlots.subscribe === 'function'
        ? erasedSlots.subscribe('root', syncRegistration)
        : () => {}

    syncRegistration()

    return () => {
      scopeDisposed = true
      clearDomObserver()
      unsubscribeRoot()
      disposeCurrentEntry()
    }
  })
}

export interface RegisterUiModeClientEntriesOptions {
  readonly ctx: Context
  readonly t: (key: CoreInfraLocaleKey) => string
  readonly bridge: UiModeClientBridge
}

interface ClientModulesStateObservableLike {
  getSnapshot(): { readonly syncing: boolean }
  subscribe(listener: () => void): () => void
}

interface ClientModulesServiceLike {
  readonly entries?: {
    readonly state?: ClientModulesStateObservableLike
  }
}

interface ClientSlotsServiceLike {
  register(
    options: { readonly name: 'root'; readonly priority: number },
    component: () => null,
  ): () => void
  entries(slotName: string): readonly unknown[]
  subscribe(slotName: string, listener: () => void): () => void
}

function EmptyRootTransitionBridge(): null {
  return null
}

/**
 * Prevent `RootOutlet` (`dsh-client-ui-renderer`) from throwing `SlotAssemblyError`
 * during live `ui-layout` <-> `apsis-ui-shell` hot switches.
 *
 * `ClientEntries.reconcile()` (`dsh-client-modules`) publishes `syncing: true`
 * synchronously before tearing down removed plugins (Loop 1) and `syncing: false`
 * after activating added plugins (Loop 2). Holding a zero-child `() => null` entry
 * on `'root'` at `priority: 10_000` exclusively while `syncing === true` (and until
 * a real `'root'` occupant is present) guarantees zero steady-state registrations,
 * DOM nodes, styles, or listeners.
 */
export function registerRootTransitionBridge(ctx: Context): void {
  ctx.inject(['modules', 'slots'] as never, (scope: Context) => {
    const modules = (
      scope as unknown as { get(k: 'modules'): ClientModulesServiceLike | undefined }
    ).get('modules')
    const slots = (
      scope as unknown as { get(k: 'slots'): ClientSlotsServiceLike | undefined }
    ).get('slots')

    const stateObs = modules?.entries?.state
    if (
      !stateObs ||
      typeof stateObs.getSnapshot !== 'function' ||
      typeof stateObs.subscribe !== 'function' ||
      !slots ||
      typeof slots.register !== 'function' ||
      typeof slots.entries !== 'function' ||
      typeof slots.subscribe !== 'function'
    ) {
      return
    }

    scope.effect(() => {
      let disposeBridge: (() => void) | null = null
      let disposeRootWatch: (() => void) | null = null

      const clearRootWatch = (): void => {
        if (disposeRootWatch !== null) {
          const fn = disposeRootWatch
          disposeRootWatch = null
          fn()
        }
      }

      const releaseBridge = (): void => {
        clearRootWatch()
        if (disposeBridge !== null) {
          const fn = disposeBridge
          disposeBridge = null
          fn()
        }
      }

      const mountBridge = (): void => {
        if (disposeBridge !== null) return
        // Only bridge when a real 'root' occupant already exists (never mask boot-order bugs).
        if (slots.entries('root').length === 0) return
        try {
          disposeBridge = slots.register(
            { name: 'root', priority: ROOT_TRANSITION_BRIDGE_PRIORITY },
            EmptyRootTransitionBridge,
          )
        } catch {
          // Ignore if 'root' is undeclared or priority is already occupied.
        }
      }

      const tryReleaseWhenSafe = (): void => {
        if (disposeBridge === null) {
          clearRootWatch()
          return
        }
        // Keep the bridge only until at least one real 'root' occupant is also registered.
        if (slots.entries('root').length > 1) {
          releaseBridge()
          return
        }
        if (disposeRootWatch === null) {
          disposeRootWatch = slots.subscribe('root', () => {
            if (!stateObs.getSnapshot().syncing && slots.entries('root').length > 1) {
              releaseBridge()
            }
          })
        }
      }

      const syncBridge = (): void => {
        if (stateObs.getSnapshot().syncing) {
          clearRootWatch()
          mountBridge()
        } else {
          tryReleaseWhenSafe()
        }
      }

      const unsubscribe = stateObs.subscribe(syncBridge)
      syncBridge()

      return () => {
        unsubscribe()
        releaseBridge()
      }
    }, 'apsis-core-infra: root transition bridge')
  })
}

/**
 * Soft-inject both the native `/` slash command (`ctx.commandUi`), the global keyboard shortcut
 * (`ctx.shortcuts`), and the transient `'root'` transition bridge (`ctx.modules` + `ctx.slots`)
 * so `@apsis-ai/core-infra` never blocks when optional UI plugins are disabled.
 */
function UiModeCommandIcon({ size = 14 }: { readonly size?: number }): ReactElement {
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
    createElement('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 2 }),
    createElement('path', { d: 'M6.5 2.5v11' }),
  )
}

export function registerUiModeClientEntries(options: RegisterUiModeClientEntriesOptions): void {
  const { ctx, t, bridge } = options

  registerRootTransitionBridge(ctx)

  ctx.inject(['commandUi'] as never, (scope: Context) => {
    const commandUi = (scope as unknown as { get(k: 'commandUi'): CommandUiContract | undefined }).get('commandUi')
    if (!commandUi || typeof commandUi.register !== 'function') return

    const contribution: CommandContribution = {
      name: UI_MODE_SLASH_COMMAND_NAME,
      label: () => (bridge.getCurrentMode() === 'apsis' ? t('uiMode.switchToNative') : t('uiMode.switchToApsis')),
      description: () =>
        bridge.getCurrentMode() === 'apsis' ? t('uiMode.switchToNativeDesc') : t('uiMode.switchToApsisDesc'),
      icon: UiModeCommandIcon,
      available: () => true,
      ui: {
        kind: 'action',
        run: () => {
          void bridge.switchMode()
        },
      },
    }

    scope.effect(() => commandUi.register(contribution), 'apsis-core-infra: ui-mode slash command')
  })

  ctx.inject(['shortcuts'] as never, (scope: Context) => {
    const shortcuts = (scope as unknown as { get(k: 'shortcuts'): Shortcuts | undefined }).get('shortcuts')
    if (!shortcuts || typeof shortcuts.register !== 'function') return

    const command: ShortcutCommand = {
      id: UI_MODE_SHORTCUT_ID,
      label: () => t('uiMode.toggleShortcutLabel'),
      aliases: UI_MODE_SHORTCUT_ALIASES,
      defaults: UI_MODE_SHORTCUT_DEFAULTS,
      regions: ['page', 'editable', 'terminal'],
      modals: UI_MODE_ALLOWED_MODALS,
      resolve: () => ({
        status: 'handled',
        run: () => {
          void bridge.switchMode()
        },
      }),
    }

    scope.effect(() => shortcuts.register(command), 'apsis-core-infra: ui-mode global shortcut')
  })
}
