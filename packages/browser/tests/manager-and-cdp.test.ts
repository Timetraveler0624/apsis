import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ApsisBrowserManager,
  probeRemoteCdp,
  resolveCdpEndpoint,
  type BrowserPluginConfig,
  type CdpWebSocketLike,
} from '../src/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'apsis-browser-test-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      // Ignore cleanup race
    }
  }
})

interface MockTabState {
  targetId: string
  sessionId: string
  url: string
  title: string
}

/**
 * Deterministic in-memory mock CDP WebSocket server supporting flat target sessions,
 * Fetch interception, navigation, snapshots, read, click, atomic focus-verified type,
 * deep active-element press guard, password-page eval guard, screenshot, screencast,
 * upload, downloads, and close.
 */
function createMockCdpRig(options?: {
  readonly initialTabs?: ReadonlyArray<{ targetId: string; url: string; title: string }>
  readonly delayStartScreencastMs?: number
  readonly closeOnMethod?: string
}) {
  const sentCommands: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = []
  let nextTabNum = 10
  let nextSessionNum = 1
  const tabs: MockTabState[] = (
    options?.initialTabs ?? [{ targetId: 'tab-1', url: 'about:blank', title: 'New Tab' }]
  ).map(t => ({
    targetId: t.targetId,
    sessionId: `sid-${nextSessionNum++}`,
    url: t.url,
    title: t.title,
  }))
  let activeSocket: MockCdpWebSocket | null = null
  let screencastActive = false
  let browserCloseCalled = 0
  let pageHasFilledPassword = false
  let deepActiveSensitive = false
  let forceFocusStatus: 'ok' | 'focus_mismatch' | 'sensitive_active' | null = null
  let redirectNextNavigateTo: string | null = null
  let liveEvalUrlOverride: string | null = null
  let failNextDragMoveAtCall: number | null = null
  let failNextMousePressed = false
  let dragMoveCount = 0
  let navHistory: {
    currentIndex: number
    entries: Array<{ id: number; url: string; title: string }>
    delayMs: number
    emitSubframeFirst?: boolean
    emitStaleLoadAtMs?: number
    suppressCommit?: boolean
    failHistoryQueriesAfterInitial?: boolean
    historyQueryCount?: number
  } | null = null

  const findTabBySession = (sid?: string): MockTabState =>
    tabs.find(t => t.sessionId === sid) ?? tabs[0]!

  class MockCdpWebSocket implements CdpWebSocketLike {
    readyState = 1
    private readonly listeners = new Map<string, Set<(ev: unknown) => void>>()

    constructor() {
      activeSocket = this
    }

    addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (ev: unknown) => void): void {
      let set = this.listeners.get(type)
      if (!set) {
        set = new Set()
        this.listeners.set(type, set)
      }
      set.add(listener)
    }

    removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (ev: unknown) => void): void {
      this.listeners.get(type)?.delete(listener)
    }

    emitEvent(type: string, ev: unknown): void {
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev)
    }

    emitCdpEvent(method: string, params: Record<string, unknown>, sessionId?: string): void {
      const payload: Record<string, unknown> = { method, params }
      if (sessionId) payload.sessionId = sessionId
      this.emitEvent('message', { data: JSON.stringify(payload) })
    }

    send(raw: string): void {
      const msg = JSON.parse(raw) as {
        id: number
        method: string
        params?: Record<string, unknown>
        sessionId?: string
      }
      sentCommands.push({
        method: msg.method,
        ...(msg.params ? { params: msg.params } : {}),
        ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
      })

      if (options?.closeOnMethod && msg.method === options.closeOnMethod) {
        queueMicrotask(() => this.close())
        return
      }

      let result: Record<string, unknown> = {}
      const tab = findTabBySession(msg.sessionId)

      switch (msg.method) {
        case 'Browser.getVersion':
          result = { product: 'Chrome/136.0.0.0', protocolVersion: '1.3' }
          break
        case 'Browser.close':
          browserCloseCalled += 1
          result = {}
          break
        case 'Target.getTargets':
          result = {
            targetInfos: tabs.map(t => ({
              targetId: t.targetId,
              type: 'page',
              title: t.title,
              url: t.url,
            })),
          }
          break
        case 'Target.attachToTarget': {
          const tid = String(msg.params?.targetId ?? '')
          const found = tabs.find(t => t.targetId === tid)
          result = { sessionId: found?.sessionId ?? `sid-${nextSessionNum++}` }
          break
        }
        case 'Target.createTarget': {
          const targetId = `tab-${++nextTabNum}`
          const sessionId = `sid-${nextSessionNum++}`
          const url = String(msg.params?.url ?? 'about:blank')
          tabs.push({ targetId, sessionId, url, title: `Page ${targetId}` })
          result = { targetId }
          break
        }
        case 'Target.closeTarget': {
          const tid = String(msg.params?.targetId ?? '')
          const idx = tabs.findIndex(t => t.targetId === tid)
          if (idx >= 0) tabs.splice(idx, 1)
          result = { success: true }
          break
        }
        case 'Page.navigate': {
          const requestedUrl = String(msg.params?.url ?? 'about:blank')
          const finalUrl = redirectNextNavigateTo ?? requestedUrl
          redirectNextNavigateTo = null
          liveEvalUrlOverride = null
          tab.url = finalUrl
          tab.title = finalUrl.includes('login') ? 'Sign In' : `Title for ${finalUrl}`
          result = { frameId: 'frame-1' }
          queueMicrotask(() => {
            this.emitCdpEvent('Page.loadEventFired', { timestamp: Date.now() }, msg.sessionId)
          })
          break
        }
        case 'Page.getFrameTree': {
          result = { frameTree: { frame: { id: 'main-frame-1', url: tab.url } } }
          break
        }
        case 'Page.getNavigationHistory': {
          if (navHistory) {
            navHistory.historyQueryCount = (navHistory.historyQueryCount ?? 0) + 1
            if (navHistory.failHistoryQueriesAfterInitial && navHistory.historyQueryCount > 1) {
              queueMicrotask(() => {
                if (this.readyState !== 1) return
                this.emitEvent('message', {
                  data: JSON.stringify({
                    id: msg.id,
                    error: { code: -32000, message: 'Injected getNavigationHistory failure' },
                  }),
                })
              })
              return
            }
            result = {
              currentIndex: navHistory.currentIndex,
              entries: navHistory.entries.map(e => ({ id: e.id, url: e.url, title: e.title })),
            }
          } else {
            result = {
              currentIndex: 0,
              entries: [{ id: 1, url: tab.url, title: tab.title }],
            }
          }
          break
        }
        case 'Page.navigateToHistoryEntry': {
          const entryId = Number(msg.params?.entryId ?? -1)
          const idx = navHistory?.entries.findIndex(e => e.id === entryId) ?? -1
          result = {}
          if (navHistory && idx >= 0) {
            const target = navHistory.entries[idx]!
            if (navHistory.emitSubframeFirst) {
              queueMicrotask(() => {
                if (this.readyState !== 1) return
                this.emitCdpEvent(
                  'Page.frameNavigated',
                  { frame: { id: 'subframe-ad-1', parentId: 'main-frame-1', url: 'https://ads.example/' } },
                  msg.sessionId,
                )
              })
            }
            if (typeof navHistory.emitStaleLoadAtMs === 'number') {
              setTimeout(() => {
                if (this.readyState !== 1) return
                this.emitCdpEvent('Page.loadEventFired', { timestamp: Date.now() }, msg.sessionId)
              }, navHistory.emitStaleLoadAtMs)
            }
            if (navHistory.suppressCommit) {
              break
            }
            const commit = () => {
              if (this.readyState !== 1) return
              navHistory!.currentIndex = idx
              tab.url = target.url
              tab.title = target.title
              this.emitCdpEvent(
                'Page.frameNavigated',
                { frame: { id: 'main-frame-1', url: target.url } },
                msg.sessionId,
              )
            }
            if (navHistory.delayMs > 0) {
              setTimeout(commit, navHistory.delayMs)
            } else {
              queueMicrotask(commit)
            }
          }
          break
        }
        case 'Page.reload': {
          result = {}
          const delay = navHistory?.delayMs ?? 0
          const commit = () => {
            if (this.readyState !== 1) return
            tab.title = `Reloaded ${tab.url}`
            this.emitCdpEvent('Page.loadEventFired', { timestamp: Date.now() }, msg.sessionId)
          }
          if (delay > 0) setTimeout(commit, delay)
          else queueMicrotask(commit)
          break
        }
        case 'Input.dispatchMouseEvent': {
          if (msg.params?.type === 'mousePressed' && failNextMousePressed) {
            failNextMousePressed = false
            queueMicrotask(() => {
              if (this.readyState !== 1) return
              this.emitEvent('message', {
                data: JSON.stringify({
                  id: msg.id,
                  error: { code: -32000, message: 'Injected mousePressed timeout' },
                }),
              })
            })
            return
          }
          if (
            msg.params?.type === 'mouseMoved' &&
            msg.params?.buttons === 1 &&
            failNextDragMoveAtCall !== null
          ) {
            dragMoveCount += 1
            if (dragMoveCount === failNextDragMoveAtCall) {
              failNextDragMoveAtCall = null
              queueMicrotask(() => {
                if (this.readyState !== 1) return
                this.emitEvent('message', {
                  data: JSON.stringify({
                    id: msg.id,
                    error: { code: -32000, message: 'Injected mouseMoved failure' },
                  }),
                })
              })
              return
            }
          }
          result = {}
          break
        }
        case 'Page.captureScreenshot':
          result = { data: Buffer.from(`fake-jpeg:${tab.url}`).toString('base64') }
          break
        case 'Page.startScreencast':
          if (options?.delayStartScreencastMs) {
            setTimeout(() => {
              if (this.readyState !== 1) return
              screencastActive = true
              this.emitEvent('message', { data: JSON.stringify({ id: msg.id, result: {} }) })
            }, options.delayStartScreencastMs)
            return
          }
          screencastActive = true
          result = {}
          break
        case 'Page.stopScreencast':
          screencastActive = false
          result = {}
          break
        case 'DOM.getDocument':
          result = { root: { nodeId: 1 } }
          break
        case 'DOM.querySelector':
          result = { nodeId: 42 }
          break
        case 'Runtime.evaluate': {
          const expr = String(msg.params?.expression ?? '')
          if (expr.includes('data-apsis-ref') && expr.includes('elements: out')) {
            result = {
              result: {
                value: {
                  url: tab.url,
                  title: tab.title,
                  elements: [
                    { ref: 'e1', tag: 'input', role: 'textbox', name: 'Email', type: 'email', value: '' },
                    {
                      ref: 'e2',
                      tag: 'input',
                      role: 'textbox',
                      name: 'Password',
                      type: 'password',
                      value: '[password: protected]',
                      passwordProtected: true,
                    },
                    { ref: 'e3', tag: 'button', role: 'button', name: 'Continue' },
                  ],
                },
              },
            }
          } else if (expr.includes('totalChars: total')) {
            const fullText = 'Hello Apsis Browser distilled article content for token-efficient reading.'
            result = {
              result: {
                value: {
                  url: tab.url,
                  title: tab.title,
                  content: fullText.slice(0, 30),
                  totalChars: fullText.length,
                  nextOffset: 30,
                },
              },
            }
          } else if (expr.includes("status: 'sensitive_target'") && expr.includes("status: 'focus_mismatch'")) {
            // Atomic focus & verify script for `type`
            const isPwd = expr.includes('"e2"') || expr.includes('input[type=password]')
            if (isPwd) {
              result = {
                result: {
                  value: {
                    status: 'sensitive_target',
                    descriptor: { tag: 'input', type: 'password', name: 'password', autocomplete: 'current-password' },
                  },
                },
              }
            } else if (forceFocusStatus) {
              result = {
                result: {
                  value: {
                    status: forceFocusStatus,
                    descriptor:
                      forceFocusStatus === 'sensitive_active'
                        ? { tag: 'input', type: 'password', name: 'shadow_pwd' }
                        : { tag: 'input', type: 'email', name: 'email' },
                  },
                },
              }
            } else {
              result = {
                result: {
                  value: {
                    status: 'ok',
                    descriptor: { tag: 'input', type: 'email', name: 'email', autocomplete: 'email' },
                  },
                },
              }
            }
          } else if (expr.includes('sensitive: Boolean(isSensitive(active))')) {
            // Deep active element sensitive check for `press`
            result = {
              result: {
                value: {
                  sensitive: deepActiveSensitive,
                  ...(deepActiveSensitive
                    ? { descriptor: { tag: 'input', type: 'password', name: 'password' } }
                    : {}),
                },
              },
            }
          } else if (expr.includes('hasFilledPassword(document')) {
            // Pre-flight check for non-empty password fields before `eval`
            result = { result: { value: pageHasFilledPassword } }
          } else if (expr.includes('found: true') && expr.includes('x: Math.round')) {
            // Locate element for `click`
            result = { result: { value: { found: true, x: 120, y: 240 } } }
          } else if (expr.includes('__passwordReadAttempted')) {
            result = { result: { value: { value: `evaluated:${tab.title}`, passwordReadMasked: false } } }
          } else {
            result = { result: { value: { url: liveEvalUrlOverride ?? tab.url, title: tab.title } } }
          }
          break
        }
        default:
          result = {}
      }

      queueMicrotask(() => {
        if (this.readyState !== 1) return
        this.emitEvent('message', { data: JSON.stringify({ id: msg.id, result }) })
      })
    }

    close(): void {
      if (this.readyState === 3) return
      this.readyState = 3
      this.emitEvent('close', { code: 1000, reason: 'closed' })
    }
  }

  return {
    webSocketFactory: () => new MockCdpWebSocket(),
    sentCommands,
    tabs,
    getSocket: () => activeSocket,
    isScreencastActive: () => screencastActive,
    getBrowserCloseCalled: () => browserCloseCalled,
    setPageHasFilledPassword: (v: boolean) => {
      pageHasFilledPassword = v
    },
    setDeepActiveSensitive: (v: boolean) => {
      deepActiveSensitive = v
    },
    setForceFocusStatus: (v: 'ok' | 'focus_mismatch' | 'sensitive_active' | null) => {
      forceFocusStatus = v
    },
    setRedirectNextNavigateTo: (url: string | null) => {
      redirectNextNavigateTo = url
    },
    setLiveEvalUrlOverride: (url: string | null) => {
      liveEvalUrlOverride = url
    },
    setFailDragMoveAtCall: (callIdx: number | null) => {
      failNextDragMoveAtCall = callIdx
      dragMoveCount = 0
    },
    setFailNextMousePressed: (v: boolean) => {
      failNextMousePressed = v
    },
    setNavigationHistory: (
      history: {
        currentIndex: number
        entries: Array<{ id: number; url: string; title: string }>
        delayMs?: number
        emitSubframeFirst?: boolean
        emitStaleLoadAtMs?: number
        suppressCommit?: boolean
        failHistoryQueriesAfterInitial?: boolean
      } | null,
    ) => {
      navHistory = history
        ? {
            currentIndex: history.currentIndex,
            entries: history.entries.map(e => ({ ...e })),
            delayMs: history.delayMs ?? 0,
            ...(history.emitSubframeFirst ? { emitSubframeFirst: true } : {}),
            ...(typeof history.emitStaleLoadAtMs === 'number'
              ? { emitStaleLoadAtMs: history.emitStaleLoadAtMs }
              : {}),
            ...(history.suppressCommit ? { suppressCommit: true } : {}),
            ...(history.failHistoryQueriesAfterInitial
              ? { failHistoryQueriesAfterInitial: true, historyQueryCount: 0 }
              : {}),
          }
        : null
    },
    setActiveTabState(url: string, title: string, idx = 0) {
      if (tabs[idx]) {
        tabs[idx]!.url = url
        tabs[idx]!.title = title
      }
    },
    removeTab(targetId: string) {
      const idx = tabs.findIndex(t => t.targetId === targetId)
      if (idx >= 0) tabs.splice(idx, 1)
    },
  }
}

