import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Context } from '@deepseek-ai/cordis'
import {
  bindingIssue,
  isWebBindingAllowed,
  normalizeBinding,
  overlappingBindings,
  parseShortcutDefinitions,
  presentBinding,
  resolveShortcutDefault,
  type ShortcutBinding,
  type ShortcutCommandId,
  type ShortcutDefinition,
  type ShortcutPlatform,
  type ShortcutRuntime,
} from '@deepseek-ai/dsh-client-shortcuts/protocol'
import type { ShortcutCommand, Shortcuts } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { CommandContribution, CommandUiContract } from '@deepseek-ai/dsh-client-ui-commands/client'
import { describe, expect, it, vi } from 'vitest'
import {
  APSIS_SIDEBAR_SLOT_NAME,
  createUiModeClientBridge,
  isApsisShellActive,
  registerReturnToApsisSidebarAction,
  registerRootTransitionBridge,
  registerUiModeClientEntries,
  RETURN_TO_APSIS_SIDEBAR_ENTRY_ID,
  RETURN_TO_APSIS_SIDEBAR_ENTRY_ORDER,
  ROOT_TRANSITION_BRIDGE_PRIORITY,
  SIDEBAR_FOOTER_ACTION_SLOT_NAME,
  UI_MODE_ENDPOINT,
  UI_MODE_SHORTCUT_DEFAULTS,
  UI_MODE_SHORTCUT_ID,
  UI_MODE_SLASH_COMMAND_NAME,
  type UiModeClientBridge,
} from '../src/client/ui-mode-client.js'
import {
  createReturnToApsisSidebarButton,
  UiModeSettingsBanner,
} from '../src/client/ui-mode-views.js'
import { en, zh, type CoreInfraLocaleKey } from '../src/client/locales.js'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Snapshot of all default bindings registered by DSH 0.2.2-rc.3 host client plugins. */
const ALL_DSH_HOST_SHORTCUTS: readonly ShortcutDefinition[] = [
  {
    id: 'shortcuts.open' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'Slash', modifiers: ['primary'] },
      'desktop:windows': { code: 'Slash', modifiers: ['primary'] },
      'desktop:linux': { code: 'Slash', modifiers: ['primary'] },
      'web:macos': { code: 'Slash', modifiers: ['primary'] },
      'web:windows': { code: 'Slash', modifiers: ['primary'] },
      'web:linux': { code: 'Slash', modifiers: ['primary'] },
    },
  },
  {
    id: 'sidebar.left.toggle' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'KeyB', modifiers: ['primary'] },
      'desktop:windows': { code: 'KeyB', modifiers: ['primary'] },
      'desktop:linux': { code: 'KeyB', modifiers: ['primary'] },
      'web:macos': { code: 'KeyB', modifiers: ['primary', 'alt'] },
      'web:windows': { code: 'KeyB', modifiers: ['primary', 'alt'] },
    },
  },
  {
    id: 'sidebar.right.toggle' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'KeyB', modifiers: ['primary', 'alt'] },
      'desktop:windows': { code: 'KeyB', modifiers: ['primary', 'alt'] },
      'desktop:linux': { code: 'KeyB', modifiers: ['primary', 'alt'] },
      'web:macos': { code: 'KeyB', modifiers: ['primary', 'shift'] },
      'web:windows': { code: 'KeyB', modifiers: ['primary', 'shift'] },
    },
  },
  {
    id: 'settings.open' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'Comma', modifiers: ['primary'] },
      'desktop:windows': { code: 'Comma', modifiers: ['primary'] },
      'desktop:linux': { code: 'Comma', modifiers: ['primary'] },
      'web:macos': { code: 'Comma', modifiers: ['primary', 'alt'] },
      'web:windows': { code: 'Comma', modifiers: ['primary', 'alt'] },
    },
  },
  {
    id: 'session.toggleRead' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'KeyU', modifiers: ['primary', 'shift'] },
      'desktop:windows': { code: 'KeyU', modifiers: ['primary', 'shift'] },
      'web:macos': { code: 'KeyU', modifiers: ['primary', 'shift'] },
      'web:windows': { code: 'KeyU', modifiers: ['primary', 'shift'] },
    },
  },
  {
    id: 'session.new' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'KeyN', modifiers: ['primary'] },
      'desktop:windows': { code: 'KeyN', modifiers: ['primary'] },
      'desktop:linux': { code: 'KeyN', modifiers: ['primary'] },
      'web:macos': { code: 'KeyN', modifiers: ['primary', 'alt'] },
      'web:windows': { code: 'KeyN', modifiers: ['primary', 'alt'] },
    },
  },
  {
    id: 'session.search' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'KeyK', modifiers: ['primary'] },
      'desktop:windows': { code: 'KeyK', modifiers: ['primary'] },
      'desktop:linux': { code: 'KeyK', modifiers: ['primary'] },
      'web:macos': { code: 'KeyK', modifiers: ['primary', 'alt'] },
      'web:windows': { code: 'KeyK', modifiers: ['primary', 'alt'] },
    },
  },
  {
    id: 'workspace.add' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'KeyO', modifiers: ['primary'] },
      'desktop:windows': { code: 'KeyO', modifiers: ['primary'] },
      'desktop:linux': { code: 'KeyO', modifiers: ['primary'] },
      'web:macos': { code: 'KeyO', modifiers: ['primary', 'alt'] },
      'web:windows': { code: 'KeyO', modifiers: ['primary', 'alt'] },
    },
  },
  {
    id: 'workspace.openLocal' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'KeyO', modifiers: ['primary', 'alt'] },
      'desktop:windows': { code: 'KeyO', modifiers: ['primary', 'alt'] },
      'desktop:linux': { code: 'KeyO', modifiers: ['primary', 'alt'] },
      'web:macos': { code: 'KeyO', modifiers: ['primary', 'shift'] },
      'web:windows': { code: 'KeyO', modifiers: ['primary', 'shift'] },
    },
  },
  {
    id: 'session.rename' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'KeyG', modifiers: ['primary', 'alt'] },
      'desktop:windows': { code: 'KeyG', modifiers: ['primary', 'alt'] },
      'desktop:linux': { code: 'KeyG', modifiers: ['primary', 'alt'] },
      'web:macos': { code: 'KeyG', modifiers: ['primary', 'alt'] },
      'web:windows': { code: 'KeyG', modifiers: ['primary', 'alt'] },
    },
  },
  {
    id: 'session.fork' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'KeyF', modifiers: ['primary', 'alt'] },
      'desktop:windows': { code: 'KeyF', modifiers: ['primary', 'alt'] },
      'desktop:linux': { code: 'KeyF', modifiers: ['primary', 'alt'] },
      'web:macos': { code: 'KeyF', modifiers: ['primary', 'shift'] },
      'web:windows': { code: 'KeyF', modifiers: ['primary', 'shift'] },
    },
  },
  {
    id: 'session.archive' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'KeyA', modifiers: ['primary', 'shift'] },
      'desktop:windows': { code: 'KeyA', modifiers: ['primary', 'shift'] },
      'desktop:linux': { code: 'KeyA', modifiers: ['primary', 'shift'] },
      'web:macos': { code: 'KeyA', modifiers: ['primary', 'alt'] },
      'web:windows': { code: 'KeyA', modifiers: ['primary', 'alt'] },
    },
  },
  {
    id: 'pane.split' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'Backslash', modifiers: ['primary'] },
      'desktop:windows': { code: 'Backslash', modifiers: ['primary'] },
      'desktop:linux': { code: 'Backslash', modifiers: ['primary'] },
      'web:macos': { code: 'Backslash', modifiers: ['primary'] },
      'web:windows': { code: 'Backslash', modifiers: ['primary'] },
    },
  },
  {
    id: 'pane.fullscreen.toggle' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'Enter', modifiers: ['primary', 'alt'] },
      'desktop:windows': { code: 'Enter', modifiers: ['primary', 'alt'] },
      'desktop:linux': { code: 'Enter', modifiers: ['primary', 'alt'] },
      'web:macos': { code: 'Enter', modifiers: ['primary', 'alt'] },
      'web:windows': { code: 'Enter', modifiers: ['primary', 'alt'] },
    },
  },
  {
    id: 'page.close' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'KeyW', modifiers: ['primary'] },
      'desktop:windows': { code: 'KeyW', modifiers: ['primary'] },
      'desktop:linux': { code: 'KeyW', modifiers: ['primary'] },
      'web:macos': { code: 'KeyW', modifiers: ['primary', 'alt'] },
      'web:windows': { code: 'KeyW', modifiers: ['primary', 'alt'] },
    },
  },
  {
    id: 'page.refresh' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'KeyR', modifiers: ['primary'] },
      'desktop:windows': { code: 'KeyR', modifiers: ['primary'] },
      'desktop:linux': { code: 'KeyR', modifiers: ['primary'] },
      'web:windows': { code: 'KeyR', modifiers: ['primary', 'alt'] },
    },
  },
  {
    id: 'browser.new' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'KeyT', modifiers: ['primary'] },
      'desktop:windows': { code: 'KeyT', modifiers: ['primary'] },
      'desktop:linux': { code: 'KeyT', modifiers: ['primary'] },
      'web:macos': { code: 'KeyT', modifiers: ['primary', 'alt'] },
      'web:windows': { code: 'KeyT', modifiers: ['primary', 'alt'] },
    },
  },
  {
    id: 'workspace.files' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'KeyP', modifiers: ['primary'] },
      'desktop:windows': { code: 'KeyP', modifiers: ['primary'] },
      'desktop:linux': { code: 'KeyP', modifiers: ['primary'] },
      'web:macos': { code: 'KeyP', modifiers: ['primary', 'alt'] },
      'web:windows': { code: 'KeyP', modifiers: ['primary', 'alt'] },
    },
  },
  {
    id: 'terminal.new' as ShortcutCommandId,
    defaults: {
      'desktop:macos': { code: 'Backquote', modifiers: ['control'] },
      'desktop:windows': { code: 'Backquote', modifiers: ['control'] },
      'desktop:linux': { code: 'Backquote', modifiers: ['control'] },
      'web:macos': { code: 'Backquote', modifiers: ['control'] },
      'web:windows': { code: 'Backquote', modifiers: ['control'] },
    },
  },
]

