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

export interface UiModeClientBridge {
  /** Synchronously read current UI mode (DOM-aware with Host-synced cache). */
  getCurrentMode(): ApsisUiMode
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
  let inFlightSwitch: Promise<ApsisUiModeSwitchResult | null> | null = null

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

  const syncMode = async (): Promise<ApsisUiMode> => {
    if (disposed || typeof fetchFn !== 'function') return getCurrentMode()
    try {
      const resp = await fetchFn(UI_MODE_ENDPOINT, {
        method: 'GET',
        credentials: 'same-origin',
      })
      if (disposed || !resp.ok) return getCurrentMode()
      const data = (await resp.json()) as Partial<ApsisUiModeStatus>
      if (!disposed && isApsisMode(data?.mode)) {
        cachedMode = data.mode
        sawApsisShellInDom = data.mode === 'apsis' && hasApsisRootShellInDom() === true
      }
    } catch {
      // Non-fatal; fall back to DOM / cached state
    }
    return getCurrentMode()
  }

  const switchMode = (explicitTarget?: ApsisUiMode): Promise<ApsisUiModeSwitchResult | null> => {
    if (disposed || typeof fetchFn !== 'function') return Promise.resolve(null)
    if (inFlightSwitch) return inFlightSwitch

    const run = (async (): Promise<ApsisUiModeSwitchResult | null> => {
      try {
        const current = explicitTarget !== undefined ? getCurrentMode() : await syncMode()
        if (disposed) return null
        const targetMode: ApsisUiMode = explicitTarget ?? (current === 'apsis' ? 'native' : 'apsis')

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
          warn(`Failed to switch UI mode to "${targetMode}": ${payload?.error ?? `HTTP ${String(resp.status)}`}`)
          return null
        }

        if (!disposed && isApsisMode(payload.result.mode)) {
          cachedMode = payload.result.mode
          sawApsisShellInDom = payload.result.mode === 'apsis' && hasApsisRootShellInDom() === true
        }
        return payload.result
      } catch (err) {
        warn('UI mode switch request failed', err)
        return null
      } finally {
        inFlightSwitch = null
      }
    })()

    inFlightSwitch = run
    return run
  }

  return {
    getCurrentMode,
    syncMode,
    switchMode,
    dispose() {
      disposed = true
    },
  }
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