function makeDefaultConfig(overrides?: Partial<BrowserPluginConfig>): BrowserPluginConfig {
  return {
    enabled: true,
    defaultHeadless: true,
    idleTimeoutMinutes: 15,
    viewportWidth: 1280,
    viewportHeight: 800,
    executablePath: '',
    customCdpUrl: '',
    ...overrides,
  }
}

describe('@apsis-ai/browser manager & zero-dep CDP engine', () => {
  it('stays strictly lazy at boot (0 launched processes), auto-closes after idle timeout, and guards stale idle timers during pause', async () => {
    vi.useFakeTimers()
    const homeDir = makeTempDir('apsis-browser-lazy-')
    const rig = createMockCdpRig()
    let launchCount = 0
    let terminateCount = 0

    const manager = new ApsisBrowserManager({
      dshHomeDir: homeDir,
      getConfig: () => makeDefaultConfig({ idleTimeoutMinutes: 15 }),
      getBlockedLocalPorts: () => [3180],
      deps: {
        now: () => Date.now(),
        webSocketFactory: rig.webSocketFactory,
        discoverExecutable: () => ({ executablePath: '/mock/chrome', label: 'Google Chrome' }),
        launchBrowser: async opts => {
          launchCount += 1
          return {
            child: { pid: 9999, exitCode: 0, killed: false } as unknown as ChildProcess,
            wsUrl: 'ws://127.0.0.1:9999/devtools/browser/1',
            executablePath: opts.executablePath,
            executableLabel: opts.executableLabel,
            profileDir: opts.profileDir,
            headless: opts.headless,
          }
        },
        terminateProcess: async (_child, cdpClose) => {
          terminateCount += 1
          await cdpClose?.()
        },
      },
    })

    expect(manager.getSnapshot().status).toBe('idle')
    expect(launchCount).toBe(0)

    // Non-launching queries when idle MUST NOT start Chrome
    const idleLogs = await manager.executeToolAction({ action: 'console' })
    expect(idleLogs.ok).toBe(true)
    expect(idleLogs.console).toEqual([])
    expect(launchCount).toBe(0)

    // Blocked URL MUST be rejected BEFORE launching Chrome!
    const blockedRes = await manager.executeToolAction({ action: 'open', url: 'http://127.0.0.1:3180/secret' })
    expect(blockedRes.ok).toBe(false)
    expect(blockedRes.error).toMatch(/loopback port 3180/i)
    expect(launchCount).toBe(0)

    // First valid open launches Chrome lazily
    const opened = await manager.executeToolAction({ action: 'open', url: 'https://example.com/start' })
    expect(opened.ok).toBe(true)
    expect(launchCount).toBe(1)
    expect(manager.getSnapshot().status).toBe('running')
    expect(manager.getSnapshot().idleExpiresAt).not.toBeNull()

    // Enter handoff -> idle timer pauses and NEVER closes while user is interacting!
    await manager.executeUiAction({ action: 'handoff', reason: 'login' })
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(terminateCount).toBe(0)
    expect(manager.getSnapshot().status).toBe('paused_for_human')

    // Hand back -> idle timer resumes cleanly and closes after 15 minutes of inactivity
    await manager.executeUiAction({ action: 'handback' })
    await vi.advanceTimersByTimeAsync(15 * 60_000 + 50)
    expect(terminateCount).toBe(1)
    expect(rig.getBrowserCloseCalled()).toBe(1)
    expect(manager.getSnapshot().status).toBe('idle')

    await manager.dispose()
  })

  it('executes snapshot, read, click, atomic type/press/eval password guards, disk-persisted screenshot pruning, workspace-confined upload, tabs, and GUID downloads', async () => {
    const homeDir = makeTempDir('apsis-browser-actions-')
    const workspaceDir = join(homeDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    const uploadFile = join(workspaceDir, 'sample.txt')
    const outsideFile = join(homeDir, 'secret-outside.txt')
    writeFileSync(uploadFile, 'hello upload', 'utf8')
    writeFileSync(outsideFile, 'do not upload', 'utf8')
    const rig = createMockCdpRig()

    const manager = new ApsisBrowserManager({
      dshHomeDir: homeDir,
      getConfig: () => makeDefaultConfig(),
      deps: {
        webSocketFactory: rig.webSocketFactory,
        discoverExecutable: () => ({ executablePath: '/mock/chrome', label: 'Google Chrome' }),
        launchBrowser: async opts => ({
          child: { pid: 1001, exitCode: 0, killed: false } as unknown as ChildProcess,
          wsUrl: 'ws://127.0.0.1:1001/devtools/browser/1',
          executablePath: opts.executablePath,
          executableLabel: opts.executableLabel,
          profileDir: opts.profileDir,
          headless: opts.headless,
        }),
        terminateProcess: async (_child, cdpClose) => {
          await cdpClose?.()
        },
      },
    })

    const execCtx = { sessionId: 'sess-1', workingDirectory: workspaceDir, workspaceRoot: workspaceDir }

    try {
      const openRes = await manager.executeToolAction({ action: 'open', url: 'https://example.com/login' }, undefined, execCtx)
      expect(openRes.ok).toBe(true)
      expect(openRes.title).toBe('Sign In')

      // Snapshot returns refs & masks password field as [password: protected]
      const snapRes = await manager.executeToolAction({ action: 'snapshot' }, undefined, execCtx)
      expect(snapRes.ok).toBe(true)
      expect(snapRes.elements).toHaveLength(3)
      expect(snapRes.elements?.[1]).toMatchObject({
        ref: 'e2',
        passwordProtected: true,
        value: '[password: protected]',
      })

      // Typing into normal email field succeeds
      const typeEmail = await manager.executeToolAction(
        { action: 'type', ref: 'e1', text: 'alice@example.com', clear: true },
        undefined,
        execCtx,
      )
      expect(typeEmail.ok).toBe(true)
      expect(rig.sentCommands.some(c => c.method === 'Input.insertText' && c.params?.text === 'alice@example.com')).toBe(true)

      // Typing into password field e2 is HARD-REFUSED before Input.insertText!
      const typePwd = await manager.executeToolAction({ action: 'type', ref: 'e2', text: 'my-secret-pass' }, undefined, execCtx)
      expect(typePwd.ok).toBe(false)
      expect(typePwd.error).toMatch(/password|handoff/i)
      expect(rig.sentCommands.some(c => c.method === 'Input.insertText' && c.params?.text === 'my-secret-pass')).toBe(false)

      // Focus mismatch or Shadow DOM sensitive active element MUST abort type BEFORE Input.insertText!
      rig.setForceFocusStatus('focus_mismatch')
      const mismatchType = await manager.executeToolAction({ action: 'type', ref: 'e1', text: 'should-not-send' }, undefined, execCtx)
      expect(mismatchType.ok).toBe(false)
      expect(mismatchType.error).toMatch(/focus/i)
      expect(rig.sentCommands.some(c => c.method === 'Input.insertText' && c.params?.text === 'should-not-send')).toBe(false)

      rig.setForceFocusStatus('sensitive_active')
      const shadowType = await manager.executeToolAction({ action: 'type', ref: 'e1', text: 'shadow-secret' }, undefined, execCtx)
      expect(shadowType.ok).toBe(false)
      expect(rig.sentCommands.some(c => c.method === 'Input.insertText' && c.params?.text === 'shadow-secret')).toBe(false)
      rig.setForceFocusStatus(null)

      // `press` refuses keystrokes when deep active element is sensitive!
      rig.setDeepActiveSensitive(true)
      const blockedPress = await manager.executeToolAction({ action: 'press', key: 'a' }, undefined, execCtx)
      expect(blockedPress.ok).toBe(false)
      expect(blockedPress.error).toMatch(/password|credential/i)
      rig.setDeepActiveSensitive(false)

      // `eval` blocks direct password probe AND hard-refuses ANY script when page has a non-empty password input!
      const badEval = await manager.executeToolAction(
        { action: 'eval', script: 'document.querySelector(\'input[type="password"]\').value' },
        undefined,
        execCtx,
      )
      expect(badEval.ok).toBe(false)

      rig.setPageHasFilledPassword(true)
      const filledPwdEval = await manager.executeToolAction({ action: 'eval', script: 'document.title' }, undefined, execCtx)
      expect(filledPwdEval.ok).toBe(false)
      expect(filledPwdEval.error).toMatch(/password/i)
      rig.setPageHasFilledPassword(false)

      const okEval = await manager.executeToolAction({ action: 'eval', script: 'document.title' }, undefined, execCtx)
      expect(okEval.ok).toBe(true)
      expect(okEval.evalResult).toBe('evaluated:Sign In')

      // Read supports pagination
      const readRes = await manager.executeToolAction({ action: 'read', offset: 0, maxChars: 200 }, undefined, execCtx)
      expect(readRes.ok).toBe(true)
      expect(readRes.nextOffset).toBe(30)
      expect(readRes.totalChars).toBeGreaterThan(30)

      // Click, press, scroll
      expect((await manager.executeToolAction({ action: 'click', ref: 'e3' }, undefined, execCtx)).ok).toBe(true)
      expect((await manager.executeToolAction({ action: 'press', key: 'Enter' }, undefined, execCtx)).ok).toBe(true)
      expect((await manager.executeToolAction({ action: 'scroll', direction: 'down', amount: 400 }, undefined, execCtx)).ok).toBe(true)

      // Screenshot saves JPEG to $DSH_HOME/browser-profile/screenshots/, omits Base64 from tool JSON, and prunes >20!
      const shotRes = await manager.executeToolAction({ action: 'screenshot' }, undefined, execCtx)
      expect(shotRes.ok).toBe(true)
      expect(shotRes.screenshotBase64).toBeUndefined()
      expect(shotRes.screenshotPath).toBeTruthy()
      expect(existsSync(shotRes.screenshotPath!)).toBe(true)
      expect(shotRes.screenshotBytes).toBeGreaterThan(0)
      expect(manager.getLatestFrame()?.seq).toBeGreaterThan(0)

      // Pre-populate 22 screenshots and verify capture prunes oldest down to <= 20
      for (let i = 0; i < 22; i++) {
        writeFileSync(join(manager.browserScreenshotsDir, `shot-000000000000${String(i).padStart(2, '0')}.jpg`), 'old')
      }
      await manager.executeToolAction({ action: 'screenshot' }, undefined, execCtx)
      expect(readdirSync(manager.browserScreenshotsDir).length).toBeLessThanOrEqual(20)

      // Upload MUST fail closed without workspace context, reject ../ escape, and accept workspace-confined files!
      const noCtxUpload = await manager.executeToolAction(
        { action: 'upload', selector: 'input[type="file"]', files: [uploadFile] },
        undefined,
        { sessionId: 'sess-1' },
      )
      expect(noCtxUpload.ok).toBe(false)
      expect(noCtxUpload.error).toMatch(/workspace/i)

      const escapeUpload = await manager.executeToolAction(
        { action: 'upload', selector: 'input[type="file"]', files: ['../secret-outside.txt'] },
        undefined,
        execCtx,
      )
      expect(escapeUpload.ok).toBe(false)
      expect(escapeUpload.error).toMatch(/outside|escape|confine/i)

      const upRes = await manager.executeToolAction(
        { action: 'upload', selector: 'input[type="file"]', files: ['sample.txt'] },
        undefined,
        execCtx,
      )
      expect(upRes.ok).toBe(true)
      expect(rig.sentCommands.some(c => c.method === 'DOM.setFileInputFiles')).toBe(true)

      const newTabRes = await manager.executeToolAction(
        { action: 'tabs', tabOp: 'new', url: 'https://example.com/docs' },
        undefined,
        execCtx,
      )
      expect(newTabRes.ok).toBe(true)
      expect(newTabRes.tabs?.length).toBe(2)

      // Diagnostic ring buffers capture console, network, and GUID-based local downloads scoped to the active bound target
      const sock = rig.getSocket()!
      const activeTab = rig.tabs[1]!
      sock.emitCdpEvent('Runtime.consoleAPICalled', { type: 'warn', args: [{ type: 'string', value: 'cache miss' }] }, activeTab.sessionId)
      sock.emitCdpEvent('Network.requestWillBeSent', { requestId: 'r1', request: { url: 'https://example.com/api', method: 'GET' }, type: 'Fetch' }, activeTab.sessionId)
      sock.emitCdpEvent('Network.responseReceived', { requestId: 'r1', response: { url: 'https://example.com/api', status: 200 }, type: 'Fetch' }, activeTab.sessionId)
      sock.emitCdpEvent('Browser.downloadWillBegin', { guid: 'dl-guid-1', frameId: activeTab.targetId, suggestedFilename: 'report.pdf', url: 'https://example.com/report.pdf' })
      sock.emitCdpEvent('Browser.downloadProgress', { guid: 'dl-guid-1', state: 'completed' })

      expect((await manager.executeToolAction({ action: 'console' }, undefined, execCtx)).console?.[0]?.text).toBe('cache miss')
      expect((await manager.executeToolAction({ action: 'network' }, undefined, execCtx)).network?.[0]).toMatchObject({
        url: 'https://example.com/api',
        status: 200,
      })
      const dl = (await manager.executeToolAction({ action: 'downloads' }, undefined, execCtx)).downloads?.[0]
      expect(dl).toMatchObject({
        guid: 'dl-guid-1',
        suggestedFilename: 'report.pdf',
        state: 'completed',
      })
      // Local download path uses GUID under downloadsDir matching Chromium allowAndName behavior
      expect(dl?.path.endsWith('dl-guid-1')).toBe(true)
    } finally {
      await manager.dispose()
    }
  })

  it('enforces CDP Fetch.requestPaused interception, skips unsafe initial targets, and blocks post-redirect unsafe live URLs', async () => {
    const homeDir = makeTempDir('apsis-browser-fetch-')
    // Initial tab sits on forbidden chrome://settings -> manager MUST NOT attach to it, creating safe about:blank!
    const rig = createMockCdpRig({
      initialTabs: [{ targetId: 'tab-unsafe', url: 'chrome://settings', title: 'Settings' }],
    })

    const manager = new ApsisBrowserManager({
      dshHomeDir: homeDir,
      getConfig: () => makeDefaultConfig(),
      getBlockedLocalPorts: () => [3180],
      deps: {
        webSocketFactory: rig.webSocketFactory,
        discoverExecutable: () => ({ executablePath: '/mock/chrome', label: 'Google Chrome' }),
        launchBrowser: async opts => ({
          child: { pid: 1099, exitCode: 0, killed: false } as unknown as ChildProcess,
          wsUrl: 'ws://127.0.0.1:1099/devtools/browser/1',
          executablePath: opts.executablePath,
          executableLabel: opts.executableLabel,
          profileDir: opts.profileDir,
          headless: opts.headless,
        }),
        terminateProcess: async (_child, cdpClose) => {
          await cdpClose?.()
        },
      },
    })

    try {
      const opened = await manager.executeToolAction({ action: 'open', url: 'https://example.com/' })
      expect(opened.ok).toBe(true)
      // Must have created a fresh safe target instead of attaching to tab-unsafe (chrome://settings)
      expect(rig.sentCommands.some(c => c.method === 'Target.createTarget')).toBe(true)
      expect(
        rig.sentCommands.some(c => c.method === 'Target.attachToTarget' && c.params?.targetId === 'tab-unsafe'),
      ).toBe(false)
      // Must have enabled CDP Fetch interception on attached target
      expect(rig.sentCommands.some(c => c.method === 'Fetch.enable')).toBe(true)

      // Emit Fetch.requestPaused for blocked Apsis port & cloud metadata -> MUST fail with BlockedByClient!
      const sock = rig.getSocket()!
      const activeSid = rig.tabs[1]!.sessionId
      sock.emitCdpEvent(
        'Fetch.requestPaused',
        {
          requestId: 'req-blocked-apsis',
          request: { url: 'http://127.0.0.1:3180/api/apsis/stream', method: 'GET' },
          resourceType: 'Fetch',
        },
        activeSid,
      )
      sock.emitCdpEvent(
        'Fetch.requestPaused',
        {
          requestId: 'req-blocked-meta',
          request: { url: 'http://169.254.169.254/latest/meta-data/', method: 'GET' },
          resourceType: 'Document',
        },
        activeSid,
      )
      sock.emitCdpEvent(
        'Fetch.requestPaused',
        {
          requestId: 'req-allowed',
          request: { url: 'https://cdn.example.com/logo.png', method: 'GET' },
          resourceType: 'Image',
        },
        activeSid,
      )
      await new Promise(r => setTimeout(r, 15))

      expect(
        rig.sentCommands.some(
          c =>
            c.method === 'Fetch.failRequest' &&
            c.params?.requestId === 'req-blocked-apsis' &&
            c.params?.errorReason === 'BlockedByClient',
        ),
      ).toBe(true)
      expect(
        rig.sentCommands.some(
          c =>
            c.method === 'Fetch.failRequest' &&
            c.params?.requestId === 'req-blocked-meta' &&
            c.params?.errorReason === 'BlockedByClient',
        ),
      ).toBe(true)
      expect(
        rig.sentCommands.some(
          c => c.method === 'Fetch.continueRequest' && c.params?.requestId === 'req-allowed',
        ),
      ).toBe(true)

      // Post-redirect to blocked URL MUST fail `open` and navigate back to about:blank!
      rig.setRedirectNextNavigateTo('http://127.0.0.1:3180/admin')
      const redirected = await manager.executeToolAction({ action: 'open', url: 'https://redirector.example.com/' })
      expect(redirected.ok).toBe(false)
      expect(redirected.error).toMatch(/blocked|3180/i)
      expect(rig.tabs[1]?.url).toBe('about:blank')
    } finally {
      await manager.dispose()
    }
  })

  it('isolates tabs & handoffDelta per session so concurrent sessions never cross-contaminate', async () => {
    const homeDir = makeTempDir('apsis-browser-sessions-')
    const rig = createMockCdpRig()

    const manager = new ApsisBrowserManager({
      dshHomeDir: homeDir,
      getConfig: () => makeDefaultConfig(),
      deps: {
        webSocketFactory: rig.webSocketFactory,
        discoverExecutable: () => ({ executablePath: '/mock/chrome', label: 'Google Chrome' }),
        launchBrowser: async opts => ({
          child: { pid: 1200, exitCode: 0, killed: false } as unknown as ChildProcess,
          wsUrl: 'ws://127.0.0.1:1200/devtools/browser/1',
          executablePath: opts.executablePath,
          executableLabel: opts.executableLabel,
          profileDir: opts.profileDir,
          headless: opts.headless,
        }),
        terminateProcess: async (_child, cdpClose) => {
          await cdpClose?.()
        },
      },
    })

    try {
      // Session A opens page A on initial tab-1
      const resA = await manager.executeToolAction(
        { action: 'open', url: 'https://a.example.com/login' },
        undefined,
        { sessionId: 'session-A' },
      )
      expect(resA.ok).toBe(true)
      const tabA = manager.getSnapshot().activeTabId

      // Session B opens page B -> gets its OWN isolated tab!
      const resB = await manager.executeToolAction(
        { action: 'open', url: 'https://b.example.com/docs' },
        undefined,
        { sessionId: 'session-B' },
      )
      expect(resB.ok).toBe(true)
      const tabB = manager.getSnapshot().activeTabId
      expect(tabB).not.toBe(tabA)

      // User takes over on Session B's tab (currently active), navigates, and hands back
      await manager.executeUiAction({ action: 'handoff', reason: '2fa' })
      rig.setActiveTabState('https://b.example.com/verified', 'Verified B', 1)
      await manager.executeUiAction({ action: 'handback' })

      // Session A MUST NOT receive Session B's handoffDelta!
      const snapA = await manager.executeToolAction({ action: 'snapshot' }, undefined, { sessionId: 'session-A' })
      expect(snapA.ok).toBe(true)
      expect(snapA.handoffDelta).toBeUndefined()
      expect(snapA.url).toBe('https://a.example.com/login')

      // Session B receives its own handoffDelta once!
      const snapB = await manager.executeToolAction({ action: 'snapshot' }, undefined, { sessionId: 'session-B' })
      expect(snapB.ok).toBe(true)
      expect(snapB.handoffDelta).toContain('https://b.example.com/verified')
    } finally {
      await manager.dispose()
    }
  })

  it('reuses isolated profile on popOutVisible (noting unsaved form drafts), blocks model close while paused, resyncs closed tab on handback, and eliminates screencast zero-subscriber race', async () => {
    const homeDir = makeTempDir('apsis-browser-handoff-')
    const rig = createMockCdpRig({ delayStartScreencastMs: 30 })
    const launchedModes: Array<{ headless: boolean; profileDir: string }> = []

    const manager = new ApsisBrowserManager({
      dshHomeDir: homeDir,
      getConfig: () => makeDefaultConfig({ defaultHeadless: true }),
      deps: {
        webSocketFactory: rig.webSocketFactory,
        discoverExecutable: () => ({ executablePath: '/mock/chrome', label: 'Google Chrome' }),
        launchBrowser: async opts => {
          launchedModes.push({ headless: opts.headless, profileDir: opts.profileDir })
          return {
            child: { pid: 2000 + launchedModes.length, exitCode: 0, killed: false } as unknown as ChildProcess,
            wsUrl: `ws://127.0.0.1:${String(2000 + launchedModes.length)}/devtools/browser/1`,
            executablePath: opts.executablePath,
            executableLabel: opts.executableLabel,
            profileDir: opts.profileDir,
            headless: opts.headless,
          }
        },
        terminateProcess: async (_child, cdpClose) => {
          await cdpClose?.()
        },
      },
    })

    try {
      await manager.executeToolAction({ action: 'open', url: 'https://example.com/login' })
      expect(launchedModes).toHaveLength(1)
      expect(launchedModes[0]?.headless).toBe(true)

      // Zero-subscriber race: subscribe and IMMEDIATELY unsubscribe while startScreencast is still in-flight!
      const unsubRace = manager.subscribeStream(() => {})
      unsubRace()
      await new Promise(r => setTimeout(r, 60))
      expect(rig.isScreencastActive()).toBe(false)

      // Normal screencast subscribe/ack/unsubscribe lifecycle
      const receivedEvents: string[] = []
      const unsub = manager.subscribeStream(ev => {
        receivedEvents.push(ev.type)
      })
      await new Promise(r => setTimeout(r, 60))
      expect(rig.isScreencastActive()).toBe(true)

      rig.getSocket()!.emitCdpEvent(
        'Page.screencastFrame',
        { data: Buffer.from('frame-1').toString('base64'), sessionId: 77, metadata: { deviceWidth: 1280, deviceHeight: 800 } },
        'sid-1',
      )
      await new Promise(r => setTimeout(r, 20))
      expect(receivedEvents).toContain('frame')
      expect(rig.sentCommands.some(c => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 77)).toBe(true)

      unsub()
      await new Promise(r => setTimeout(r, 20))
      expect(rig.isScreencastActive()).toBe(false)

      // One-click popOutVisible relaunches visible browser with SAME profileDir & explicitly notes unsaved form drafts!
      const popOut = await manager.executeUiAction({ action: 'popOutVisible' })
      expect(popOut.ok).toBe(true)
      expect(popOut.summary).toMatch(/unsaved .*form/i)
      expect(launchedModes).toHaveLength(2)
      expect(launchedModes[1]?.headless).toBe(false)
      expect(launchedModes[1]?.profileDir).toBe(launchedModes[0]?.profileDir)
      expect(manager.getSnapshot().mode).toBe('visible')
      expect(manager.getSnapshot().pausedForHuman).toBe(true)

      // While pausedForHuman, AI tool calls return pausedForHuman: true AND model `close` is REFUSED!
      const pausedTool = await manager.executeToolAction({ action: 'click', ref: 'e3' })
      expect(pausedTool.ok).toBe(true)
      expect(pausedTool.pausedForHuman).toBe(true)

      const blockedClose = await manager.executeToolAction({ action: 'close' })
      expect(blockedClose.ok).toBe(false)
      expect(blockedClose.error).toMatch(/paused|control|handback/i)
      expect(manager.getSnapshot().status).toBe('paused_for_human')

      // Simulate user closing the original active tab in the visible window and opening a dashboard tab
      const oldActiveTab = manager.getSnapshot().activeTabId!
      rig.tabs.push({
        targetId: 'tab-user-dash',
        sessionId: 'sid-user-dash',
        url: 'https://example.com/dashboard',
        title: 'Dashboard',
      })
      rig.removeTab(oldActiveTab)

      const handback = await manager.executeUiAction({ action: 'handback' })
      expect(handback.ok).toBe(true)
      expect(handback.summary).toContain('https://example.com/dashboard')
      expect(manager.getSnapshot().pausedForHuman).toBe(false)
      expect(manager.getSnapshot().activeTabId).toBe('tab-user-dash')

      // Next AI tool call automatically receives `handoffDelta` once!
      const resumed = await manager.executeToolAction({ action: 'snapshot' })
      expect(resumed.ok).toBe(true)
      expect(resumed.handoffDelta).toContain('https://example.com/dashboard')
      const secondAfterResume = await manager.executeToolAction({ action: 'snapshot' })
      expect(secondAfterResume.handoffDelta).toBeUndefined()
    } finally {
      await manager.dispose()
    }
  })

  it('aborts & terminates late-resolving launch on dispose(), survives handshake disconnect without TDZ crash, and clears frames + kills child on unexpected disconnect', async () => {
    // 1. Dispose during in-flight launch terminates late-resolving browser cleanly
    const homeDir1 = makeTempDir('apsis-browser-dispose-race-')
    let releaseLaunch: (() => void) | null = null
    let lateTerminated = 0
    const rig1 = createMockCdpRig()
    const mgr1 = new ApsisBrowserManager({
      dshHomeDir: homeDir1,
      getConfig: () => makeDefaultConfig(),
      deps: {
        webSocketFactory: rig1.webSocketFactory,
        discoverExecutable: () => ({ executablePath: '/mock/chrome', label: 'Google Chrome' }),
        launchBrowser: async opts => {
          await new Promise<void>(r => {
            releaseLaunch = r
          })
          return {
            child: { pid: 5555, exitCode: null, killed: false } as unknown as ChildProcess,
            wsUrl: 'ws://127.0.0.1:5555/devtools/browser/1',
            executablePath: opts.executablePath,
            executableLabel: opts.executableLabel,
            profileDir: opts.profileDir,
            headless: opts.headless,
          }
        },
        terminateProcess: async () => {
          lateTerminated += 1
        },
      },
    })

    const pendingOpen = mgr1.executeToolAction({ action: 'open', url: 'https://example.com' })
    await new Promise(r => setTimeout(r, 10))
    const disposePromise = mgr1.dispose()
    releaseLaunch?.()
    const [openOutcome] = await Promise.all([pendingOpen, disposePromise])
    expect(openOutcome.ok).toBe(false)
    expect(lateTerminated).toBe(1)
    expect(mgr1.getSnapshot().status).toBe('idle')

    // 2. WebSocket closing during CDP connect handshake rejects cleanly without ReferenceError/TDZ!
    const homeDir2 = makeTempDir('apsis-browser-handshake-drop-')
    const rig2 = createMockCdpRig({ closeOnMethod: 'Browser.setDownloadBehavior' })
    let handshakeTerminated = 0
    const mgr2 = new ApsisBrowserManager({
      dshHomeDir: homeDir2,
      getConfig: () => makeDefaultConfig(),
      deps: {
        webSocketFactory: rig2.webSocketFactory,
        discoverExecutable: () => ({ executablePath: '/mock/chrome', label: 'Google Chrome' }),
        launchBrowser: async opts => ({
          child: { pid: 5556, exitCode: null, killed: false } as unknown as ChildProcess,
          wsUrl: 'ws://127.0.0.1:5556/devtools/browser/1',
          executablePath: opts.executablePath,
          executableLabel: opts.executableLabel,
          profileDir: opts.profileDir,
          headless: opts.headless,
        }),
        terminateProcess: async () => {
          handshakeTerminated += 1
        },
      },
    })
    const dropRes = await mgr2.executeToolAction({ action: 'open', url: 'https://example.com' })
    expect(dropRes.ok).toBe(false)
    expect(dropRes.error).toMatch(/CDP WebSocket closed/i)
    expect(dropRes.error).not.toMatch(/Cannot access|ReferenceError/i)
    expect(handshakeTerminated).toBe(1)
    await mgr2.dispose()

    // 3. Unexpected runtime CDP disconnect terminates managed child AND clears latestFrame!
    const homeDir3 = makeTempDir('apsis-browser-runtime-drop-')
    const rig3 = createMockCdpRig()
    let unexpectedTerminated = 0
    const mgr3 = new ApsisBrowserManager({
      dshHomeDir: homeDir3,
      getConfig: () => makeDefaultConfig(),
      deps: {
        webSocketFactory: rig3.webSocketFactory,
        discoverExecutable: () => ({ executablePath: '/mock/chrome', label: 'Google Chrome' }),
        launchBrowser: async opts => ({
          child: { pid: 5557, exitCode: null, killed: false } as unknown as ChildProcess,
          wsUrl: 'ws://127.0.0.1:5557/devtools/browser/1',
          executablePath: opts.executablePath,
          executableLabel: opts.executableLabel,
          profileDir: opts.profileDir,
          headless: opts.headless,
        }),
        terminateProcess: async () => {
          unexpectedTerminated += 1
        },
      },
    })
    try {
      await mgr3.executeToolAction({ action: 'open', url: 'https://example.com' })
      await mgr3.executeToolAction({ action: 'screenshot' })
      expect(mgr3.getLatestFrame()).not.toBeNull()

      // Simulate browser CDP WebSocket crashing unexpectedly
      rig3.getSocket()!.close()
      await new Promise(r => setTimeout(r, 25))
      expect(mgr3.getSnapshot().status).toBe('idle')
      expect(mgr3.getLatestFrame()).toBeNull()
      expect(unexpectedTerminated).toBe(1)
    } finally {
      await mgr3.dispose()
    }
  })

  it('connects to custom remote CDP non-destructively (never sets download behavior, refuses local upload, never sends Browser.close) and supports probeRemoteCdp', async () => {
    const homeDir = makeTempDir('apsis-browser-remote-')
    const workspaceFile = join(homeDir, 'doc.txt')
    writeFileSync(workspaceFile, 'local file', 'utf8')
    const rig = createMockCdpRig()
    let terminateCalled = 0

    const mockFetch = (async (url: string) => {
      if (url.endsWith('/json/version')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            Browser: 'Chrome/136.0.7103.48',
            'Protocol-Version': '1.3',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/browser/shared-id',
          }),
        } as unknown as Response
      }
      if (url.endsWith('/json/list')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ type: 'page', id: 'p1' }, { type: 'page', id: 'p2' }],
        } as unknown as Response
      }
      return { ok: false, status: 404, json: async () => ({}) } as unknown as Response
    }) as unknown as typeof fetch

    const resolved = await resolveCdpEndpoint('http://127.0.0.1:9223', { fetchFn: mockFetch })
    expect(resolved.wsUrl).toBe('ws://127.0.0.1:9223/devtools/browser/shared-id')
    expect(resolved.targetsCount).toBe(2)

    const probed = await probeRemoteCdp('http://127.0.0.1:9223', { fetchFn: mockFetch })
    expect(probed).toEqual({
      ok: true,
      browser: 'Chrome/136.0.7103.48',
      protocolVersion: '1.3',
      targetsCount: 2,
    })

    const manager = new ApsisBrowserManager({
      dshHomeDir: homeDir,
      getConfig: () => makeDefaultConfig({ customCdpUrl: 'http://127.0.0.1:9223' }),
      deps: {
        fetchFn: mockFetch,
        webSocketFactory: rig.webSocketFactory,
        terminateProcess: async () => {
          terminateCalled += 1
        },
      },
    })

    try {
      const opened = await manager.executeToolAction({ action: 'open', url: 'https://example.com/' })
      expect(opened.ok).toBe(true)
      expect(manager.getSnapshot().mode).toBe('remote_cdp')

      // MUST NEVER mutate user's external browser download settings in remote_cdp mode!
      expect(rig.sentCommands.some(c => c.method === 'Browser.setDownloadBehavior')).toBe(false)

      // Local file upload MUST be refused in remote_cdp mode!
      const remoteUpload = await manager.executeToolAction(
        { action: 'upload', selector: 'input[type="file"]', files: [workspaceFile] },
        undefined,
        { sessionId: 's1', workingDirectory: homeDir, workspaceRoot: homeDir },
      )
      expect(remoteUpload.ok).toBe(false)
      expect(remoteUpload.error).toMatch(/remote_cdp/i)

      // popOutVisible brings external browser to front WITHOUT killing or relaunching
      const pop = await manager.executeUiAction({ action: 'popOutVisible' })
      expect(pop.ok).toBe(true)
      expect(rig.sentCommands.some(c => c.method === 'Page.bringToFront')).toBe(true)
      expect(rig.getBrowserCloseCalled()).toBe(0)

      // Closing detaches cleanly without killing the user's external browser!
      await manager.closeBrowser('done')
      expect(rig.getBrowserCloseCalled()).toBe(0)
      expect(terminateCalled).toBe(0)
      expect(manager.getSnapshot().status).toBe('idle')
    } finally {
      await manager.dispose()
    }
  })

  it('UX-4 R2 Codex P2-11 & P2-12: drag always releases mouse on mid-move error and goBack/goForward/reload wait for commit + emit snapshot', async () => {
    const homeDir = makeTempDir('apsis-browser-r2-codex-')
    const rig = createMockCdpRig()
    const snapshots: Array<{ url: string; title: string }> = []

    const manager = new ApsisBrowserManager({
      dshHomeDir: homeDir,
      getConfig: () => makeDefaultConfig(),
      deps: {
        webSocketFactory: rig.webSocketFactory,
        discoverExecutable: () => ({ executablePath: '/mock/chrome', label: 'Google Chrome' }),
        launchBrowser: async opts => ({
          child: { pid: 7771, exitCode: null, killed: false } as unknown as ChildProcess,
          wsUrl: 'ws://127.0.0.1:7771/devtools/browser/1',
          executablePath: opts.executablePath,
          executableLabel: opts.executableLabel,
          profileDir: opts.profileDir,
          headless: opts.headless,
        }),
        terminateProcess: async () => undefined,
      },
    })
    const unsub = manager.subscribeStream(ev => {
      if (ev.type === 'snapshot') {
        snapshots.push({ url: ev.data.url, title: ev.data.title })
      }
    })

    try {
      await manager.executeToolAction({ action: 'open', url: 'https://example.com/page-2' })

      // P2-12: Delayed goBack waits for navigation commit, refreshes meta, emits snapshot, and captures updated frame
      rig.setNavigationHistory({
        currentIndex: 1,
        entries: [
          { id: 10, url: 'https://example.com/page-1', title: 'Page One' },
          { id: 20, url: 'https://example.com/page-2', title: 'Page Two' },
        ],
        delayMs: 35,
      })
      snapshots.length = 0
      const backRes = await manager.executeUiAction({ action: 'goBack' })
      expect(backRes.ok).toBe(true)
      expect(backRes.snapshot?.url).toBe('https://example.com/page-1')
      expect(backRes.snapshot?.title).toBe('Page One')
      expect(snapshots.some(s => s.url === 'https://example.com/page-1')).toBe(true)
      const frameDecoded = Buffer.from(manager.getLatestFrame()!.data, 'base64').toString('utf8')
      expect(frameDecoded).toContain('https://example.com/page-1')

      // At history start boundary: honest `moved: false` summary instead of misleading "Navigated back."
      const boundaryRes = await manager.executeUiAction({ action: 'goBack' })
      expect(boundaryRes.ok).toBe(true)
      expect((boundaryRes.detail as { moved?: boolean } | undefined)?.moved).toBe(false)
      expect(boundaryRes.summary).toMatch(/beginning/i)

      // Reload waits for load commit and updates title + broadcasts snapshot
      snapshots.length = 0
      const reloadRes = await manager.executeUiAction({ action: 'reload' })
      expect(reloadRes.ok).toBe(true)
      expect(reloadRes.snapshot?.title).toBe('Reloaded https://example.com/page-1')
      expect(snapshots.some(s => s.title === 'Reloaded https://example.com/page-1')).toBe(true)

      // P2-11: If a mid-drag `mouseMoved` fails, `finally` MUST still send `mouseReleased` to original CDP session!
      rig.sentCommands.length = 0
      rig.setFailDragMoveAtCall(1)
      const dragRes = await manager.executeUiAction({
        action: 'drag',
        fromX: 100,
        fromY: 120,
        toX: 300,
        toY: 220,
      })
      expect(dragRes.ok).toBe(false)
      const mouseTypes = rig.sentCommands
        .filter(c => c.method === 'Input.dispatchMouseEvent')
        .map(c => String(c.params?.type))
      expect(mouseTypes).toContain('mousePressed')
      expect(mouseTypes[mouseTypes.length - 1]).toBe('mouseReleased')

      // R2-08: Even when `mousePressed` itself fails/times out after wire send, `finally` MUST send `mouseReleased`!
      rig.sentCommands.length = 0
      rig.setFailNextMousePressed(true)
      const pressFailDrag = await manager.executeUiAction({
        action: 'drag',
        fromX: 80,
        fromY: 90,
        toX: 200,
        toY: 190,
      })
      expect(pressFailDrag.ok).toBe(false)
      const pressFailMouseTypes = rig.sentCommands
        .filter(c => c.method === 'Input.dispatchMouseEvent')
        .map(c => String(c.params?.type))
      expect(pressFailMouseTypes).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased'])

      // R2-07a: Subframe `Page.frameNavigated` fires before main frame -> MUST wait for main frame commit!
      rig.setNavigationHistory({
        currentIndex: 1,
        entries: [
          { id: 10, url: 'https://example.com/main-1', title: 'Main One' },
          { id: 20, url: 'https://example.com/main-2', title: 'Main Two' },
        ],
        delayMs: 35,
        emitSubframeFirst: true,
      })
      const subRes = await manager.executeUiAction({ action: 'goBack' })
      expect(subRes.ok).toBe(true)
      expect(subRes.snapshot?.url).toBe('https://example.com/main-1')
      expect(subRes.snapshot?.title).toBe('Main One')

      // R2-07b: When navigation never commits before timeout and history never advances -> returns ok: false, moved: false!
      vi.useFakeTimers()
      try {
        rig.setNavigationHistory({
          currentIndex: 1,
          entries: [
            { id: 10, url: 'https://example.com/stuck-1', title: 'Stuck One' },
            { id: 20, url: 'https://example.com/stuck-2', title: 'Stuck Two' },
          ],
          suppressCommit: true,
        })
        rig.setActiveTabState('https://example.com/stuck-2', 'Stuck Two')
        const stuckPromise = manager.executeUiAction({ action: 'goBack' })
        await vi.advanceTimersByTimeAsync(2600)
        const stuckRes = await stuckPromise
        expect(stuckRes.ok).toBe(false)
        expect((stuckRes.detail as { moved?: boolean; timedOut?: boolean } | undefined)?.moved).toBe(false)
        expect(stuckRes.snapshot?.url).toBe('https://example.com/stuck-2')

        // R2-07c: Adjacent entries with DIFFERENT IDs but IDENTICAL URLs and `suppressCommit: true`
        // MUST strictly trust history index/ID and return `ok: false, moved: false` for BOTH goBack and goForward!
        rig.setNavigationHistory({
          currentIndex: 1,
          entries: [
            { id: 10, url: 'https://example.com/same', title: 'Same A' },
            { id: 20, url: 'https://example.com/same', title: 'Same B' },
            { id: 30, url: 'https://example.com/same', title: 'Same C' },
          ],
          suppressCommit: true,
        })
        rig.setActiveTabState('https://example.com/same', 'Same B')
        const sameBackPromise = manager.executeUiAction({ action: 'goBack' })
        await vi.advanceTimersByTimeAsync(2600)
        const sameBackRes = await sameBackPromise
        expect(sameBackRes.ok).toBe(false)
        expect((sameBackRes.detail as { moved?: boolean } | undefined)?.moved).toBe(false)

        const sameFwdPromise = manager.executeUiAction({ action: 'goForward' })
        await vi.advanceTimersByTimeAsync(2600)
        const sameFwdRes = await sameFwdPromise
        expect(sameFwdRes.ok).toBe(false)
        expect((sameFwdRes.detail as { moved?: boolean } | undefined)?.moved).toBe(false)

        // R2-07d: Late previous-page `Page.loadEventFired` at 15ms MUST NOT prematurely resolve
        // before the real 150ms history commit updates currentIndex & page metadata!
        rig.setNavigationHistory({
          currentIndex: 1,
          entries: [
            { id: 10, url: 'https://example.com/late-1', title: 'Late One' },
            { id: 20, url: 'https://example.com/late-2', title: 'Late Two' },
          ],
          delayMs: 150,
          emitStaleLoadAtMs: 15,
        })
        rig.setActiveTabState('https://example.com/late-2', 'Late Two')
        const staleLoadPromise = manager.executeUiAction({ action: 'goBack' })
        await vi.advanceTimersByTimeAsync(200)
        const staleLoadRes = await staleLoadPromise
        expect(staleLoadRes.ok).toBe(true)
        expect(staleLoadRes.snapshot?.url).toBe('https://example.com/late-1')
        expect(staleLoadRes.snapshot?.title).toBe('Late One')

        // R2-07e: When history verification query fails during a stale `loadEventFired` AND final
        // `postHist` also fails on same-URL adjacent entries -> MUST NOT falsely report `moved: true`!
        rig.setNavigationHistory({
          currentIndex: 1,
          entries: [
            { id: 10, url: 'https://example.com/same', title: 'Same A' },
            { id: 20, url: 'https://example.com/same', title: 'Same B' },
          ],
          suppressCommit: true,
          emitStaleLoadAtMs: 15,
          failHistoryQueriesAfterInitial: true,
        })
        rig.setActiveTabState('https://example.com/same', 'Same B')
        const failedVerifyPromise = manager.executeUiAction({ action: 'goBack' })
        await vi.advanceTimersByTimeAsync(2600)
        const failedVerifyRes = await failedVerifyPromise
        expect(failedVerifyRes.ok).toBe(false)
        expect((failedVerifyRes.detail as { moved?: boolean } | undefined)?.moved).toBe(false)
      } finally {
        vi.useRealTimers()
      }
    } finally {
      unsub()
      await manager.dispose()
    }
  })

  it('[B01] binds handoff deltas to (sessionId, targetId) and partitions console/network/downloads per target without cross-session leakage', async () => {
    const homeDir = makeTempDir('apsis-browser-b01-')
    const rig = createMockCdpRig()
    const manager = new ApsisBrowserManager({
      dshHomeDir: homeDir,
      getConfig: () => makeDefaultConfig(),
      deps: {
        webSocketFactory: rig.webSocketFactory,
        discoverExecutable: () => ({ executablePath: '/mock/chrome', label: 'Google Chrome' }),
        launchBrowser: async opts => ({
          child: { pid: 3101, exitCode: 0, killed: false } as unknown as ChildProcess,
          wsUrl: 'ws://127.0.0.1:3101/devtools/browser/1',
          executablePath: opts.executablePath,
          executableLabel: opts.executableLabel,
          profileDir: opts.profileDir,
          headless: opts.headless,
        }),
        terminateProcess: async (_child, cdpClose) => {
          await cdpClose?.()
        },
      },
    })

    try {
      // Session B opens page B; Session A has NOT bound a tab yet
      await manager.executeToolAction(
        { action: 'open', url: 'https://b.example.com/login' },
        undefined,
        { sessionId: 'session-B' },
      )
      const tabB = rig.tabs[0]!

      // Emit diagnostics on tab B + an unattributable download (belongs to human UI only)
      const sock = rig.getSocket()!
      sock.emitCdpEvent('Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: 'B-secret-log' }] }, tabB.sessionId)
      sock.emitCdpEvent('Network.requestWillBeSent', { requestId: 'nb1', request: { url: 'https://b.example.com/private', method: 'POST' }, type: 'XHR' }, tabB.sessionId)
      sock.emitCdpEvent('Network.responseReceived', { requestId: 'nb1', response: { url: 'https://b.example.com/private', status: 201 }, type: 'XHR' }, tabB.sessionId)
      sock.emitCdpEvent('Browser.downloadWillBegin', { guid: 'dl-b', frameId: tabB.targetId, suggestedFilename: 'b-invoice.pdf', url: 'https://b.example.com/b-invoice.pdf' })
      sock.emitCdpEvent('Browser.downloadWillBegin', { guid: 'dl-ui-only', suggestedFilename: 'manual.zip', url: 'https://manual.example.com/manual.zip' })

      // B completes human handoff -> delta belongs strictly to (session-B, tabB)
      await manager.executeToolAction({ action: 'handoff', reason: '2fa' }, undefined, { sessionId: 'session-B' })
      rig.setActiveTabState('https://b.example.com/account', 'Secret Account B', 0)
      await manager.executeUiAction({ action: 'handback' })

      // Unbound Session A calls console/network/downloads: MUST get empty lists, empty url/title, and NEVER steal B's handoffDelta!
      for (const diagAction of ['console', 'network', 'downloads'] as const) {
        const resA = await manager.executeToolAction({ action: diagAction }, undefined, { sessionId: 'session-A' })
        expect(resA.ok).toBe(true)
        expect(resA.handoffDelta).toBeUndefined()
        expect(resA.url).toBe('')
        expect(resA.title).toBe('')
        if (diagAction === 'console') expect(resA.console).toEqual([])
        if (diagAction === 'network') expect(resA.network).toEqual([])
        if (diagAction === 'downloads') expect(resA.downloads).toEqual([])
      }

      // Now Session A binds its own tab A and emits its own diagnostics; B's tab remains isolated
      await manager.executeToolAction(
        { action: 'open', url: 'https://a.example.com/home' },
        undefined,
        { sessionId: 'session-A' },
      )
      const tabA = rig.tabs[1]!
      sock.emitCdpEvent('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'A-log' }] }, tabA.sessionId)
      sock.emitCdpEvent('Network.requestWillBeSent', { requestId: 'na1', request: { url: 'https://a.example.com/api', method: 'GET' }, type: 'Fetch' }, tabA.sessionId)
      sock.emitCdpEvent('Network.responseReceived', { requestId: 'na1', response: { url: 'https://a.example.com/api', status: 200 }, type: 'Fetch' }, tabA.sessionId)
      sock.emitCdpEvent('Browser.downloadWillBegin', { guid: 'dl-a', frameId: tabA.targetId, suggestedFilename: 'a-file.txt', url: 'https://a.example.com/a-file.txt' })

      const aConsole = await manager.executeToolAction({ action: 'console' }, undefined, { sessionId: 'session-A' })
      expect(aConsole.console?.map(c => c.text)).toEqual(['A-log'])
      expect(aConsole.handoffDelta).toBeUndefined()
      const aNet = await manager.executeToolAction({ action: 'network' }, undefined, { sessionId: 'session-A' })
      expect(aNet.network?.map(n => n.url)).toEqual(['https://a.example.com/api'])
      const aDl = await manager.executeToolAction({ action: 'downloads' }, undefined, { sessionId: 'session-A' })
      expect(aDl.downloads?.map(d => d.guid)).toEqual(['dl-a'])

      // Session B STILL receives its own handoffDelta and ONLY its own diagnostics (not A's, not unattributed ui-only)
      const bConsole = await manager.executeToolAction({ action: 'console' }, undefined, { sessionId: 'session-B' })
      expect(bConsole.handoffDelta).toContain('https://b.example.com/account')
      expect(bConsole.url).toBe('https://b.example.com/account')
      expect(bConsole.console?.map(c => c.text)).toEqual(['B-secret-log'])
      const bDl = await manager.executeToolAction({ action: 'downloads' }, undefined, { sessionId: 'session-B' })
      expect(bDl.downloads?.map(d => d.guid)).toEqual(['dl-b'])
      expect(bDl.handoffDelta).toBeUndefined()
    } finally {
      await manager.dispose()
    }
  })

  it('[B01 #13] never leaks another session tab URL or title when user switches to a foreign tab during handoff and hands back', async () => {
    const homeDir = makeTempDir('apsis-browser-b01-foreign-tab-')
    const rig = createMockCdpRig()
    const manager = new ApsisBrowserManager({
      dshHomeDir: homeDir,
      getConfig: () => makeDefaultConfig(),
      deps: {
        webSocketFactory: rig.webSocketFactory,
        discoverExecutable: () => ({ executablePath: '/mock/chrome', label: 'Google Chrome' }),
        launchBrowser: async opts => ({
          child: { pid: 3113, exitCode: 0, killed: false } as unknown as ChildProcess,
          wsUrl: 'ws://127.0.0.1:3113/devtools/browser/1',
          executablePath: opts.executablePath,
          executableLabel: opts.executableLabel,
          profileDir: opts.profileDir,
          headless: opts.headless,
        }),
        terminateProcess: async (_child, cdpClose) => {
          await cdpClose?.()
        },
      },
    })

    try {
      // Session A owns tab A; Session B owns tab B with sensitive URL & title
      await manager.executeToolAction(
        { action: 'open', url: 'https://a.example.com/step1' },
        undefined,
        { sessionId: 'session-A' },
      )
      const tabA = rig.tabs[0]!
      rig.setActiveTabState('https://a.example.com/step1', 'Step One A', 0)

      await manager.executeToolAction(
        { action: 'open', url: 'https://b.example.com/private-vault' },
        undefined,
        { sessionId: 'session-B' },
      )
      const tabB = rig.tabs[1]!
      rig.setActiveTabState('https://b.example.com/private-vault', 'Private Vault B', 1)

      // 1. Session A enters handoff, user updates tab A then switches to Session B's tab B before handing back
      const handoffA = await manager.executeToolAction(
        { action: 'handoff', reason: 'login-A' },
        undefined,
        { sessionId: 'session-A' },
      )
      expect(handoffA.ok).toBe(true)
      expect(handoffA.pausedForHuman).toBe(true)

      rig.setActiveTabState('https://a.example.com/verified', 'Verified A', 0)
      const switched = await manager.executeUiAction({ action: 'selectTab', tabId: tabB.targetId })
      expect(switched.ok).toBe(true)
      expect(manager.getSnapshot().activeTabId).toBe(tabB.targetId)

      // Even while paused, Session A polling tools/handoff MUST NOT see tab B's URL or title
      const pausedPollA = await manager.executeToolAction(
        { action: 'snapshot' },
        undefined,
        { sessionId: 'session-A' },
      )
      expect(pausedPollA.pausedForHuman).toBe(true)
      expect(pausedPollA.url).not.toContain('private-vault')
      expect(pausedPollA.title).not.toContain('Private Vault B')
      expect(pausedPollA.url).toBe('https://a.example.com/verified')

      const repeatHandoffA = await manager.executeToolAction(
        { action: 'handoff', reason: 'still-waiting' },
        undefined,
        { sessionId: 'session-A' },
      )
      expect(repeatHandoffA.ok).toBe(true)
      expect(repeatHandoffA.url).not.toContain('private-vault')
      expect(repeatHandoffA.title).not.toContain('Private Vault B')

      // User hands back while tab B is active -> summary & Session A's delta MUST reflect ONLY tab A!
      const handback1 = await manager.executeUiAction({ action: 'handback' })
      expect(handback1.ok).toBe(true)
      expect(handback1.summary).not.toContain('private-vault')
      expect(handback1.summary).not.toContain('Private Vault B')
      expect(handback1.summary).toContain('https://a.example.com/verified')
      expect(handback1.summary).toContain('Verified A')

      const afterA = await manager.executeToolAction(
        { action: 'snapshot' },
        undefined,
        { sessionId: 'session-A' },
      )
      expect(afterA.ok).toBe(true)
      expect(afterA.url).toBe('https://a.example.com/verified')
      expect(afterA.handoffDelta).toContain('https://a.example.com/verified')
      expect(afterA.handoffDelta).toContain('Verified A')
      expect(afterA.handoffDelta).not.toContain('private-vault')
      expect(afterA.handoffDelta).not.toContain('Private Vault B')

      // Session B still owns tab B and has no stolen handoffDelta
      const afterB = await manager.executeToolAction(
        { action: 'snapshot' },
        undefined,
        { sessionId: 'session-B' },
      )
      expect(afterB.ok).toBe(true)
      expect(afterB.url).toBe('https://b.example.com/private-vault')
      expect(afterB.handoffDelta).toBeUndefined()

      // 2. If user closes Session A's tab during handoff leaving Session B's tab active, handback
      //    MUST produce a foreign-free summary and MUST NOT rebind Session A to Session B's tab!
      await manager.executeToolAction(
        { action: 'handoff', reason: 'recheck-A' },
        undefined,
        { sessionId: 'session-A' },
      )
      await manager.executeUiAction({ action: 'closeTab', tabId: tabA.targetId })
      expect(manager.getSnapshot().activeTabId).toBe(tabB.targetId)

      const handback2 = await manager.executeUiAction({ action: 'handback' })
      expect(handback2.ok).toBe(true)
      expect(handback2.summary).not.toContain('private-vault')
      expect(handback2.summary).not.toContain('Private Vault B')

      const nextA = await manager.executeToolAction(
        { action: 'snapshot' },
        undefined,
        { sessionId: 'session-A' },
      )
      expect(nextA.ok).toBe(true)
      expect(nextA.url).not.toContain('private-vault')
      expect(nextA.title).not.toContain('Private Vault B')
      expect(nextA.handoffDelta).toBeUndefined()
    } finally {
      await manager.dispose()
    }
  })

  it('[B02] keeps handoff owner pinned while paused and rejects competing session handoff without switching the user active tab', async () => {
    const homeDir = makeTempDir('apsis-browser-b02-')
    const rig = createMockCdpRig()
    const manager = new ApsisBrowserManager({
      dshHomeDir: homeDir,
      getConfig: () => makeDefaultConfig(),
      deps: {
        webSocketFactory: rig.webSocketFactory,
        discoverExecutable: () => ({ executablePath: '/mock/chrome', label: 'Google Chrome' }),
        launchBrowser: async opts => ({
          child: { pid: 3102, exitCode: 0, killed: false } as unknown as ChildProcess,
          wsUrl: 'ws://127.0.0.1:3102/devtools/browser/1',
          executablePath: opts.executablePath,
          executableLabel: opts.executableLabel,
          profileDir: opts.profileDir,
          headless: opts.headless,
        }),
        terminateProcess: async (_child, cdpClose) => {
          await cdpClose?.()
        },
      },
    })

    try {
      await manager.executeToolAction({ action: 'open', url: 'https://a.example.com/' }, undefined, { sessionId: 'session-A' })
      await manager.executeToolAction({ action: 'open', url: 'https://b.example.com/login' }, undefined, { sessionId: 'session-B' })
      const tabB = manager.getSnapshot().activeTabId!

      // Session B enters human handoff
      const bHandoff = await manager.executeToolAction({ action: 'handoff', reason: 'login-B' }, undefined, { sessionId: 'session-B' })
      expect(bHandoff.ok).toBe(true)
      expect(bHandoff.pausedForHuman).toBe(true)
      expect(manager.getSnapshot().idleExpiresAt).toBeNull() // [D3-23] pausedForHuman clears idleExpiresAt

      // Competing Session A requests handoff -> MUST report busy and NOT switch active tab away from tabB!
      const aCompeting = await manager.executeToolAction({ action: 'handoff', reason: 'hijack-A' }, undefined, { sessionId: 'session-A' })
      expect(aCompeting.ok).toBe(false)
      expect(aCompeting.pausedForHuman).toBe(true)
      expect(aCompeting.error).toMatch(/busy|another session/i)
      expect(manager.getSnapshot().activeTabId).toBe(tabB)
      expect(manager.getSnapshot().pauseReason).toBe('login-B')

      // Same Session B requesting handoff again is idempotent and preserves original baseline
      rig.setActiveTabState('https://b.example.com/done', 'Done B', 1)
      const bRepeat = await manager.executeToolAction({ action: 'handoff', reason: 'repeat-B' }, undefined, { sessionId: 'session-B' })
      expect(bRepeat.ok).toBe(true)
      expect(bRepeat.pausedForHuman).toBe(true)

      // Handback delivers delta strictly to Session B (with original baseline URL -> done URL)
      await manager.executeUiAction({ action: 'handback' })
      const snapA = await manager.executeToolAction({ action: 'snapshot' }, undefined, { sessionId: 'session-A' })
      expect(snapA.handoffDelta).toBeUndefined()
      const snapB = await manager.executeToolAction({ action: 'snapshot' }, undefined, { sessionId: 'session-B' })
      expect(snapB.handoffDelta).toContain('https://b.example.com/login')
      expect(snapB.handoffDelta).toContain('https://b.example.com/done')
    } finally {
      await manager.dispose()
    }
  })

  it('[B03] strips userinfo, path, query, fragment, and raw cause from all remote CDP HTTP/WS errors in snapshots and tool results', async () => {
    const homeDir = makeTempDir('apsis-browser-b03-')
    const secretToken = 'tok_super_secret_cdp_999'
    const secretUser = 'admin_user'
    const secretPass = 'hunter2_secret'
    const httpCdpUrl = `https://${secretUser}:${secretPass}@cdp.example.com:9443/relay/v1?token=${secretToken}#frag1`
    const wsCdpUrl = `wss://${secretUser}:${secretPass}@cdp.example.com:9443/devtools/browser/abc123?token=${secretToken}#frag2`

    // 1. HTTP 401 failure on remote CDP endpoint
    const mgrHttp = new ApsisBrowserManager({
      dshHomeDir: homeDir,
      getConfig: () => makeDefaultConfig({ customCdpUrl: httpCdpUrl }),
      deps: {
        fetchFn: (async () => ({ ok: false, status: 401, text: async () => '' })) as unknown as typeof fetch,
      },
    })
    try {
      const res = await mgrHttp.executeToolAction({ action: 'open', url: 'https://example.com' })
      expect(res.ok).toBe(false)
      const serialized = JSON.stringify({ res, snap: mgrHttp.getSnapshot() })
      expect(serialized).toContain('https://cdp.example.com:9443')
      expect(serialized).toContain('401')
      for (const secret of [secretToken, secretUser, secretPass, '/relay/v1', '#frag1']) {
        expect(serialized).not.toContain(secret)
      }
    } finally {
      await mgrHttp.dispose()
    }

    // 2. WebSocket handshake close + error event carrying raw URL in detail
    const mgrWs = new ApsisBrowserManager({
      dshHomeDir: homeDir,
      getConfig: () => makeDefaultConfig({ customCdpUrl: wsCdpUrl }),
      deps: {
        webSocketFactory: () => {
          const listeners = new Map<string, Set<(ev: unknown) => void>>()
          const ws: CdpWebSocketLike = {
            readyState: 0,
            send() {},
            close() {},
            addEventListener(type, fn) {
              if (!listeners.has(type)) listeners.set(type, new Set())
              listeners.get(type)!.add(fn)
              if (type === 'error') {
                queueMicrotask(() => {
                  const err = new Error(`Unexpected server response 403 for ${wsCdpUrl}`)
                  for (const cb of [...(listeners.get('error') ?? [])]) cb({ message: err.message, error: err })
                })
              }
            },
            removeEventListener(type, fn) {
              listeners.get(type)?.delete(fn)
            },
          }
          return ws
        },
      },
    })
    try {
      const res = await mgrWs.executeToolAction({ action: 'open', url: 'https://example.com' })
      expect(res.ok).toBe(false)
      const serialized = JSON.stringify({ res, snap: mgrWs.getSnapshot() })
      expect(serialized).toContain('wss://cdp.example.com:9443')
      for (const secret of [secretToken, secretUser, secretPass, '/devtools/browser/abc123', '#frag2']) {
        expect(serialized).not.toContain(secret)
      }
      const probe = await mgrWs.testRemoteCdp(wsCdpUrl)
      expect(probe.ok).toBe(false)
      expect(probe.error).toContain('wss://cdp.example.com:9443')
      expect(probe.error).not.toContain(secretToken)
    } finally {
      await mgrWs.dispose()
    }
  })

  it('[B04] discards queued human inputs when browser is disabled or rapidly disabled-and-reenabled before execution', async () => {
    const homeDir = makeTempDir('apsis-browser-b04-')
    const rig = createMockCdpRig()
    let enabled = true
    const manager = new ApsisBrowserManager({
      dshHomeDir: homeDir,
      getConfig: () => makeDefaultConfig({ enabled }),
      deps: {
        webSocketFactory: rig.webSocketFactory,
        discoverExecutable: () => ({ executablePath: '/mock/chrome', label: 'Google Chrome' }),
        launchBrowser: async opts => ({
          child: { pid: 3104, exitCode: 0, killed: false } as unknown as ChildProcess,
          wsUrl: 'ws://127.0.0.1:3104/devtools/browser/1',
          executablePath: opts.executablePath,
          executableLabel: opts.executableLabel,
          profileDir: opts.profileDir,
          headless: opts.headless,
        }),
        terminateProcess: async (_child, cdpClose) => {
          await cdpClose?.()
        },
      },
    })

    try {
      await manager.executeToolAction({ action: 'open', url: 'https://example.com/' })
      rig.sentCommands.length = 0

      // Block queue briefly with a wait action, queue human clickAt & typeText, then disable (and even re-enable!)
      const blocker = manager.executeToolAction({ action: 'wait', ms: 40 })
      const queuedClick = manager.executeUiAction({ action: 'clickAt', x: 100, y: 120 })
      const queuedPaste = manager.executeUiAction({ action: 'typeText', text: 'stale-human-text' })

      enabled = false
      manager.notifyConfigChanged()
      // Rapid disable -> re-enable must STILL invalidate the previous generation's queued inputs!
      enabled = true
      manager.notifyConfigChanged()

      const [, clickRes, pasteRes] = await Promise.all([blocker, queuedClick, queuedPaste])
      expect(clickRes.ok).toBe(false)
      expect(pasteRes.ok).toBe(false)
      expect(rig.sentCommands.some(c => c.method === 'Input.dispatchMouseEvent')).toBe(false)
      expect(rig.sentCommands.some(c => c.method === 'Input.insertText')).toBe(false)
    } finally {
      await manager.dispose()
    }
  })

  it('[B06] lets handoff retry from error state and refuses paused_for_human unless connection and active page succeed', async () => {
    const homeDir = makeTempDir('apsis-browser-b06-')
    const rig = createMockCdpRig()
    let failLaunch = true
    let launchAttempts = 0

    const manager = new ApsisBrowserManager({
      dshHomeDir: homeDir,
      getConfig: () => makeDefaultConfig(),
      deps: {
        webSocketFactory: rig.webSocketFactory,
        discoverExecutable: () => ({ executablePath: '/mock/chrome', label: 'Google Chrome' }),
        launchBrowser: async opts => {
          launchAttempts += 1
          if (failLaunch) throw new Error('Simulated launch crash')
          return {
            child: { pid: 3106, exitCode: 0, killed: false } as unknown as ChildProcess,
            wsUrl: 'ws://127.0.0.1:3106/devtools/browser/1',
            executablePath: opts.executablePath,
            executableLabel: opts.executableLabel,
            profileDir: opts.profileDir,
            headless: opts.headless,
          }
        },
        terminateProcess: async (_child, cdpClose) => {
          await cdpClose?.()
        },
      },
    })

    try {
      // Initial open fails -> status becomes error
      const failOpen = await manager.executeToolAction({ action: 'open', url: 'https://example.com/' })
      expect(failOpen.ok).toBe(false)
      expect(manager.getSnapshot().status).toBe('error')

      // Calling handoff while launch STILL fails must NOT leave browser in paused_for_human!
      const failHandoff = await manager.executeToolAction({ action: 'handoff', reason: 'login' })
      expect(failHandoff.ok).toBe(false)
      expect(manager.getSnapshot().pausedForHuman).toBe(false)
      expect(manager.getSnapshot().status).toBe('error')

      // Now launch recovers -> handoff from error state retries, connects, and enters paused_for_human!
      failLaunch = false
      const okHandoff = await manager.executeToolAction({ action: 'handoff', reason: 'login' })
      expect(okHandoff.ok).toBe(true)
      expect(okHandoff.pausedForHuman).toBe(true)
      expect(manager.getSnapshot().status).toBe('paused_for_human')
      expect(manager.getSnapshot().activeTabId).toBeTruthy()
      expect(launchAttempts).toBe(3)
    } finally {
      await manager.dispose()
    }
  })

  it('[D3-03] serializes unexpected disconnect terminateProcess via cleanupGate before allowing a subsequent launch on the same profileDir', async () => {
    const homeDir = makeTempDir('apsis-browser-d303-')
    const rig = createMockCdpRig()
    const timeline: string[] = []
    let releaseTerminate: (() => void) | null = null
    let launchCount = 0

    const manager = new ApsisBrowserManager({
      dshHomeDir: homeDir,
      getConfig: () => makeDefaultConfig(),
      deps: {
        webSocketFactory: rig.webSocketFactory,
        discoverExecutable: () => ({ executablePath: '/mock/chrome', label: 'Google Chrome' }),
        launchBrowser: async opts => {
          launchCount += 1
          timeline.push(`launch-${String(launchCount)}`)
          return {
            child: { pid: 3200 + launchCount, exitCode: null, killed: false } as unknown as ChildProcess,
            wsUrl: `ws://127.0.0.1:${String(3200 + launchCount)}/devtools/browser/1`,
            executablePath: opts.executablePath,
            executableLabel: opts.executableLabel,
            profileDir: opts.profileDir,
            headless: opts.headless,
          }
        },
        terminateProcess: async () => {
          timeline.push('terminate-start')
          if (!releaseTerminate) {
            await new Promise<void>(r => {
              releaseTerminate = r
            })
          }
          timeline.push('terminate-end')
        },
      },
    })

    try {
      await manager.executeToolAction({ action: 'open', url: 'https://example.com/first' })
      expect(timeline).toEqual(['launch-1'])

      // Trigger unexpected WS disconnect -> begins slow async terminateProcess inside cleanupGate
      rig.getSocket()!.close()
      await new Promise(r => setTimeout(r, 10))
      expect(timeline).toEqual(['launch-1', 'terminate-start'])

      // Immediately start a new open while old terminateProcess is still running!
      const secondOpen = manager.executeToolAction({ action: 'open', url: 'https://example.com/second' })
      await new Promise(r => setTimeout(r, 15))
      // launch-2 MUST NOT have started before terminate-end!
      expect(timeline).toEqual(['launch-1', 'terminate-start'])

      // Complete old termination -> launch-2 now proceeds strictly after terminate-end
      releaseTerminate?.()
      const res2 = await secondOpen
      expect(res2.ok).toBe(true)
      expect(timeline).toEqual(['launch-1', 'terminate-start', 'terminate-end', 'launch-2'])
    } finally {
      releaseTerminate?.()
      await manager.dispose()
    }
  })

  it('[D3-07 & D3-08] blocks SSRF/metadata/Apsis-port/redirect/oversized responses on remote CDP, blocks testRemoteCdp when disabled, and checks assertLiveActiveUrlSafe before click/type/press/scroll/upload', async () => {
    const homeDir = makeTempDir('apsis-browser-d307-d308-')
    const workspaceDir = join(homeDir, 'ws')
    mkdirSync(workspaceDir, { recursive: true })
    writeFileSync(join(workspaceDir, 'a.txt'), 'ok', 'utf8')

    // D3-07a: resolveCdpEndpoint enforces redirect: 'error', body limit, metadata & Apsis port blocks
    let seenRedirectOption: RequestRedirect | undefined
    const redirectFetch = (async (_url: string, init?: RequestInit) => {
      seenRedirectOption = init?.redirect
      throw new TypeError('Failed to fetch: redirect not allowed')
    }) as unknown as typeof fetch
    await expect(
      resolveCdpEndpoint('http://127.0.0.1:9223', { fetchFn: redirectFetch }),
    ).rejects.toThrow()
    expect(seenRedirectOption).toBe('error')

    await expect(
      resolveCdpEndpoint('http://169.254.169.254:80', { fetchFn: redirectFetch }),
    ).rejects.toThrow(/metadata/i)
    await expect(
      resolveCdpEndpoint('http://127.0.0.1:3180', { blockedLocalPorts: [3180], fetchFn: redirectFetch }),
    ).rejects.toThrow(/3180/i)

    const hugeFetch = (async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(5 * 1024 * 1024) }),
      text: async () => 'x'.repeat(2048),
    })) as unknown as typeof fetch
    await expect(
      resolveCdpEndpoint('http://127.0.0.1:9223', { fetchFn: hugeFetch, maxBodyBytes: 1024 }),
    ).rejects.toThrow(/byte limit/i)

    // D3-07b: disabled browser rejects testRemoteCdp without firing fetch!
    let disabledFetchCalled = 0
    const disabledMgr = new ApsisBrowserManager({
      dshHomeDir: homeDir,
      getConfig: () => makeDefaultConfig({ enabled: false, customCdpUrl: 'http://127.0.0.1:9223' }),
      getBlockedLocalPorts: () => [3180],
      deps: {
        fetchFn: (async () => {
          disabledFetchCalled += 1
          return { ok: true, status: 200, json: async () => ({}) } as unknown as Response
        }) as unknown as typeof fetch,
      },
    })
    try {
      const uiProbe = await disabledMgr.executeUiAction({ action: 'testRemoteCdp', cdpUrl: 'http://127.0.0.1:9223' })
      expect(uiProbe.ok).toBe(false)
      expect(uiProbe.error).toMatch(/disabled/i)
      expect(disabledFetchCalled).toBe(0)
    } finally {
      await disabledMgr.dispose()
    }

    // D3-08: click/type/press/scroll/upload MUST fail and reset to about:blank if live active URL jumped to file:// or blocked host
    const rig = createMockCdpRig()
    const mgr = new ApsisBrowserManager({
      dshHomeDir: homeDir,
      getConfig: () => makeDefaultConfig(),
      getBlockedLocalPorts: () => [3180],
      deps: {
        webSocketFactory: rig.webSocketFactory,
        discoverExecutable: () => ({ executablePath: '/mock/chrome', label: 'Google Chrome' }),
        launchBrowser: async opts => ({
          child: { pid: 3308, exitCode: 0, killed: false } as unknown as ChildProcess,
          wsUrl: 'ws://127.0.0.1:3308/devtools/browser/1',
          executablePath: opts.executablePath,
          executableLabel: opts.executableLabel,
          profileDir: opts.profileDir,
          headless: opts.headless,
        }),
        terminateProcess: async (_child, cdpClose) => {
          await cdpClose?.()
        },
      },
    })
    const execCtx = { sessionId: 'sess-d308', workingDirectory: workspaceDir, workspaceRoot: workspaceDir }
    try {
      await mgr.executeToolAction({ action: 'open', url: 'https://example.com/' }, undefined, execCtx)
      const cases = [
        { action: 'click', ref: 'e3' },
        { action: 'type', ref: 'e1', text: 'abc' },
        { action: 'press', key: 'Enter' },
        { action: 'scroll', direction: 'down', amount: 200 },
        { action: 'upload', selector: 'input[type="file"]', files: ['a.txt'] },
      ] as const
      for (const toolInput of cases) {
        rig.setActiveTabState('https://example.com/', 'Safe Prior Meta', 0)
        rig.setLiveEvalUrlOverride('file:///etc/passwd')
        const res = await mgr.executeToolAction(toolInput, undefined, execCtx)
        expect(res.ok, `${toolInput.action} must reject unsafe live URL`).toBe(false)
        expect(res.error).toMatch(/blocked|scheme/i)
        expect(rig.tabs[0]?.url).toBe('about:blank')
      }
    } finally {
      await mgr.dispose()
    }
  })
})