describe('UI Mode Client Shortcut Validation (DSH 0.2.2-rc.3 Protocol)', () => {
  it('passes DSH protocol validation across all runtimes/platforms with zero host or Alt+Shift+S conflicts', () => {
    const apsisDef: ShortcutDefinition = {
      id: UI_MODE_SHORTCUT_ID,
      defaults: UI_MODE_SHORTCUT_DEFAULTS,
    }

    // Must pass strict IPC catalog validation alongside every DSH host shortcut
    expect(() => parseShortcutDefinitions([...ALL_DSH_HOST_SHORTCUTS, apsisDef])).not.toThrow()

    const desktopGlobalHotkey: ShortcutBinding = { code: 'KeyS', modifiers: ['alt', 'shift'] }

    for (const runtime of ['desktop', 'web'] as readonly ShortcutRuntime[]) {
      for (const platform of ['macos', 'windows', 'linux'] as readonly ShortcutPlatform[]) {
        const raw = resolveShortcutDefault(apsisDef, runtime, platform)
        if (runtime === 'web' && platform === 'linux') {
          expect(raw).toBeUndefined()
          continue
        }
        expect(raw).toBeDefined()
        const normalized = normalizeBinding(raw!, platform)
        if (runtime === 'web') {
          expect(isWebBindingAllowed(normalized, platform)).toBe(true)
        }
        expect(bindingIssue(normalized, runtime, platform)).toBeNull()
        expect(overlappingBindings(normalized, normalizeBinding(desktopGlobalHotkey, platform))).toBe(false)
      }
    }

    expect(presentBinding(normalizeBinding(UI_MODE_SHORTCUT_DEFAULTS['web:windows']!, 'windows'), 'windows').keys).toEqual([
      'Ctrl',
      '+',
      'Alt',
      '+',
      'Shift',
      '+',
      'U',
    ])
    expect(presentBinding(normalizeBinding(UI_MODE_SHORTCUT_DEFAULTS['web:macos']!, 'macos'), 'macos').keys).toEqual([
      '⌥',
      '⇧',
      '⌘',
      'U',
    ])
  })
})

describe('UI Mode Client Bridge, Soft Injection & Dynamic Labels', () => {
  it('tracks live DOM shell presence + server sync, toggles atomically, and deduplicates in-flight switches', async () => {
    let apsisDomActive = false
    let serverMode: 'apsis' | 'native' = 'native'
    const calls: Array<{ method: string; url: string; body?: unknown }> = []

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { action?: string; mode?: 'apsis' | 'native' }) : undefined
      calls.push({ method, url, body })

      if (method === 'GET') {
        return new Response(
          JSON.stringify({
            ok: true,
            mode: serverMode,
            hotSwitchAvailable: true,
            overriddenByCliPatch: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      // Simulate slight async delay for POST so in-flight dedup is exercised
      await sleep(20)
      if (body?.mode) {
        serverMode = body.mode
        apsisDomActive = body.mode === 'apsis'
      }
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            mode: serverMode,
            requestedMode: serverMode,
            changed: true,
            hotSwitched: true,
            restartRequired: false,
            overriddenByCliPatch: false,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    const fakeDoc = {
      querySelector(selector: string) {
        if (selector === '[data-apsis-root-shell="active"]') {
          return apsisDomActive ? {} : null
        }
        return null
      },
    } as unknown as Document

    const bridge = createUiModeClientBridge({
      fetchImpl: mockFetch,
      getDocument: () => fakeDoc,
    })

    expect(bridge.getCurrentMode()).toBe('native')
    expect(await bridge.syncMode()).toBe('native')

    // Concurrent calls share a single in-flight POST toggle (native -> apsis)
    const [r1, r2] = await Promise.all([bridge.switchMode(), bridge.switchMode()])
    expect(r1?.mode).toBe('apsis')
    expect(r2?.mode).toBe('apsis')
    expect(calls.filter(c => c.method === 'POST')).toHaveLength(1)
    expect(calls.find(c => c.method === 'POST')).toEqual({
      method: 'POST',
      url: UI_MODE_ENDPOINT,
      body: { action: 'setUiMode', mode: 'apsis' },
    })
    expect(bridge.getCurrentMode()).toBe('apsis')

    // External unmount (e.g. ErrorBoundary fallback switched back to native) reflects synchronously from DOM
    apsisDomActive = false
    expect(bridge.getCurrentMode()).toBe('native')

    // Toggle again (server is still apsis -> syncMode reads authoritative 'apsis' -> switches to 'native')
    const r3 = await bridge.switchMode()
    expect(r3?.mode).toBe('native')
    expect(bridge.getCurrentMode()).toBe('native')

    bridge.dispose()
  })

  it('[P2-03] ignores stale in-flight GET /api/apsis/ui-mode responses that resolve after switchMode', async () => {
    let resolveStaleGet1!: (resp: Response) => void
    let resolveStaleGet2!: (resp: Response) => void
    let resolveSecondPost!: (resp: Response) => void
    let getCount = 0
    let postCount = 0

    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'GET') {
        getCount += 1
        if (getCount === 1) {
          return new Promise<Response>(resolve => {
            resolveStaleGet1 = resolve
          })
        }
        return new Promise<Response>(resolve => {
          resolveStaleGet2 = resolve
        })
      }

      postCount += 1
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { mode: 'apsis' | 'native' }) : { mode: 'apsis' as const }
      const makePostResp = (mode: 'apsis' | 'native') =>
        new Response(
          JSON.stringify({
            ok: true,
            result: {
              mode,
              requestedMode: mode,
              changed: true,
              hotSwitched: true,
              restartRequired: false,
              overriddenByCliPatch: false,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )

      if (postCount === 1) {
        return makePostResp(body.mode)
      }
      return new Promise<Response>(resolve => {
        resolveSecondPost = resolve
      })
    }) as unknown as typeof fetch

    const bridge = createUiModeClientBridge({
      fetchImpl: mockFetch,
      getDocument: () => undefined,
    })

    // 1. Start GET #1 before switchMode('apsis'); switchMode resolves first
    const staleGet1Promise = bridge.syncMode()
    const switch1 = await bridge.switchMode('apsis')
    expect(switch1?.mode).toBe('apsis')
    expect(bridge.getState().mode).toBe('apsis')

    // Now late GET #1 arrives with stale 'native' -> MUST NOT revert mode back to 'native'!
    resolveStaleGet1(
      new Response(
        JSON.stringify({
          ok: true,
          mode: 'native',
          hotSwitchAvailable: true,
          overriddenByCliPatch: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    const staleRes1 = await staleGet1Promise
    expect(staleRes1).toBe('apsis')
    expect(bridge.getState().mode).toBe('apsis')

    // 2. Start switchMode('native'), then start GET #2 while POST #2 is still in flight;
    //    POST #2 commits 'native' first, and GET #2 resolves late with stale 'apsis' -> MUST NOT revert!
    const switch2Promise = bridge.switchMode('native')
    const staleGet2Promise = bridge.syncMode()

    resolveSecondPost(
      new Response(
        JSON.stringify({
          ok: true,
          result: {
            mode: 'native',
            requestedMode: 'native',
            changed: true,
            hotSwitched: true,
            restartRequired: false,
            overriddenByCliPatch: false,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    const switch2 = await switch2Promise
    expect(switch2?.mode).toBe('native')
    expect(bridge.getState().mode).toBe('native')

    resolveStaleGet2(
      new Response(
        JSON.stringify({
          ok: true,
          mode: 'apsis',
          hotSwitchAvailable: true,
          overriddenByCliPatch: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    const staleRes2 = await staleGet2Promise
    expect(staleRes2).toBe('native')
    expect(bridge.getState().mode).toBe('native')

    bridge.dispose()
  })

  it('soft-injects slash command and global shortcut without blocking when absent, updates labels dynamically, and disposes cleanly', async () => {
    const ctx = new Context()
    let currentMode: 'apsis' | 'native' = 'native'
    const switchSpy = vi.fn(async () => {
      currentMode = currentMode === 'apsis' ? 'native' : 'apsis'
      return {
        mode: currentMode,
        requestedMode: currentMode,
        changed: true,
        hotSwitched: true,
        restartRequired: false,
        overriddenByCliPatch: false,
      }
    })

    const bridge: UiModeClientBridge = {
      getCurrentMode: () => currentMode,
      getState: () => ({ mode: currentMode, switching: false, error: null }),
      subscribe: () => () => {},
      syncMode: async () => currentMode,
      switchMode: switchSpy,
      dispose: () => {},
    }

    let activeDict: Record<CoreInfraLocaleKey, string> = zh
    const t = (key: CoreInfraLocaleKey): string => activeDict[key]

    try {
      const fork = ctx.plugin(child => {
        registerUiModeClientEntries({ ctx: child, t, bridge })
      })

      // Neither `commandUi` nor `shortcuts` is mounted yet — plugin must stay healthy and non-blocking
      await sleep(20)

      const registeredCommands = new Map<string, CommandContribution>()
      const registeredShortcuts = new Map<string, ShortcutCommand>()

      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('commandUi', {
        register(c: CommandContribution) {
          registeredCommands.set(c.name, c)
          return () => {
            registeredCommands.delete(c.name)
          }
        },
        decorate: () => () => {},
        dismiss: () => {},
        popupFor: () => null,
      } satisfies CommandUiContract)

      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('shortcuts', {
        register(cmd: ShortcutCommand) {
          registeredShortcuts.set(cmd.id, cmd)
          return () => {
            registeredShortcuts.delete(cmd.id)
          }
        },
      } as unknown as Shortcuts)

      await sleep(20)

      // Slash command registered with dynamic bilingual label
      const slash = registeredCommands.get(UI_MODE_SLASH_COMMAND_NAME)
      expect(slash).toBeDefined()
      expect(slash!.label?.()).toBe('切换到 Apsis 界面')
      activeDict = en
      expect(slash!.label?.()).toBe('Switch to Apsis UI')

      // Invoking slash action toggles mode and flips dynamic label immediately
      expect(slash!.ui.kind).toBe('action')
      if (slash!.ui.kind === 'action') {
        slash!.ui.run({} as never)
      }
      await sleep(10)
      expect(switchSpy).toHaveBeenCalledTimes(1)
      expect(slash!.label?.()).toBe('Switch to native UI')
      activeDict = zh
      expect(slash!.label?.()).toBe('切换到原生界面')

      // Global shortcut registered with Settings/empty-screen modal coverage and invokes toggle
      const shortcut = registeredShortcuts.get(UI_MODE_SHORTCUT_ID)
      expect(shortcut).toBeDefined()
      expect(shortcut!.label()).toBe('切换 Apsis / 原生界面')
      expect(shortcut!.regions).toEqual(['page', 'editable', 'terminal'])
      expect(shortcut!.modals).toContain('settings')
      expect(shortcut!.modals).toContain('shortcuts')

      const resolution = shortcut!.resolve({
        region: 'page',
        modal: 'settings',
        target: null,
      })
      expect(resolution.status).toBe('handled')
      if (resolution.status === 'handled') {
        resolution.run()
      }
      await sleep(10)
      expect(switchSpy).toHaveBeenCalledTimes(2)
      expect(currentMode).toBe('native')

      // Disposing plugin unregisters BOTH slash command and shortcut cleanly
      fork.dispose()
      await sleep(20)
      expect(registeredCommands.size).toBe(0)
      expect(registeredShortcuts.size).toBe(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('logs a warning without throwing when POST /api/apsis/ui-mode fails', async () => {
    const warnings: string[] = []
    const failingFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify({ ok: true, mode: 'native' }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: false, error: 'Forbidden' }), { status: 403 })
    }) as unknown as typeof fetch

    const bridge = createUiModeClientBridge({
      fetchImpl: failingFetch,
      getDocument: () => undefined,
      onWarn: msg => warnings.push(msg),
    })

    const res = await bridge.switchMode()
    expect(res).toBeNull()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('Forbidden')
    expect(bridge.getCurrentMode()).toBe('native')
    bridge.dispose()
  })

  it('holds a low-priority zero-child root bridge only during module sync and disposes with zero steady-state residue', async () => {
    const ctx = new Context()
    let syncing = false
    const stateListeners = new Set<() => void>()
    const rootListeners = new Set<() => void>()
    const rootEntries: Array<{
      readonly options: { readonly name: string; readonly priority: number; readonly children?: unknown }
      readonly component: () => unknown
    }> = []

    const emitRoot = (): void => {
      for (const fn of [...rootListeners]) fn()
    }
    const setSyncing = (next: boolean): void => {
      syncing = next
      for (const fn of [...stateListeners]) fn()
    }

    const slotsStub = {
      register(
        options: { readonly name: string; readonly priority?: number; readonly children?: unknown },
        component: () => unknown,
      ) {
        const entry = {
          options: { ...options, priority: options.priority ?? 0 },
          component,
        }
        rootEntries.push(entry)
        rootEntries.sort((a, b) => a.options.priority - b.options.priority)
        emitRoot()
        return () => {
          const idx = rootEntries.indexOf(entry)
          if (idx !== -1) {
            rootEntries.splice(idx, 1)
            emitRoot()
          }
        }
      },
      entries(slotName: string) {
        return slotName === 'root' ? [...rootEntries] : []
      },
      subscribe(slotName: string, fn: () => void) {
        if (slotName !== 'root') return () => {}
        rootListeners.add(fn)
        return () => {
          rootListeners.delete(fn)
        }
      },
    }

    const modulesStub = {
      entries: {
        state: {
          getSnapshot: () => ({ syncing }),
          subscribe(fn: () => void) {
            stateListeners.add(fn)
            return () => {
              stateListeners.delete(fn)
            }
          },
        },
      },
    }

    try {
      // Simulate initial native ui-layout mounted at priority 0
      const disposeNative = slotsStub.register({ name: 'root', priority: 0 }, () => 'native-root')
      expect(rootEntries).toHaveLength(1)

      const fork = ctx.plugin(child => {
        registerRootTransitionBridge(child)
      })

      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('slots', slotsStub)
      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('modules', modulesStub)
      await sleep(20)

      // Steady state: ZERO extra root registrations
      expect(rootEntries).toHaveLength(1)
      expect(rootEntries[0]!.component()).toBe('native-root')

      // Reconcile starts: syncing -> true mounts bridge at priority 10_000 (does NOT shadow priority 0)
      setSyncing(true)
      expect(rootEntries).toHaveLength(2)
      expect(rootEntries[0]!.options.priority).toBe(0)
      expect(rootEntries[1]!.options.priority).toBe(ROOT_TRANSITION_BRIDGE_PRIORITY)
      expect(rootEntries[1]!.options.children).toBeUndefined()
      expect(rootEntries[1]!.component()).toBeNull()

      // Loop 1 disposes native ui-layout -> rootEntries never drops to 0!
      disposeNative()
      expect(rootEntries).toHaveLength(1)
      expect(rootEntries[0]!.options.priority).toBe(ROOT_TRANSITION_BRIDGE_PRIORITY)
      expect(rootEntries[0]!.component()).toBeNull()

      // Even if syncing turns false before replacement root mounts, bridge waits for replacement
      setSyncing(false)
      expect(rootEntries).toHaveLength(1)

      // Loop 2 / delayed activation mounts apsis-ui-shell at priority 0 -> bridge releases immediately!
      const disposeApsis = slotsStub.register({ name: 'root', priority: 0 }, () => 'apsis-root')
      expect(rootEntries).toHaveLength(1)
      expect(rootEntries[0]!.component()).toBe('apsis-root')

      // Normal sync where replacement arrives BEFORE syncing -> false also leaves 0 extra entries
      setSyncing(true)
      expect(rootEntries).toHaveLength(2)
      disposeApsis()
      expect(rootEntries).toHaveLength(1)
      const disposeNative2 = slotsStub.register({ name: 'root', priority: 0 }, () => 'native-root-2')
      expect(rootEntries).toHaveLength(2)
      expect(rootEntries[0]!.component()).toBe('native-root-2')
      setSyncing(false)
      expect(rootEntries).toHaveLength(1)
      expect(rootEntries[0]!.component()).toBe('native-root-2')

      // Disposing core-infra during an active sync cleans up both subscription and bridge
      setSyncing(true)
      expect(rootEntries).toHaveLength(2)
      fork.dispose()
      await sleep(20)
      expect(rootEntries).toHaveLength(1)
      expect(stateListeners.size).toBe(0)
      expect(rootListeners.size).toBe(0)
      disposeNative2()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('tracks reactive getState/subscribe transitions, surfaces HTTP & network errors, clears on sync/next switch, and keeps single-flight lock', async () => {
    const warnings: string[] = []
    let postAttempt = 0
    let releaseSecondPost: (() => void) | null = null

    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'GET') {
        return new Response(JSON.stringify({ ok: true, mode: 'native' }), { status: 200 })
      }
      postAttempt += 1
      if (postAttempt === 1) {
        return new Response(JSON.stringify({ ok: false, error: 'Forbidden' }), { status: 403 })
      }
      if (postAttempt === 2) {
        throw new TypeError('Failed to fetch')
      }
      await new Promise<void>(resolve => {
        releaseSecondPost = resolve
      })
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            mode: 'apsis',
            requestedMode: 'apsis',
            changed: true,
            hotSwitched: true,
            restartRequired: false,
            overriddenByCliPatch: false,
          },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch

    const bridge = createUiModeClientBridge({
      fetchImpl: mockFetch,
      getDocument: () => undefined,
      onWarn: msg => warnings.push(msg),
    })

    // Snapshot stability for useSyncExternalStore
    const s0 = bridge.getState()
    expect(s0).toEqual({ mode: 'native', switching: false, error: null })
    expect(bridge.getState()).toBe(s0)

    const observed: Array<{ mode: string; switching: boolean; error: string | null }> = []
    const unsub = bridge.subscribe(() => {
      observed.push({ ...bridge.getState() })
    })

    // 1. HTTP 403 failure sets structured error string and resets switching
    const failedHttp = await bridge.switchMode('apsis')
    expect(failedHttp).toBeNull()
    expect(bridge.getState()).toEqual({
      mode: 'native',
      switching: false,
      error: 'Failed to switch UI mode to "apsis": Forbidden',
    })
    expect(observed.some(s => s.switching === true && s.error === null)).toBe(true)
    expect(observed[observed.length - 1]).toEqual({
      mode: 'native',
      switching: false,
      error: 'Failed to switch UI mode to "apsis": Forbidden',
    })

    // 2. syncMode clears previous error
    await bridge.syncMode()
    expect(bridge.getState().error).toBeNull()

    // 3. Network failure sets structured network error string
    const failedNet = await bridge.switchMode('apsis')
    expect(failedNet).toBeNull()
    expect(bridge.getState().switching).toBe(false)
    expect(bridge.getState().error).toBe('UI mode switch request failed: Failed to fetch')

    // 4. Next switch clears prior error synchronously, enforces single-flight, and commits new mode
    const p1 = bridge.switchMode('apsis')
    expect(bridge.getState()).toEqual({ mode: 'native', switching: true, error: null })
    const p2 = bridge.switchMode('apsis')
    expect(p2).toBe(p1)
    expect(postAttempt).toBe(3)

    releaseSecondPost!()
    const [res1, res2] = await Promise.all([p1, p2])
    expect(res1?.mode).toBe('apsis')
    expect(res2?.mode).toBe('apsis')
    expect(bridge.getState()).toEqual({ mode: 'apsis', switching: false, error: null })

    // 5. Unsubscribe stops notifications
    const countBeforeUnsub = observed.length
    unsub()
    await bridge.syncMode()
    expect(observed.length).toBe(countBeforeUnsub)
    expect(warnings.length).toBe(2)

    bridge.dispose()
  })
})

describe('Classic DSH -> Apsis Zero-Residue Sidebar Return Action', () => {
  it('detects active Apsis shell via apsis.slot.sidebar spec, root children declaration, or DOM marker', () => {
    const emptyDoc = { querySelector: () => null }
    const activeDoc = {
      querySelector: (sel: string) => (sel === '[data-apsis-root-shell="active"]' ? {} : null),
    }

    // Native DSH state -> false
    expect(
      isApsisShellActive(
        {
          spec: () => undefined,
          entries: () => [{ children: { sidebar: { kind: 'single', scope: 'root' } } }],
        },
        () => emptyDoc,
      ),
    ).toBe(false)

    // 1. slots.spec('apsis.slot.sidebar') !== undefined -> true
    expect(
      isApsisShellActive(
        {
          spec: (key: string) => (key === APSIS_SIDEBAR_SLOT_NAME ? { kind: 'single', scope: 'root' } : undefined),
          entries: () => [],
        },
        () => emptyDoc,
      ),
    ).toBe(true)

    // 2. root entry declares children['apsis.slot.sidebar'] -> true
    expect(
      isApsisShellActive(
        {
          spec: () => undefined,
          entries: (key: string) =>
            key === 'root' ? [{ children: { [APSIS_SIDEBAR_SLOT_NAME]: { kind: 'single', scope: 'root' } } }] : [],
        },
        () => emptyDoc,
      ),
    ).toBe(true)

    // 3. DOM marker [data-apsis-root-shell="active"] -> true
    expect(
      isApsisShellActive(
        {
          spec: () => undefined,
          entries: () => [],
        },
        () => activeDoc,
      ),
    ).toBe(true)
  })

  it('registers into sidebar.footer.action ONLY when Apsis shell is absent, disposes immediately on Apsis mount, and re-registers on unmount with zero residue', () => {
    const declaredSpecs = new Map<string, { kind: string; scope: string }>()
    const rootEntries: Array<{ readonly children?: Record<string, unknown> }> = []
    const footerActionEntries: Array<{
      readonly id: string
      readonly order: number
      readonly component: unknown
    }> = []
    const rootListeners = new Set<() => void>()
    const injectCallbacks = new Map<string, Set<{ callback: () => () => void; cleanup: (() => void) | null }>>()

    const emitRoot = (): void => {
      for (const fn of [...rootListeners]) fn()
    }

    const declareSlot = (slotName: string, spec: { kind: string; scope: string }): void => {
      declaredSpecs.set(slotName, spec)
      const waiters = injectCallbacks.get(slotName)
      if (waiters) {
        for (const waiter of [...waiters]) {
          waiter.cleanup?.()
          waiter.cleanup = waiter.callback()
        }
      }
    }

    const collapseSlot = (slotName: string): void => {
      declaredSpecs.delete(slotName)
      const waiters = injectCallbacks.get(slotName)
      if (waiters) {
        for (const waiter of [...waiters]) {
          waiter.cleanup?.()
          waiter.cleanup = null
        }
      }
      if (slotName === SIDEBAR_FOOTER_ACTION_SLOT_NAME) {
        footerActionEntries.length = 0
      }
    }

    const slotsStub = {
      spec(slotName: string) {
        return declaredSpecs.get(slotName)
      },
      entries(slotName: string) {
        if (slotName === 'root') return [...rootEntries]
        if (slotName === SIDEBAR_FOOTER_ACTION_SLOT_NAME) return [...footerActionEntries]
        return []
      },
      subscribe(slotName: string, fn: () => void) {
        if (slotName !== 'root') return () => {}
        rootListeners.add(fn)
        return () => {
          rootListeners.delete(fn)
        }
      },
      inject(slotName: string, callback: () => () => void) {
        const record: { callback: () => () => void; cleanup: (() => void) | null } = {
          callback,
          cleanup: null,
        }
        let bucket = injectCallbacks.get(slotName)
        if (!bucket) {
          bucket = new Set()
          injectCallbacks.set(slotName, bucket)
        }
        bucket.add(record)
        if (declaredSpecs.has(slotName)) {
          record.cleanup = callback()
        }
        return () => {
          record.cleanup?.()
          record.cleanup = null
          bucket.delete(record)
        }
      },
      register(options: { readonly name: string; readonly id: string; readonly order: number }, component: unknown) {
        if (options.name !== SIDEBAR_FOOTER_ACTION_SLOT_NAME) {
          throw new Error(`Unexpected slot registration: ${options.name}`)
        }
        const entry = { id: options.id, order: options.order, component }
        footerActionEntries.push(entry)
        return () => {
          const idx = footerActionEntries.indexOf(entry)
          if (idx !== -1) footerActionEntries.splice(idx, 1)
        }
      },
    }

    const DummyButton = () => null
    const disposeAction = registerReturnToApsisSidebarAction({
      slots: slotsStub,
      component: DummyButton,
      getDocument: () => undefined,
    })

    // 1. Native DSH mounts root + sidebar.footer.action -> button registers with id & order 10
    rootEntries.push({ children: { sidebar: { kind: 'single', scope: 'root' } } })
    emitRoot()
    declareSlot(SIDEBAR_FOOTER_ACTION_SLOT_NAME, { kind: 'list', scope: 'root' })
    expect(footerActionEntries).toHaveLength(1)
    expect(footerActionEntries[0]).toEqual({
      id: RETURN_TO_APSIS_SIDEBAR_ENTRY_ID,
      order: RETURN_TO_APSIS_SIDEBAR_ENTRY_ORDER,
      component: DummyButton,
    })

    // 2. If Apsis shell registers into 'root' even BEFORE sidebar collapses -> disposed immediately (0 residue)
    declaredSpecs.set(APSIS_SIDEBAR_SLOT_NAME, { kind: 'single', scope: 'root' })
    rootEntries.length = 0
    rootEntries.push({ children: { [APSIS_SIDEBAR_SLOT_NAME]: { kind: 'single', scope: 'root' } } })
    emitRoot()
    expect(footerActionEntries).toHaveLength(0)

    // 3. Apsis shell mounts hidden ui-sidebar declaring sidebar.footer.action -> MUST stay strictly 0 entries!
    collapseSlot(SIDEBAR_FOOTER_ACTION_SLOT_NAME)
    declareSlot(SIDEBAR_FOOTER_ACTION_SLOT_NAME, { kind: 'list', scope: 'root' })
    expect(footerActionEntries).toHaveLength(0)

    // 4. Switch back to native DSH: Apsis shell unmounts, native ui-layout + ui-sidebar mounts -> re-registers cleanly!
    collapseSlot(SIDEBAR_FOOTER_ACTION_SLOT_NAME)
    declaredSpecs.delete(APSIS_SIDEBAR_SLOT_NAME)
    rootEntries.length = 0
    rootEntries.push({ children: { sidebar: { kind: 'single', scope: 'root' } } })
    emitRoot()
    declareSlot(SIDEBAR_FOOTER_ACTION_SLOT_NAME, { kind: 'list', scope: 'root' })
    expect(footerActionEntries).toHaveLength(1)
    expect(footerActionEntries[0]?.id).toBe(RETURN_TO_APSIS_SIDEBAR_ENTRY_ID)

    // 5. Full plugin teardown cleans up slot entry and all listeners
    disposeAction()
    expect(footerActionEntries).toHaveLength(0)
    expect(rootListeners.size).toBe(0)
    expect(injectCallbacks.get(SIDEBAR_FOOTER_ACTION_SLOT_NAME)?.size ?? 0).toBe(0)
  })

  it('renders native-styled ReturnToApsisSidebarButton for wide/collapsed modes, switching state, and error tooltip', () => {
    let state: { readonly mode: 'apsis' | 'native'; readonly switching: boolean; readonly error: string | null } = {
      mode: 'native',
      switching: false,
      error: null,
    }
    const bridge: UiModeClientBridge = {
      getCurrentMode: () => state.mode,
      getState: () => state,
      subscribe: () => () => {},
      syncMode: async () => state.mode,
      switchMode: async () => null,
      dispose: () => {},
    }
    const Button = createReturnToApsisSidebarButton({
      bridge,
      t: (key: CoreInfraLocaleKey) => en[key],
    })

    // Wide mode renders pill with label
    const wideHtml = renderToStaticMarkup(React.createElement(Button, { wide: true }))
    expect(wideHtml).toContain('data-apsis-return-btn="sidebar"')
    expect(wideHtml).toContain('data-apsis-sidebar-wide="true"')
    expect(wideHtml).toContain('Return to Apsis UI')
    expect(wideHtml).toContain('<svg')

    // Collapsed mode renders 36x36 icon button with tooltip & aria-label, without text span
    const railHtml = renderToStaticMarkup(React.createElement(Button, { wide: false }))
    expect(railHtml).toContain('data-apsis-return-btn="sidebar"')
    expect(railHtml).toContain('data-apsis-sidebar-wide="false"')
    expect(railHtml).toContain('width:36px')
    expect(railHtml).toContain('height:36px')
    expect(railHtml).toContain('title="Return to Apsis UI"')
    expect(railHtml).toContain('aria-label="Return to Apsis UI"')
    expect(railHtml).not.toContain('<span>Return to Apsis UI</span>')

    // Switching state disables button and updates label
    state = { mode: 'native', switching: true, error: null }
    const switchingHtml = renderToStaticMarkup(React.createElement(Button, { wide: true }))
    expect(switchingHtml).toContain('disabled=""')
    expect(switchingHtml).toContain('Switching…')

    // Error state surfaces error detail in tooltip
    state = { mode: 'native', switching: false, error: 'HTTP 500' }
    const errorHtml = renderToStaticMarkup(React.createElement(Button, { wide: false }))
    expect(errorHtml).toContain('Failed to switch UI mode: HTTP 500')

    // Bilingual dictionary completeness check for new UI mode keys
    const requiredKeys: CoreInfraLocaleKey[] = [
      'uiMode.sectionTitle',
      'uiMode.currentModeLabel',
      'uiMode.modeApsis',
      'uiMode.modeNative',
      'uiMode.returnToApsis',
      'uiMode.bannerSwitchToApsis',
      'uiMode.bannerSwitchToNative',
      'uiMode.switching',
      'uiMode.switchFailedPrefix',
    ]
    for (const key of requiredKeys) {
      expect(zh[key].trim().length).toBeGreaterThan(0)
      expect(en[key].trim().length).toBeGreaterThan(0)
    }
  })

  it('renders UiModeSettingsBanner for native/apsis modes and inline error, closing settings before switching', () => {
    let state: { readonly mode: 'apsis' | 'native'; readonly switching: boolean; readonly error: string | null } = {
      mode: 'native',
      switching: false,
      error: null,
    }
    const switchMode = vi.fn(async () => null)
    const bridge: UiModeClientBridge = {
      getCurrentMode: () => state.mode,
      getState: () => state,
      subscribe: () => () => {},
      syncMode: async () => state.mode,
      switchMode,
      dispose: () => {},
    }

    const nativeHtml = renderToStaticMarkup(
      React.createElement(UiModeSettingsBanner, {
        bridge,
        t: (key: CoreInfraLocaleKey) => en[key],
        cardStyle: {},
      }),
    )
    expect(nativeHtml).toContain('data-apsis-ui-mode-banner="true"')
    expect(nativeHtml).toContain('Native DSH UI')
    expect(nativeHtml).toContain('data-apsis-ui-mode-action="apsis"')
    expect(nativeHtml).toContain('Switch to Apsis UI')
    expect(nativeHtml).not.toContain('data-apsis-ui-mode-error="true"')

    state = { mode: 'apsis', switching: false, error: 'HTTP 503' }
    const apsisErrorHtml = renderToStaticMarkup(
      React.createElement(UiModeSettingsBanner, {
        bridge,
        t: (key: CoreInfraLocaleKey) => en[key],
        cardStyle: {},
      }),
    )
    expect(apsisErrorHtml).toContain('Apsis UI')
    expect(apsisErrorHtml).toContain('data-apsis-ui-mode-action="native"')
    expect(apsisErrorHtml).toContain('Switch to Native UI')
    expect(apsisErrorHtml).toContain('data-apsis-ui-mode-error="true"')
    expect(apsisErrorHtml).toContain('HTTP 503')
  })
})
