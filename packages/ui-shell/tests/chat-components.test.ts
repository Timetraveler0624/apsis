import { readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { act, createElement, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error ESM script helper without .d.ts
import { buildClientBundle, PLATFORM_MODULES } from '../../../scripts/normalize-client-banner.mjs'

const { mockMountApsisStyles } = vi.hoisted(() => ({
  mockMountApsisStyles: vi.fn(() => () => {}),
}))

vi.mock('virtual:apsis-styles', () => ({
  mountApsisStyles: mockMountApsisStyles,
}))
vi.mock('../src/styles/tokens.css?prepend', () => ({}))
vi.mock('../lib/fonts/fonts.css', () => ({}))
vi.mock('../src/client/theme/host-overrides.css?tail', () => ({}))

import { APSIS_SHELL_LOCALE_NS, createShellTranslator } from '../src/client/i18n.js'
import {
  ApsisBorderBeam,
  ApsisMetalSend,
  METAL_FX_STYLE_ELEMENT_ID,
} from '../src/client/fx/index.js'
import { apply as applyUiShellClient } from '../src/client/index.js'
import {
  ApsisContextFallbackRow,
  ApsisHeaderAgentPill,
  ApsisHeaderMemoryControl,
  ApsisHeaderStatusUtilities,
  ApsisHeroBrandMark,
  ApsisHeroMemoryQuickRow,
  ApsisMemoryRecallCard,
  ApsisSidebarBrandMark,
  ApsisSidebarBrandName,
  ApsisTurnProcessView,
  BATCH1_CHAT_SLOT_NAMES,
  beginSessionMemorySwitch,
  clearForgottenRecallUiCacheForTest,
  createApsisComposerFxBridge,
  createApsisContextNodeSlot,
  createApsisHeaderAgentSlot,
  createApsisHeaderMemorySlot,
  createApsisHeaderUtilitiesSlot,
  createApsisInputAttachSlot,
  useSessionMemoryController,
  createApsisSidebarBrandMarkSlot,
  createApsisSidebarBrandNameSlot,
  createApsisStoreHooks,
  createApsisTurnProcessSlot,
  deriveLiveTurnPhase,
  DSH_CONTENT_WIDTH_STORAGE_KEY,
  extractRecallPreviewsFromContent,
  findTrailingSendButton,
  getSessionMemoryError,
  installWidthHandleSeedBridge,
  parseMemoryRecallSource,
  registerBatch1ChatSlots,
  resetSessionMemorySyncForTest,
  resolveBackgroundActivityView,
  resolveMemoryLockMessage,
  resolveSessionAgentView,
  resolveSessionMemoryView,
  resolveWebStatusView,
  setSessionMemoryError,
  type ApsisMemoryClientLike,
  type Batch1SlotRegisterOptions,
  type HostObservable,
} from '../src/client/chat/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(__dirname, '..')

const tZh = createShellTranslator('zh')
const tEn = createShellTranslator('en')

function createStaticStore<T>(value: T): HostObservable<T> {
  return {
    getSnapshot: () => value,
    subscribe: () => () => {},
  }
}

describe('ApsisBorderBeam overlayOnly & ApsisMetalSend Batch 1 enhancements', () => {
  it('renders ApsisBorderBeam in overlayOnly mode without .content while preserving wrapper mode', () => {
    const overlayHtml = renderToStaticMarkup(
      createElement(ApsisBorderBeam, {
        active: true,
        overlayOnly: true,
        reducedMotion: false,
      }),
    )
    expect(overlayHtml).toContain('data-apsis-beam="true"')
    expect(overlayHtml).toContain('data-apsis-beam-active="true"')
    expect(overlayHtml).toContain('data-apsis-beam-overlay="true"')
    expect(overlayHtml).toContain('aria-hidden="true"')
    expect(overlayHtml).not.toContain('class="content')

    const wrapperHtml = renderToStaticMarkup(
      createElement(
        ApsisBorderBeam,
        { active: false, reducedMotion: true },
        createElement('span', { 'data-inner-child': 'yes' }, 'composer'),
      ),
    )
    expect(wrapperHtml).toContain('data-apsis-beam="true"')
    expect(wrapperHtml).toContain('data-apsis-beam-active="false"')
    expect(wrapperHtml).not.toContain('data-apsis-beam-overlay')
    expect(wrapperHtml).toContain('data-inner-child="yes"')
    expect(wrapperHtml).toContain('composer')
  })

  it('supports send / stop / retry modes, ariaBusy, title, and §5 busy-send mutex on ApsisMetalSend', () => {
    const sendHtml = renderToStaticMarkup(
      createElement(ApsisMetalSend, {
        canSend: true,
        running: false,
        sendLabel: tZh('chat.composer.send'),
      }),
    )
    expect(sendHtml).toContain('data-apsis-metal-mode="send"')
    expect(sendHtml).toContain('aria-label="发送消息"')
    expect(sendHtml).toContain('data-apsis-metal-can-send="true"')

    const stopHtml = renderToStaticMarkup(
      createElement(ApsisMetalSend, {
        canSend: false,
        running: true,
        stopLabel: tZh('chat.composer.stop'),
      }),
    )
    expect(stopHtml).toContain('data-apsis-metal-mode="stop"')
    expect(stopHtml).toContain('data-apsis-metal-running="true"')
    expect(stopHtml).toContain('aria-label="停止生成"')
    expect(stopHtml).toContain('data-apsis-metal-paused="true"')
    expect(stopHtml).toContain('data-apsis-metal-glow="false"')
    expect(stopHtml).not.toContain('stopBtn')

    const retryHtml = renderToStaticMarkup(
      createElement(ApsisMetalSend, {
        canSend: true,
        running: false,
        mode: 'retry',
        retryLabel: tZh('chat.composer.retryFailed'),
        title: tEn('chat.composer.retryFailed'),
      }),
    )
    expect(retryHtml).toContain('data-apsis-metal-mode="retry"')
    expect(retryHtml).toContain('aria-label="重试失败轮次"')
    expect(retryHtml).toContain('title="Retry failed turn"')

    // Busy-send during running: clickable send button, but metal animation & glow stay parked (§5 mutex)
    const busySendHtml = renderToStaticMarkup(
      createElement(ApsisMetalSend, {
        canSend: true,
        running: true,
        mode: 'send',
        ariaBusy: true,
        sendLabel: tZh('chat.composer.send'),
      }),
    )
    expect(busySendHtml).toContain('data-apsis-metal-mode="send"')
    expect(busySendHtml).toContain('data-apsis-metal-paused="true"')
    expect(busySendHtml).toContain('data-apsis-metal-glow="false"')
    expect(busySendHtml).toContain('aria-busy="true"')
  })
})

describe('HeaderWidgets: ApsisHeaderAgentPill, ApsisHeaderMemoryControl & ApsisHeaderStatusUtilities', () => {
  it('renders unlocked and locked ApsisHeaderAgentPill and degrades cleanly without agentProfile client', () => {
    const unlockedAgent = resolveSessionAgentView({
      sessionId: 's_1',
      sessionBlank: true,
      agentsSnapshot: {
        activeAgentId: 'alpha',
        profiles: [
          {
            agentId: 'alpha',
            displayName: 'Alpha',
            accentColor: 'var(--apsis-warm)',
            defaultMode: 'chat',
          },
        ],
      },
    })

    const unlockedHtml = renderToStaticMarkup(
      createElement(ApsisHeaderAgentPill, {
        agent: unlockedAgent,
        canSwitch: true,
        onSelectMode: () => {},
        t: tZh,
      }),
    )
    expect(unlockedHtml).toContain('data-apsis-header-agent="true"')
    expect(unlockedHtml).toContain('data-agent-mode="chat"')
    expect(unlockedHtml).toContain('data-locked="false"')
    expect(unlockedHtml).toContain('Alpha')
    expect(unlockedHtml).toContain('对话')
    expect(unlockedHtml).toContain('aria-haspopup="menu"')

    const lockedAgent = resolveSessionAgentView({
      sessionId: 's_2',
      sessionBlank: false,
      presetProjection: 'apsis-task',
      agentsSnapshot: {
        activeAgentId: 'alpha',
        profiles: [{ agentId: 'alpha', displayName: 'Alpha', defaultMode: 'task' }],
      },
    })
    const lockedHtml = renderToStaticMarkup(
      createElement(ApsisHeaderAgentPill, {
        agent: lockedAgent,
        canSwitch: true,
        onSelectMode: () => {},
        t: tZh,
      }),
    )
    expect(lockedHtml).toContain('data-locked="true"')
    expect(lockedHtml).toContain('任务')
    expect(lockedHtml).toContain('title="伙伴与模式已在首轮后锁定"')
    expect(lockedHtml).toContain('aria-haspopup="dialog"')

    // Degradation when apsisAgentProfileClient is absent
    const hooks = createApsisStoreHooks({})
    const AgentSlot = createApsisHeaderAgentSlot({
      hooks,
      getClients: () => ({}),
      resolveT: () => tZh,
    })
    const degradedHtml = renderToStaticMarkup(
      createElement(AgentSlot, {
        sessionId: 's_degraded',
        useSession: selector => selector({ blank: true }),
      }),
    )
    expect(degradedHtml).toContain('默认助手')
    expect(degradedHtml).toContain('aria-haspopup="dialog"')
  })

  it('renders ApsisHeaderMemoryControl across ghost write, readonly pill, incognito pill, locked, fork_readonly & pending_delete', () => {
    // 1. Default unlocked write -> frameless ghost text using unified badge label (`记忆 · 开启` / `Memory · On`)
    const ghostWrite = resolveSessionMemoryView({
      sessionId: 's_ghost',
      sessionBlank: true,
      memorySnapshot: { sessionModes: { ghost: 'write' } },
    })
    const ghostHtml = renderToStaticMarkup(
      createElement(ApsisHeaderMemoryControl, {
        memory: ghostWrite,
        onSelectMode: () => {},
        t: tZh,
      }),
    )
    expect(ghostHtml).toContain('data-apsis-memory-control="true"')
    expect(ghostHtml).toContain('data-memory-mode="write"')
    expect(ghostHtml).toContain('data-memory-variant="ghost"')
    expect(ghostHtml).toContain('data-memory-locked="false"')
    expect(ghostHtml).toContain('>记忆 · 开启<')
    expect(ghostHtml).toContain('aria-haspopup="menu"')

    const ghostHtmlEn = renderToStaticMarkup(
      createElement(ApsisHeaderMemoryControl, {
        memory: ghostWrite,
        onSelectMode: () => {},
        t: tEn,
      }),
    )
    expect(ghostHtmlEn).toContain('data-memory-variant="ghost"')
    expect(ghostHtmlEn).toContain('>Memory · On<')

    // 2. Readonly -> restrained pill
    const readonlyMem = resolveSessionMemoryView({
      sessionId: 's_ro',
      sessionBlank: true,
      memorySnapshot: { sessionModes: { ro: 'readonly' } },
    })
    const readonlyHtml = renderToStaticMarkup(
      createElement(ApsisHeaderMemoryControl, {
        memory: readonlyMem,
        onSelectMode: () => {},
        t: tZh,
      }),
    )
    expect(readonlyHtml).toContain('data-memory-mode="readonly"')
    expect(readonlyHtml).toContain('data-memory-variant="pill"')
    expect(readonlyHtml).toContain('>记忆 · 只读<')

    // 3. Incognito locked after first turn -> locked pill (`记忆 · 关闭` / `Memory · Off`)
    const incognitoLocked = resolveSessionMemoryView({
      sessionId: 's_inc',
      sessionBlank: false,
      memorySnapshot: { sessionModes: { inc: 'incognito' } },
    })
    const incHtml = renderToStaticMarkup(
      createElement(ApsisHeaderMemoryControl, {
        memory: incognitoLocked,
        onSelectMode: () => {},
        t: tZh,
      }),
    )
    expect(incHtml).toContain('data-memory-mode="incognito"')
    expect(incHtml).toContain('data-memory-variant="pill"')
    expect(incHtml).toContain('data-memory-locked="true"')
    expect(incHtml).toContain('>记忆 · 关闭<')
    expect(incHtml).toContain('aria-haspopup="dialog"')
    expect(incHtml).toContain(tZh('chat.memory.lockedHint'))

    const incHtmlEn = renderToStaticMarkup(
      createElement(ApsisHeaderMemoryControl, {
        memory: incognitoLocked,
        onSelectMode: () => {},
        t: tEn,
      }),
    )
    expect(incHtmlEn).toContain('data-memory-variant="pill"')
    expect(incHtmlEn).toContain('>Memory · Off<')

    // 4. Fork readonly -> locked pill with fork explanation
    const forkReadonly = resolveSessionMemoryView({
      sessionId: 's_fork',
      sessionBlank: true,
      memorySnapshot: {
        sessionModes: { fork: 'readonly' },
        sessionModeReasons: { fork: 'fork_readonly' },
      },
    })
    const forkHtml = renderToStaticMarkup(
      createElement(ApsisHeaderMemoryControl, {
        memory: forkReadonly,
        t: tZh,
      }),
    )
    expect(forkHtml).toContain('data-memory-variant="pill"')
    expect(forkHtml).toContain('data-memory-locked="true"')
    expect(forkHtml).toContain('data-memory-reason="fork_readonly"')
    expect(forkHtml).toContain(tZh('chat.memory.reason.forkReadonly'))
    expect(resolveMemoryLockMessage(forkReadonly, tEn)).toBe(tEn('chat.memory.reason.forkReadonly'))

    // 5. Pending delete -> forced readonly locked pill
    const pendingDelete = resolveSessionMemoryView({
      sessionId: 's_del',
      sessionBlank: true,
      memorySnapshot: {
        sessionModes: { del: 'write' },
        pendingDeleteSessionIds: ['del'],
      },
    })
    expect(resolveMemoryLockMessage(pendingDelete, tZh)).toBe(
      tZh('chat.memory.reason.pendingDelete'),
    )
  })

  it('renders ApsisHeaderStatusUtilities quietly when ready and prominently when degraded or background active', () => {
    // Nothing mounted when both snapshots absent/idle
    const emptyHtml = renderToStaticMarkup(
      createElement(ApsisHeaderStatusUtilities, {
        web: resolveWebStatusView(null),
        background: resolveBackgroundActivityView(null, null),
        t: tZh,
      }),
    )
    expect(emptyHtml).toBe('')

    // Web ready -> quiet icon+dot (no verbose label text inside button)
    const readyWeb = resolveWebStatusView({
      enableWebSearch: true,
      fetchHealthy: true,
      currentRoute: { resolvedProviderId: 'tavily', kind: 'third-party', reason: 'ok' },
      providers: [{ id: 'tavily', enabled: true, configured: true, ready: true }],
    })
    const readyHtml = renderToStaticMarkup(
      createElement(ApsisHeaderStatusUtilities, {
        web: readyWeb,
        background: resolveBackgroundActivityView(null, null),
        t: tZh,
      }),
    )
    expect(readyHtml).toContain('data-apsis-web-status="ready"')
    expect(readyHtml).not.toContain('>联网就绪<')

    // Degraded web + dreaming background -> both visible with concise labels
    const degradedWeb = resolveWebStatusView({
      enableWebSearch: true,
      fetchHealthy: false,
      currentRoute: { resolvedProviderId: 'tavily', kind: 'third-party', reason: 'fetch fail' },
      providers: [{ id: 'tavily', enabled: true, configured: true, ready: true }],
    })
    const dreamingBg = resolveBackgroundActivityView(
      {
        scheduler: {
          foregroundBusy: false,
          yieldCooldownActive: false,
          runningTasks: [{ id: 't1', kind: 'dreaming', label: 'Consolidate' }],
          queuedTasks: [],
        },
      },
      {
        defaultAgentId: 'main',
        agents: { main: { dreaming: { state: 'running' } } },
      },
      'main',
    )
    const activeHtml = renderToStaticMarkup(
      createElement(ApsisHeaderStatusUtilities, {
        web: degradedWeb,
        background: dreamingBg,
        t: tZh,
      }),
    )
    expect(activeHtml).toContain('data-apsis-web-status="degraded"')
    expect(activeHtml).toContain('联网部分可用')
    expect(activeHtml).toContain('data-apsis-background-status="dreaming"')
    expect(activeHtml).toContain('记忆整理中')
  })

  it('renders ApsisHeroBrandMark, ApsisSidebarBrandMark/Name, and ApsisHeroMemoryQuickRow', () => {
    const brandHtml = renderToStaticMarkup(
      createElement(ApsisHeroBrandMark, {
        size: 34,
        accentColor: 'var(--apsis-warm)',
      }),
    )
    expect(brandHtml).toContain('data-apsis-hero-brand="true"')
    expect(brandHtml).toContain('--apsis-hero-mark-size:34px')
    expect(brandHtml).toContain('data-apsis-mark="orbital-a"')

    // Sidebar brand mark (24px orbital 'a' emblem, separate data attr so hero selectors never false-match)
    const SidebarMarkSlot = createApsisSidebarBrandMarkSlot()
    const sidebarMarkHtml = renderToStaticMarkup(createElement(SidebarMarkSlot, {}))
    expect(sidebarMarkHtml).toContain('data-apsis-sidebar-brand-mark="true"')
    expect(sidebarMarkHtml).not.toContain('data-apsis-hero-brand')
    expect(sidebarMarkHtml).toContain('--apsis-hero-mark-size:24px')
    expect(sidebarMarkHtml).toContain('data-apsis-mark="orbital-a"')

    const customSidebarMarkHtml = renderToStaticMarkup(
      createElement(ApsisSidebarBrandMark, { size: 28 }),
    )
    expect(customSidebarMarkHtml).toContain('--apsis-hero-mark-size:28px')

    // Sidebar brand wordmark (`apsis.`)
    const SidebarNameSlot = createApsisSidebarBrandNameSlot()
    const sidebarNameHtml = renderToStaticMarkup(createElement(SidebarNameSlot, {}))
    expect(sidebarNameHtml).toContain('data-apsis-sidebar-brand-name="true"')
    expect(sidebarNameHtml).toContain('apsis<span')
    expect(sidebarNameHtml).toContain('>.</span>')
    expect(renderToStaticMarkup(createElement(ApsisSidebarBrandName, {}))).toBe(sidebarNameHtml)

    const unlockedMem = resolveSessionMemoryView({
      sessionId: 's_hero',
      sessionBlank: true,
      memorySnapshot: { sessionModes: { hero: 'write' } },
    })
    const heroMemHtml = renderToStaticMarkup(
      createElement(ApsisHeroMemoryQuickRow, {
        memory: unlockedMem,
        onSelectMode: () => {},
        t: tZh,
      }),
    )
    expect(heroMemHtml).toContain('data-apsis-hero-memory="true"')
    expect(heroMemHtml).toContain('role="radiogroup"')
    expect(heroMemHtml).toContain('>开启<')
    expect(heroMemHtml).toContain('>只读<')
    expect(heroMemHtml).toContain('>关闭<')
    // Verify heroMemoryLabel (`记忆`) stays strictly outside the `role="radiogroup"` capsule
    const labelIdx = heroMemHtml.indexOf('>记忆<')
    const groupIdx = heroMemHtml.indexOf('role="radiogroup"')
    expect(labelIdx).toBeGreaterThan(-1)
    expect(groupIdx).toBeGreaterThan(labelIdx)

    const heroMemHtmlEn = renderToStaticMarkup(
      createElement(ApsisHeroMemoryQuickRow, {
        memory: unlockedMem,
        onSelectMode: () => {},
        t: tEn,
      }),
    )
    expect(heroMemHtmlEn).toContain('>On<')
    expect(heroMemHtmlEn).toContain('>Read-only<')
    expect(heroMemHtmlEn).toContain('>Off<')

    const normalLocked = resolveSessionMemoryView({
      sessionId: 's_hero',
      sessionBlank: false,
      memorySnapshot: { sessionModes: { hero: 'write' } },
    })
    expect(
      renderToStaticMarkup(createElement(ApsisHeroMemoryQuickRow, { memory: normalLocked, t: tZh })),
    ).toBe('')

    // Finding #3: availability === 'unavailable' renders null in both Header and Hero (never fake "开启")
    const unavailableMem = resolveSessionMemoryView({
      sessionId: 's_unavail',
      sessionBlank: true,
      hasMemoryClient: false,
      memorySnapshot: null,
    })
    expect(unavailableMem.availability).toBe('unavailable')
    expect(
      renderToStaticMarkup(
        createElement(ApsisHeaderMemoryControl, { memory: unavailableMem, t: tZh }),
      ),
    ).toBe('')
    expect(
      renderToStaticMarkup(
        createElement(ApsisHeroMemoryQuickRow, { memory: unavailableMem, t: tZh }),
      ),
    ).toBe('')

    // Finding #3: availability === 'loading' renders non-interactive loading cue, never "开启" or radiogroup
    const loadingMem = resolveSessionMemoryView({
      sessionId: 's_loading',
      sessionBlank: true,
      hasMemoryClient: true,
      memorySnapshot: null,
    })
    expect(loadingMem.availability).toBe('loading')
    const headerLoadingHtml = renderToStaticMarkup(
      createElement(ApsisHeaderMemoryControl, {
        memory: loadingMem,
        onSelectMode: () => {},
        t: tZh,
      }),
    )
    expect(headerLoadingHtml).toContain('data-memory-availability="loading"')
    expect(headerLoadingHtml).toContain('aria-busy="true"')
    expect(headerLoadingHtml).toContain('disabled=""')
    expect(headerLoadingHtml).toContain(tZh('chat.memory.loading'))
    expect(headerLoadingHtml).not.toContain('>记忆 · 开启<')
    expect(headerLoadingHtml).not.toContain('>开启<')

    const heroLoadingHtml = renderToStaticMarkup(
      createElement(ApsisHeroMemoryQuickRow, {
        memory: loadingMem,
        onSelectMode: () => {},
        t: tZh,
      }),
    )
    expect(heroLoadingHtml).toContain('data-memory-availability="loading"')
    expect(heroLoadingHtml).toContain('aria-busy="true"')
    expect(heroLoadingHtml).toContain(tZh('chat.memory.loading'))
    expect(heroLoadingHtml).not.toContain('role="radiogroup"')
    expect(heroLoadingHtml).not.toContain('>开启<')
  })
})

describe('TurnProcessNode: Option A linear orbit status, §5 prose streaming mutex & Stage 2 summary', () => {
  it('renders live linear orbital SVG + shimmering label with data-apsis-live-orb="true" while running before prose starts', () => {
    const html = renderToStaticMarkup(
      createElement(ApsisTurnProcessView, {
        status: 'running',
        isStreamingProse: false,
        orbState: 'searching',
        activeStepLabel: tZh('chat.process.step.search'),
        turn: 2,
        t: tZh,
      }),
    )
    expect(html).toContain('data-apsis-turn-process="live"')
    expect(html).toContain('data-apsis-live-orb="true"')
    expect(html).toContain('data-apsis-live-orbit="true"')
    expect(html).toContain('data-apsis-live-phase="searching"')
    expect(html).not.toContain('data-apsis-orb="true"')
    expect(html).toContain('<svg')
    expect(html).toContain('联网检索')
  })

  it('hides live orb completely the instant final prose starts streaming (§5 mutex)', () => {
    const html = renderToStaticMarkup(
      createElement(ApsisTurnProcessView, {
        status: 'running',
        isStreamingProse: true,
        orbState: 'solving',
        t: tZh,
      }),
    )
    expect(html).toBe('')
    expect(html).not.toContain('data-apsis-live-orb')
    expect(html).not.toContain('data-apsis-orb')
  })

  it('derives referentially stable §5 live phases from ChatSnapshot', () => {
    const idleA = deriveLiveTurnPhase(undefined, false)
    const idleB = deriveLiveTurnPhase({ legacy: { partial: null, runningCalls: [] } }, false)
    expect(idleA).toBe(idleB)
    expect(idleA.isStreamingProse).toBe(false)

    const thinking = deriveLiveTurnPhase(
      { legacy: { partial: { turn: 1, step: 1, blocks: [{ kind: 'reasoning', text: 'hmm' }] }, runningCalls: [] } },
      true,
      1,
    )
    expect(thinking.phase).toBe('thinking')
    expect(thinking.isStreamingProse).toBe(false)
    expect(thinking.orbState).toBe('solving')

    const searching = deriveLiveTurnPhase(
      { legacy: { partial: null, runningCalls: [{ phase: 'start', name: 'web_search', turn: 1 }] } },
      true,
      1,
    )
    expect(searching.phase).toBe('search')
    expect(searching.isStreamingProse).toBe(false)
    expect(searching.orbState).toBe('searching')

    // Active tool call prevents streaming-prose flag even if earlier text block exists
    const toolAlongsideText = deriveLiveTurnPhase(
      {
        legacy: {
          partial: { turn: 1, step: 1, blocks: [{ kind: 'text', text: 'Checking…' }] },
          runningCalls: [{ phase: 'preparing', name: 'read_file', turn: 1 }],
        },
      },
      true,
      1,
    )
    expect(toolAlongsideText.phase).toBe('tool')
    expect(toolAlongsideText.isStreamingProse).toBe(false)

    // Final prose streaming -> streaming mutex engaged, singleton reference stable
    const streamingA = deriveLiveTurnPhase(
      {
        legacy: {
          partial: {
            turn: 1,
            step: 2,
            blocks: [
              { kind: 'reasoning', text: 'done thinking' },
              { kind: 'text', text: 'Here is the answer' },
            ],
          },
          runningCalls: [],
        },
      },
      true,
      1,
    )
    const streamingB = deriveLiveTurnPhase(
      {
        legacy: {
          partial: { turn: 1, step: 2, blocks: [{ kind: 'text', text: 'More prose' }] },
          runningCalls: [],
        },
      },
      true,
      1,
    )
    expect(streamingA).toBe(streamingB)
    expect(streamingA.phase).toBe('streaming')
    expect(streamingA.isStreamingProse).toBe(true)
  })

  it('renders Stage 2 settled frameless single-line summary button and wires DSH turn-process slot', () => {
    const settledHtml = renderToStaticMarkup(
      createElement(ApsisTurnProcessView, {
        status: 'settled',
        turn: 3,
        toolCallCount: 2,
        inlineReasoning: true,
        durationMs: 12_000,
        open: false,
        canToggle: true,
        lang: 'zh',
        t: tZh,
      }),
    )
    expect(settledHtml).toContain('data-apsis-turn-process="settled"')
    expect(settledHtml).toContain('data-turn-process="3"')
    expect(settledHtml).toContain('data-turn-process-tool-calls="2"')
    expect(settledHtml).toContain('aria-expanded="false"')
    expect(settledHtml).toContain('已完成 3 步 · 用时 12 秒')
    expect(settledHtml).not.toContain('data-apsis-live-orb')

    const TurnProcessSlot = createApsisTurnProcessSlot(() => tZh)
    const slotClosedHtml = renderToStaticMarkup(
      createElement(TurnProcessSlot, {
        node: {
          kind: 'turn-process',
          location: {
            kind: 'turn',
            turn: {
              turn: 4,
              status: 'closed',
              start: { time: 1_000 },
              end: { time: 9_000, data: { reason: { kind: 'completed' } } },
            },
          },
          data: { turn: 4, messageCount: 0, toolCallCount: 1, subagentCount: 1, inlineReasoning: false },
        },
        turnProcess: { foldable: true, hasContent: true, open: true, setOpen: () => {} },
        useSession: sel => sel({ running: false }),
      }),
    )
    expect(slotClosedHtml).toContain('data-open=""')
    expect(slotClosedHtml).toContain('aria-expanded="true"')
    expect(slotClosedHtml).toContain('已完成 2 步 · 用时 8 秒')
  })
})

describe('MemoryRecallNode: apsis:memory-recall provenance & non-recall fallback', () => {
  it('renders apsis:memory-recall provenance card with source badges, categories, dates, previews & omission/truncation', () => {
    const source = {
      kind: 'apsis:memory-recall',
      form: 'recall',
      agentId: 'main',
      items: [
        {
          itemId: 'm_01',
          sinceDate: '2026-11-20',
          sourceKind: 'session',
          category: 'facts_and_prefs',
        },
        {
          itemId: 'm_02',
          sinceDate: '2026-11-25',
          sourceKind: 'manual',
          category: 'shared_facts',
        },
      ],
      references: [
        {
          label: 'Long-Term Memory',
          retainedMessages: 2,
          omittedMessages: 3,
          truncated: true,
        },
      ],
    }
    const content = [
      {
        type: 'text',
        text: '- [m_01 · since:2026-11-20] Prefers Nord palette\n- [m_02 · since:2026-11-25] Uses 2560x1440 monitor',
      },
    ]
    const recall = parseMemoryRecallSource(source)
    expect(recall).not.toBeNull()
    const previews = extractRecallPreviewsFromContent(content)

    const html = renderToStaticMarkup(
      createElement(ApsisMemoryRecallCard, {
        recall: recall!,
        previews,
        defaultOpen: true,
        t: tZh,
      }),
    )
    expect(html).toContain('data-apsis-memory-recall="true"')
    expect(html).toContain('召回了 2 条记忆')
    expect(html).toContain('历史会话')
    expect(html).toContain('手动记下')
    expect(html).toContain('事实与偏好')
    expect(html).toContain('公共事实')
    expect(html).toContain('记录于 2026-11-20')
    expect(html).toContain('Prefers Nord palette')
    expect(html).toContain('省略 3 条')
    expect(html).toContain('已按上下文预算截断')
  })

  it('falls back cleanly to neutral context disclosure for non-recall context nodes', () => {
    const ContextSlot = createApsisContextNodeSlot(() => tZh)
    const fallbackHtml = renderToStaticMarkup(
      createElement(ContextSlot, {
        node: {
          kind: 'context',
          data: {
            producer: { role: 'instructions', label: 'AGENTS.md' },
            source: {
              kind: 'workspace:instructions',
              references: [
                { label: 'AGENTS.md', retainedMessages: 1, omittedMessages: 0, truncated: false },
              ],
            },
            content: [{ type: 'text', text: 'Follow workspace conventions.' }],
          },
        },
      }),
    )
    expect(fallbackHtml).toContain('data-apsis-context-fallback="true"')
    expect(fallbackHtml).toContain('AGENTS.md')
    expect(fallbackHtml).not.toContain('data-apsis-memory-recall')

    const expandedFallback = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          producer: { label: 'Workspace Instructions' },
          source: {
            references: [
              { label: 'AGENTS.md', retainedMessages: 1, omittedMessages: 0, truncated: false },
            ],
          },
          text: 'Project rule text',
        },
        defaultOpen: true,
        t: tZh,
      }),
    )
    expect(expandedFallback).toContain('Workspace Instructions')
    expect(expandedFallback).toContain('AGENTS.md')
    expect(expandedFallback).toContain('Project rule text')
  })

  it('preserves native DSH instructions (source.changes), relay (senderSessionId), catalog, snapshot & notice context forms (Finding #5)', () => {
    // 1. File-changes-only `instructions` record (no content/text): expand toggle MUST be enabled and paths rendered
    const instructionsCollapsed = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          form: 'instructions',
          producer: { role: 'instructions', label: 'Workspace rules' },
          source: {
            kind: 'workspace:instructions',
            baseline: true,
            changes: [
              { action: 'set', path: 'AGENTS.md', digest: 'sha256:aaa' },
              { action: 'replace', path: 'packages/ui-shell/AGENTS.md' },
              { action: 'remove', path: 'OLD.md' },
            ],
          },
          content: [],
        },
        defaultOpen: false,
        t: tZh,
      }),
    )
    expect(instructionsCollapsed).toContain('aria-expanded="false"')
    expect(instructionsCollapsed).not.toContain('disabled=""')

    const instructionsExpanded = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          form: 'instructions',
          producer: { role: 'instructions', label: 'Workspace rules' },
          source: {
            kind: 'workspace:instructions',
            baseline: false,
            changes: [
              { action: 'set', path: 'AGENTS.md' },
              { action: 'replace', path: 'packages/ui-shell/AGENTS.md' },
              { action: 'remove', path: 'OLD.md' },
            ],
          },
          content: [],
        },
        defaultOpen: true,
        t: tEn,
      }),
    )
    expect(instructionsExpanded).toContain('data-context-form="instructions"')
    expect(instructionsExpanded).toContain('data-context-files=""')
    expect(instructionsExpanded).toContain('AGENTS.md')
    expect(instructionsExpanded).toContain('packages/ui-shell/AGENTS.md')
    expect(instructionsExpanded).toContain('OLD.md')
    expect(instructionsExpanded).toContain('added')
    expect(instructionsExpanded).toContain('updated')
    expect(instructionsExpanded).toContain('removed')

    // 2. `relay` record (`senderSessionId`): expand toggle enabled and sender rendered
    const relayCollapsed = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          form: 'relay',
          producer: { role: 'relay', label: 'Subagent relay' },
          source: { kind: 'agent:relay', senderSessionId: 's_worker_42' },
          content: [],
        },
        defaultOpen: false,
        t: tZh,
      }),
    )
    expect(relayCollapsed).toContain('aria-expanded="false"')
    expect(relayCollapsed).not.toContain('disabled=""')

    const relayExpanded = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          form: 'relay',
          producer: { role: 'relay', label: 'Subagent relay' },
          source: { kind: 'agent:relay', senderSessionId: 's_worker_42' },
          content: [{ type: 'text', text: 'Task finished cleanly.' }],
        },
        defaultOpen: true,
        t: tZh,
      }),
    )
    expect(relayExpanded).toContain('data-context-form="relay"')
    expect(relayExpanded).toContain('data-context-relay-sender=""')
    expect(relayExpanded).toContain('s_worker_42')
    expect(relayExpanded).toContain('Task finished cleanly.')

    // 3. `catalog` (`entries`), `snapshot` (`sections`), and `notice` (`summary`)
    const catalogHtml = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          form: 'catalog',
          source: {
            kind: 'skills:catalog',
            update: true,
            entries: [{ name: 'codex-bridge', description: 'Run read-only Codex review' }],
          },
          content: [],
        },
        defaultOpen: true,
        t: tEn,
      }),
    )
    expect(catalogHtml).toContain('data-context-form="catalog"')
    expect(catalogHtml).toContain('data-context-catalog-update=""')
    expect(catalogHtml).toContain('codex-bridge')
    expect(catalogHtml).toContain('Run read-only Codex review')

    const snapshotHtml = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          form: 'snapshot',
          source: {
            kind: 'runtime:snapshot',
            sections: [{ name: 'git', text: 'branch: main' }],
          },
          content: [],
        },
        defaultOpen: true,
        t: tEn,
      }),
    )
    expect(snapshotHtml).toContain('data-context-form="snapshot"')
    expect(snapshotHtml).toContain('data-context-sections=""')
    expect(snapshotHtml).toContain('git')
    expect(snapshotHtml).toContain('branch: main')

    const noticeHtml = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          form: 'notice',
          producer: { label: 'System notice' },
          source: { kind: 'runtime:notice', summary: 'Compacted earlier turns' },
          content: [{ type: 'text', text: 'Details of compaction.' }],
        },
        defaultOpen: true,
        t: tEn,
      }),
    )
    expect(noticeHtml).toContain('data-context-summary=""')
    expect(noticeHtml).toContain('Compacted earlier turns')
    expect(noticeHtml).toContain('Details of compaction.')

    // 4. Re-check #5(a): Form-less source with `summary` plus extra keys (e.g. `ticketId`)
    //    must keep expand toggle enabled and render unconsumed opaque fields
    const formlessSummaryCollapsed = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          producer: { label: 'Workflow hook' },
          source: { kind: 'custom:hook', summary: 'Approval paused', ticketId: 'T-1' },
          content: [],
        },
        defaultOpen: false,
        t: tEn,
      }),
    )
    expect(formlessSummaryCollapsed).toContain('Approval paused')
    expect(formlessSummaryCollapsed).toContain('aria-expanded="false"')
    expect(formlessSummaryCollapsed).not.toContain('disabled=""')

    const formlessSummaryExpanded = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          producer: { label: 'Workflow hook' },
          source: { kind: 'custom:hook', summary: 'Approval paused', ticketId: 'T-1' },
          content: [],
        },
        defaultOpen: true,
        t: tEn,
      }),
    )
    expect(formlessSummaryExpanded).toContain('data-context-fields=""')
    expect(formlessSummaryExpanded).toContain('ticketId')
    expect(formlessSummaryExpanded).toContain('T-1')

    // 5. Re-check #5(b): Recall references with missing optional fields (`label` / `retainedMessages`)
    //    must NOT drop entries; resolve best-effort label (`label ?? title ?? sessionId ?? id`)
    const partialRefsHtml = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          form: 'recall',
          source: {
            kind: 'session:recall',
            references: [
              { title: 'Architecture Notes' },
              { sessionId: 's_prev_9', omittedMessages: 2 },
              { id: 'ref_77', truncated: true },
            ],
          },
          content: [],
        },
        defaultOpen: true,
        t: tEn,
      }),
    )
    expect(partialRefsHtml).toContain('data-context-form="recall"')
    expect(partialRefsHtml).toContain('Architecture Notes')
    expect(partialRefsHtml).toContain('s_prev_9')
    expect(partialRefsHtml).toContain('2 omitted')
    expect(partialRefsHtml).toContain('ref_77')

    // 6. Re-check #5(c): Catalog mixed content with `tool-addition` blocks (`name ?? toolName`) alongside text
    const catalogMixedHtml = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          form: 'catalog',
          source: {
            kind: 'skills:catalog',
            entries: [{ name: 'skill-a', description: 'Skill A description' }],
          },
          content: [
            { type: 'text', text: 'Catalog intro text' },
            { type: 'tool-addition', name: 'web_search' },
            { type: 'tool-addition', toolName: 'read_file' },
          ],
        },
        defaultOpen: true,
        t: tEn,
      }),
    )
    expect(catalogMixedHtml).toContain('data-context-form="catalog"')
    expect(catalogMixedHtml).toContain('skill-a')
    expect(catalogMixedHtml).toContain('data-context-tool-change=""')
    expect(catalogMixedHtml).toContain('+ web_search')
    expect(catalogMixedHtml).toContain('+ read_file')
  })
})

describe('registerBatch1ChatSlots: registration contract, reverse disposal & bundle boundary', () => {
  it('registers all 11 entries across the 9 Batch 1 slots (7 single-chat + 2 sidebar brand) with zero children and disposes in reverse order', () => {
    const registered: Batch1SlotRegisterOptions[] = []
    const disposedOrder: string[] = []
    const injectedSlots: string[] = []

    const registerMock = vi.fn((options: Batch1SlotRegisterOptions) => {
      registered.push(options)
      const label = `${options.name}:${options.id ?? options.key ?? 'single'}`
      return () => {
        disposedOrder.push(label)
      }
    })

    const injectMock = vi.fn((slotName: string, callback: () => () => void) => {
      injectedSlots.push(slotName)
      return callback()
    })

    const dispose = registerBatch1ChatSlots(
      {
        slots: { register: registerMock, inject: injectMock },
        get: name =>
          name === 'apsisMemoryClient' ? { store: createStaticStore(null) } : undefined,
      },
      () => tZh,
    )

    expect(registered).toHaveLength(11)
    expect(BATCH1_CHAT_SLOT_NAMES).toHaveLength(9)
    expect(new Set(registered.map(r => r.name))).toEqual(new Set(BATCH1_CHAT_SLOT_NAMES))
    expect(injectedSlots).toHaveLength(11)

    // Verify SlotCore safety: zero child slots declared, never touches header.corner or conversation.composer
    for (const entry of registered) {
      expect('children' in entry).toBe(false)
      expect(entry.locale).toBe(APSIS_SHELL_LOCALE_NS)
      expect(entry.name).not.toBe('conversation.session.header.corner')
      expect(entry.name).not.toBe('conversation.composer')
    }

    // Verify exact priority shadowing entries
    expect(registered).toContainEqual(
      expect.objectContaining({
        name: 'conversation.session.header.actions',
        id: 'agent-preset',
        order: -10,
        priority: -10,
      }),
    )
    expect(registered).toContainEqual(
      expect.objectContaining({
        name: 'conversation.session.header.actions',
        id: 'apsis-memory-mode',
        order: -5,
      }),
    )
    expect(registered).toContainEqual(
      expect.objectContaining({
        name: 'conversation.chat.node',
        key: 'turn-process',
        priority: -10,
      }),
    )
    expect(registered).toContainEqual(
      expect.objectContaining({
        name: 'conversation.chat.node',
        key: 'context',
        priority: -10,
      }),
    )
    expect(registered).toContainEqual(
      expect.objectContaining({
        name: 'conversation.input.left',
        id: 'apsis-attach-menu',
        order: -20,
      }),
    )
    expect(registered).toContainEqual(
      expect.objectContaining({
        name: 'conversation.input.right',
        id: 'apsis-composer-fx',
        order: 10,
      }),
    )
    expect(registered).toContainEqual(
      expect.objectContaining({
        name: 'sidebar.brand.mark',
        priority: -10,
      }),
    )
    expect(registered).toContainEqual(
      expect.objectContaining({
        name: 'sidebar.brand.name',
        priority: -10,
      }),
    )

    // Dispose runs in exact reverse registration order and is idempotent
    const expectedLabels = registered
      .map(r => `${r.name}:${r.id ?? r.key ?? 'single'}`)
      .reverse()
    dispose()
    expect(disposedOrder).toEqual(expectedLabels)

    dispose()
    expect(disposedOrder).toEqual(expectedLabels)
  })

  it('falls back cleanly to direct ctx.slots.register when ctx.slots.inject is absent', () => {
    const registeredNames: string[] = []
    const dispose = registerBatch1ChatSlots(
      {
        slots: {
          register: options => {
            registeredNames.push(options.name)
            return () => {}
          },
        },
      },
      () => tZh,
    )
    expect(registeredNames).toHaveLength(11)
    expect(() => dispose()).not.toThrow()
  })

  it('bundles src/client/chat/index.ts cleanly with zero runtime externals outside PLATFORM_MODULES', async () => {
    const tempOut = join(tmpdir(), `apsis-chat-bundle-test-${Date.now()}.js`)
    try {
      const built = await buildClientBundle({
        pkgDir: pkgRoot,
        entry: 'src/client/chat/index.ts',
        out: tempOut,
      })
      const code = readFileSync(built.outPath, 'utf8')
      const requiredModules = [
        ...new Set([...code.matchAll(/\brequire\(["']([^"']+)["']\)/g)].map(m => m[1])),
      ]
      for (const mod of requiredModules) {
        expect(PLATFORM_MODULES).toContain(mod)
      }
      // All Batch 1 chat CSS modules must register through virtual:apsis-styles
      expect(code).toContain('@apsis-ai/ui-shell/src/client/chat/HeaderWidgets.module.css')
      expect(code).toContain('@apsis-ai/ui-shell/src/client/chat/HeroBrand.module.css')
      expect(code).toContain('@apsis-ai/ui-shell/src/client/chat/TurnProcessNode.module.css')
      expect(code).toContain('@apsis-ai/ui-shell/src/client/chat/MemoryRecallNode.module.css')
      expect(code).toContain('@apsis-ai/ui-shell/src/client/chat/ComposerFxBridge.module.css')
    } finally {
      rmSync(tempOut, { force: true })
    }
  }, 30_000)
})

describe('src/client/index.tsx apply(ctx): Batch 0 + Batch 1 wiring & zero-residue disposal', () => {
  it('registers Batch 0 root/passthrough slots plus all Batch 1 chat slots and cleans metal-fx-styles on dispose', () => {
    const activeRegistrations = new Set<string>()
    const registeredNames: string[] = []
    const effectDisposers: Array<() => void> = []

    const fakeRemove = vi.fn()
    const fakeDoc = {
      getElementById: vi.fn((id: string) =>
        id === METAL_FX_STYLE_ELEMENT_ID ? { remove: fakeRemove } : null,
      ),
      createElement: () => ({
        name: '',
        content: '',
        setAttribute: () => {},
        remove: () => {},
      }),
      querySelector: () => null,
      head: {
        appendChild: () => {},
      },
      body: {
        hasAttribute: () => false,
        getAttribute: () => null,
        setAttribute: () => {},
        removeAttribute: () => {},
        style: {
          setProperty: () => {},
          removeProperty: () => {},
        },
      },
      documentElement: {
        lang: 'zh-CN',
        hasAttribute: () => false,
        getAttribute: () => null,
        setAttribute: () => {},
        removeAttribute: () => {},
        style: {
          colorScheme: '',
          setProperty: () => {},
          removeProperty: () => {},
        },
      },
    }
    const prevDocument = globalThis.document
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: fakeDoc,
    })

    try {
      const mockCtx = {
        slots: {
          provideRoot: () => () => {},
          register: (options: Batch1SlotRegisterOptions) => {
            const key = `${options.name}:${options.id ?? options.key ?? 'single'}`
            activeRegistrations.add(key)
            registeredNames.push(options.name)
            return () => {
              activeRegistrations.delete(key)
            }
          },
          inject: (_slotName: string, callback: () => () => void) => callback(),
          entries: () => [],
          entriesOfSlot: () => [],
          subscribe: () => () => {},
          onEntryError: () => () => {},
        },
        theme: {
          getTheme: () => ({
            preference: 'dark',
            resolved: 'dark',
            active: { id: 'dark', mode: 'dark', tokens: {} },
          }),
          overrideTokens: () => () => {},
        },
        locale: {
          register: () => () => {},
          bind: () => tZh,
        },
        shortcuts: {
          register: () => () => {},
        },
        reflect: {
          provide: () => () => {},
        },
        get: () => undefined,
        effect: (fn: () => () => void) => {
          effectDisposers.push(fn())
        },
        on: () => () => {},
      }

      applyUiShellClient(mockCtx as unknown as Parameters<typeof applyUiShellClient>[0])

      // Batch 0: root + 6 internal passthrough hosts
      expect(registeredNames).toContain('root')
      expect(registeredNames).toContain('apsis.slot.sidebar')
      expect(registeredNames).toContain('apsis.slot.main')
      expect(registeredNames).toContain('apsis.slot.rightbar')
      expect(registeredNames).toContain('apsis.slot.bottom')
      expect(registeredNames).toContain('apsis.slot.leading')
      expect(registeredNames).toContain('apsis.slot.overlay')

      // Batch 1: all 9 distinct slots (7 single-chat + 2 sidebar brand; 11 registrations)
      for (const slotName of BATCH1_CHAT_SLOT_NAMES) {
        expect(registeredNames).toContain(slotName)
      }
      expect(registeredNames).toContain('sidebar.brand.mark')
      expect(registeredNames).toContain('sidebar.brand.name')

      // Batch 2: hero frame, 4 Prism composer/reading slots and 6 native session panel pairs.
      expect(registeredNames).toContain('conversation.hero.frame')
      expect(registeredNames).toContain('sidebar.right.pane.tab')
      expect(registeredNames).toContain('conversation.input.model')
      expect(registeredNames).toContain('conversation.input.permission')
      expect(registeredNames).toContain('conversation.composer.dock')
      expect(registeredNames).toContain('conversation.chat.assistant-actions')
      // Batch 4: full-viewport `'apsis-settings'` main panel (1 registration)
      // UX-7.10: Workshop automation is an independent main panel.
      expect(activeRegistrations.has('main:apsis-automation')).toBe(true)
      // Batch 5: full-viewport `'apsis-memory'` main panel (1 registration)
      // Batch 6: full-viewport `'apsis-lounge'` main panel (1 registration)
      // Step 5B: `conversation.chat.node[key='turn-trigger']` hairline wake divider (1 registration)
      // Step 5C: Artifacts — 9 fence HOC layers (`mermaid` + 8 artifact card langs), 2 right-sidebar
      //          `apsis-artifact` tab/title slots, & 1 `.md` Mermaid document preview slot (12 registrations)
      // Step 5E-1: Session header context menu icons (`contextMenu.icon`, 9 registrations incl. clean copy shadow)
      // Batch 2 Track 3: `tool.call.toolview[key='session_history_lookup']` restrained history-lookup row (1 registration)
      // UX-1: `settings.onboarding` silent upstream gate (`apsis-onboarding-gate`, 1 registration)
      // UX-2: `conversation.hero.workspace` crystal-glass workspace picker takeover (1 registration, zero child slots)
      // UX-3: compaction (2) + turn status/retry (3) + inline prompt edit chain (1) + 17 localized tool views (23 registrations)
      // UX-4B: `sidebar.right.tab.guide` crystal-glass rightbar guide replacement (1 registration)
      // UX-4C: `apsis-btw-tab` docked rightbar tab body + title slots (2 registrations)
      // Embedded conversations remain independent of the session panel.
      for (const suffix of ['memory', 'artifacts', 'files', 'btw', 'media', 'skills']) {
        expect(activeRegistrations.has(`conversation.session.panel.section:apsis-${suffix}`)).toBe(true)
        expect(activeRegistrations.has(`conversation.session.panel.section.actions:apsis-${suffix}`)).toBe(true)
      }
      expect(activeRegistrations.has('sidebar.right.pane.tab:apsis-context-tab')).toBe(false)
      expect(activeRegistrations.has('sidebar.right.pane.tab.title:apsis-context-tab')).toBe(false)
      expect(registeredNames).toContain('main')
      expect(registeredNames).toContain('conversation.chat.markdown.fence')
      expect(registeredNames).toContain('sidebar.right.pane.tab.title')
      expect(registeredNames).toContain('sidebar.right.tab.document')
      expect(registeredNames).toContain('contextMenu.icon')
      expect(registeredNames).toContain('tool.call.toolview')
      expect(registeredNames).toContain('settings.onboarding')
      expect(registeredNames).toContain('conversation.hero.workspace')
      expect(registeredNames).toContain('conversation.chat.user.before')
      expect(registeredNames).toContain('sidebar.right.tab.guide')
      expect(registeredNames).toContain('apsis.btw.conversation')
      expect(registeredNames).toContain('apsis.atlas.conversation')
      expect(activeRegistrations.size).toBe(
        7 + 11 + 5 + 12 + 1 + 1 + 1 + 1 + 12 + 9 + 1 + 1 + 1 + 23 + 1 + 2 + 2 + 1,
      )

      // Dispose in Cordis LIFO order -> zero surviving slots & metal-fx-styles removed
      for (let i = effectDisposers.length - 1; i >= 0; i -= 1) {
        effectDisposers[i]?.()
      }

      expect(activeRegistrations.size).toBe(0)
      expect(fakeDoc.getElementById).toHaveBeenCalledWith(METAL_FX_STYLE_ELEMENT_ID)
      expect(fakeRemove).toHaveBeenCalled()
    } finally {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        writable: true,
        value: prevDocument,
      })
    }
  })

  it('rolls back mounted styles, favicons, and theme overrides when theme initialization throws during apply() (P2-05)', () => {
    const disposeStylesSpy = vi.fn()
    const disposeOverridesSpy = vi.fn()
    mockMountApsisStyles.mockImplementationOnce(() => disposeStylesSpy)

    const mockCtx = {
      slots: {
        provideRoot: () => () => {},
        register: () => () => {},
        inject: () => () => {},
        entries: () => [],
        entriesOfSlot: () => [],
        subscribe: () => () => {},
        onEntryError: () => () => {},
      },
      theme: {
        getTheme: () => {
          throw new Error('Simulated theme init boom')
        },
        overrideTokens: () => disposeOverridesSpy,
      },
      locale: {
        register: () => () => {},
        bind: () => tZh,
      },
      shortcuts: {
        register: () => () => {},
      },
      reflect: {
        provide: () => () => {},
      },
      get: () => undefined,
      effect: (fn: () => (() => void) | void) => {
        fn()
      },
      on: () => () => {},
    }

    expect(() =>
      applyUiShellClient(mockCtx as unknown as Parameters<typeof applyUiShellClient>[0]),
    ).toThrow('Simulated theme init boom')
    expect(disposeOverridesSpy).toHaveBeenCalledTimes(1)
    expect(disposeStylesSpy).toHaveBeenCalledTimes(1)
  })
})

interface FakeListenerEntry {
  readonly fn: (event: FakeEvent) => void
  readonly capture: boolean
}

interface FakeEvent {
  type: string
  bubbles: boolean
  cancelable: boolean
  defaultPrevented: boolean
  target: unknown
  srcElement: unknown
  currentTarget: unknown
  eventPhase: number
  view: unknown
  detail: number
  timeStamp: number
  isTrusted: boolean
  button: number
  key: string
  keyCode: number
  shiftKey: boolean
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  isComposing: boolean
  _stopped: boolean
  _stoppedImmediate: boolean
  preventDefault(): void
  stopPropagation(): void
  stopImmediatePropagation(): void
}

function createFakeEvent(
  type: string,
  init: Partial<
    Pick<
      FakeEvent,
      | 'bubbles'
      | 'cancelable'
      | 'button'
      | 'key'
      | 'keyCode'
      | 'shiftKey'
      | 'altKey'
      | 'ctrlKey'
      | 'metaKey'
      | 'isComposing'
    >
  > = {},
): FakeEvent {
  const evt: FakeEvent = {
    type,
    bubbles: init.bubbles ?? true,
    cancelable: init.cancelable ?? true,
    defaultPrevented: false,
    target: null,
    srcElement: null,
    currentTarget: null,
    eventPhase: 0,
    view: null,
    detail: 1,
    timeStamp: Date.now(),
    isTrusted: true,
    button: init.button ?? 0,
    key: init.key ?? '',
    keyCode: init.keyCode ?? 0,
    shiftKey: init.shiftKey ?? false,
    altKey: init.altKey ?? false,
    ctrlKey: init.ctrlKey ?? false,
    metaKey: init.metaKey ?? false,
    isComposing: init.isComposing ?? false,
    _stopped: false,
    _stoppedImmediate: false,
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true
    },
    stopPropagation() {
      this._stopped = true
    },
    stopImmediatePropagation() {
      this._stopped = true
      this._stoppedImmediate = true
    },
  }
  return evt
}

function createMinimalReactDom() {
  class FakeNode {
    nodeType: number
    ownerDocument: FakeDocument | null
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    private _textContent: string | null = ''
    listeners = new Map<string, FakeListenerEntry[]>()
    constructor(nodeType: number, ownerDocument: FakeDocument | null) {
      this.nodeType = nodeType
      this.ownerDocument = ownerDocument
    }
    get textContent(): string | null {
      if (this.nodeType === 3) return this._textContent
      return this.childNodes.map(c => c.textContent ?? '').join('')
    }
    set textContent(val: string | null) {
      if (this.nodeType === 3) {
        this._textContent = val ?? ''
      } else {
        for (const c of [...this.childNodes]) this.removeChild(c)
        if (val && this.ownerDocument) {
          this.appendChild(this.ownerDocument.createTextNode(val))
        }
      }
    }
    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null
    }
    get parentElement(): FakeElement | null {
      return this.parentNode instanceof FakeElement ? this.parentNode : null
    }
    get isConnected(): boolean {
      let cur: FakeNode | null = this
      while (cur) {
        if (cur.nodeType === 9) return true
        cur = cur.parentNode
      }
      return false
    }
    contains(other: FakeNode | null): boolean {
      let cur: FakeNode | null = other
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    }
    appendChild<T extends FakeNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      this.childNodes.push(child)
      return child
    }
    insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      const idx = ref ? this.childNodes.indexOf(ref) : -1
      if (idx === -1) this.childNodes.push(child)
      else this.childNodes.splice(idx, 0, child)
      return child
    }
    removeChild<T extends FakeNode>(child: T): T {
      const idx = this.childNodes.indexOf(child)
      if (idx !== -1) this.childNodes.splice(idx, 1)
      child.parentNode = null
      return child
    }
    remove() {
      this.parentNode?.removeChild(this)
    }
    addEventListener(
      type: string,
      fn: (event: FakeEvent) => void,
      options?: boolean | { capture?: boolean },
    ) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      const list = this.listeners.get(type) ?? []
      if (!list.some(item => item.fn === fn && item.capture === capture)) {
        list.push({ fn, capture })
        this.listeners.set(type, list)
      }
    }
    removeEventListener(
      type: string,
      fn: (event: FakeEvent) => void,
      options?: boolean | { capture?: boolean },
    ) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      const list = this.listeners.get(type)
      if (!list) return
      const next = list.filter(item => !(item.fn === fn && item.capture === capture))
      if (next.length === 0) this.listeners.delete(type)
      else this.listeners.set(type, next)
    }
    dispatchEvent(event: FakeEvent): boolean {
      const doc = this.nodeType === 9 ? (this as unknown as FakeDocument) : this.ownerDocument
      event.target = this
      event.srcElement = this
      event.view = doc?.defaultView ?? null

      const path: FakeNode[] = []
      let cur: FakeNode | null = this
      while (cur) {
        path.push(cur)
        cur = cur.parentNode
      }

      // Capture phase: root -> target
      for (let i = path.length - 1; i >= 0; i -= 1) {
        const node = path[i]!
        event.currentTarget = node
        event.eventPhase = i === 0 ? 2 : 1
        const entries = [...(node.listeners.get(event.type) ?? [])]
        for (const entry of entries) {
          if (!entry.capture) continue
          entry.fn(event)
          if (event._stoppedImmediate) break
        }
        if (event._stopped) return !event.defaultPrevented
      }

      // Target + Bubble phase: target -> root
      for (let i = 0; i < path.length; i += 1) {
        if (i > 0 && !event.bubbles) break
        const node = path[i]!
        event.currentTarget = node
        event.eventPhase = i === 0 ? 2 : 3
        const entries = [...(node.listeners.get(event.type) ?? [])]
        for (const entry of entries) {
          if (entry.capture) continue
          entry.fn(event)
          if (event._stoppedImmediate) break
        }
        if (event._stopped) break
      }
      return !event.defaultPrevented
    }
  }

  function matchesSimpleSelector(el: FakeElement, part: string): boolean {
    let remaining = part.trim()
    if (!remaining) return false
    const tagMatch = /^[a-zA-Z0-9_-]+/.exec(remaining)
    if (tagMatch) {
      if (el.tagName !== tagMatch[0].toUpperCase()) return false
      remaining = remaining.slice(tagMatch[0].length)
    }
    const attrRe = /\[([^\]=\s]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g
    let consumed = 0
    let m: RegExpExecArray | null
    while ((m = attrRe.exec(remaining)) !== null) {
      if (m.index !== consumed) return false
      consumed = attrRe.lastIndex
      const name = m[1]!
      const expected = m[2] ?? m[3] ?? m[4]
      if (!el.hasAttribute(name)) return false
      if (expected !== undefined && el.getAttribute(name) !== expected) return false
    }
    return consumed === remaining.length
  }

  function matchesComplexSelector(el: FakeElement, selector: string): boolean {
    const parts = selector.trim().split(/\s+/)
    if (parts.length === 0) return false
    if (!matchesSimpleSelector(el, parts[parts.length - 1]!)) return false
    let cur = el.parentElement
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      const part = parts[i]!
      let matched = false
      while (cur) {
        if (matchesSimpleSelector(cur, part)) {
          matched = true
          cur = cur.parentElement
          break
        }
        cur = cur.parentElement
      }
      if (!matched) return false
    }
    return true
  }

  function matchesSelectorList(el: FakeElement, selectorList: string): boolean {
    return selectorList
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .some(sel => matchesComplexSelector(el, sel))
  }

  function collectMatching(root: FakeNode, selector: string, out: FakeElement[]): void {
    for (const child of root.childNodes) {
      if (child instanceof FakeElement) {
        if (matchesSelectorList(child, selector)) out.push(child)
        collectMatching(child, selector, out)
      }
    }
  }

  class FakeElement extends FakeNode {
    tagName: string
    nodeName: string
    namespaceURI = 'http://www.w3.org/1999/xhtml'
    attributes = new Map<string, string>()
    style: Record<string, unknown> & {
      setProperty: (prop: string, val: string) => void
      removeProperty: (prop: string) => void
      getPropertyValue: (prop: string) => string
    }
    className = ''
    rectWidth = 32
    rectHeight = 32
    clickCount = 0
    constructor(tag: string, doc: FakeDocument) {
      super(1, doc)
      this.tagName = tag.toUpperCase()
      this.nodeName = this.tagName
      const props = new Map<string, string>()
      this.style = {
        setProperty(prop: string, val: string) {
          props.set(prop, String(val))
        },
        removeProperty(prop: string) {
          props.delete(prop)
        },
        getPropertyValue(prop: string) {
          return props.get(prop) ?? ''
        },
      }
    }
    getContext() {
      return null
    }
    get disabled(): boolean {
      return this.attributes.has('disabled')
    }
    set disabled(val: boolean) {
      if (val) this.attributes.set('disabled', '')
      else this.attributes.delete('disabled')
    }
    get type(): string {
      return this.attributes.get('type') ?? ''
    }
    set type(val: string) {
      this.attributes.set('type', String(val))
    }
    setAttribute(name: string, value: string) {
      this.attributes.set(name, String(value))
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name)
    }
    removeAttribute(name: string) {
      this.attributes.delete(name)
    }
    matches(selector: string): boolean {
      return matchesSelectorList(this, selector)
    }
    closest(selector: string): FakeElement | null {
      let cur: FakeElement | null = this
      while (cur) {
        if (matchesSelectorList(cur, selector)) return cur
        cur = cur.parentElement
      }
      return null
    }
    querySelector(selector: string): FakeElement | null {
      const all: FakeElement[] = []
      collectMatching(this, selector, all)
      return all[0] ?? null
    }
    querySelectorAll(selector: string): FakeElement[] {
      const all: FakeElement[] = []
      collectMatching(this, selector, all)
      return all
    }
    insertAdjacentElement(position: string, el: FakeElement): FakeElement | null {
      const parent = this.parentNode
      if (!parent) return null
      if (position === 'afterend') {
        const idx = parent.childNodes.indexOf(this)
        const nextSibling = idx >= 0 ? (parent.childNodes[idx + 1] ?? null) : null
        parent.insertBefore(el, nextSibling)
        return el
      }
      return null
    }
    click() {
      if (this.disabled) return
      this.clickCount += 1
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    }
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this
    }
    getBoundingClientRect() {
      return {
        left: 0,
        top: 0,
        width: this.rectWidth,
        height: this.rectHeight,
        right: this.rectWidth,
        bottom: this.rectHeight,
      }
    }
  }

  class FakeDocument extends FakeNode {
    defaultView: Record<string, unknown> & {
      addEventListener: (type: string, fn: (event: FakeEvent) => void) => void
      removeEventListener: (type: string, fn: (event: FakeEvent) => void) => void
      dispatchEvent: (event: FakeEvent) => void
    }
    documentElement: FakeElement
    body: FakeElement
    head: FakeElement
    activeElement: FakeElement | null = null
    constructor() {
      super(9, null)
      const winListeners = new Map<string, Set<(event: FakeEvent) => void>>()
      this.defaultView = {
        document: this,
        innerWidth: 1360,
        innerHeight: 860,
        addEventListener(type: string, fn: (event: FakeEvent) => void) {
          let set = winListeners.get(type)
          if (!set) {
            set = new Set()
            winListeners.set(type, set)
          }
          set.add(fn)
        },
        removeEventListener(type: string, fn: (event: FakeEvent) => void) {
          winListeners.get(type)?.delete(fn)
        },
        dispatchEvent(event: FakeEvent) {
          for (const fn of [...(winListeners.get(event.type) ?? [])]) {
            fn(event)
          }
        },
        getComputedStyle: () => ({
          color: '',
          boxShadow: 'none',
          getPropertyValue: () => '',
        }),
        matchMedia: () => ({
          matches: true,
          media: '',
          addEventListener() {},
          removeEventListener() {},
        }),
        HTMLIFrameElement: class {},
      }
      this.documentElement = new FakeElement('html', this)
      this.head = new FakeElement('head', this)
      this.body = new FakeElement('body', this)
      this.appendChild(this.documentElement)
      this.documentElement.appendChild(this.head)
      this.documentElement.appendChild(this.body)
    }
    createElement(tag: string) {
      return new FakeElement(tag, this)
    }
    createElementNS(_ns: string, tag: string) {
      return new FakeElement(tag, this)
    }
    createTextNode(text: string) {
      const node = new FakeNode(3, this)
      node.textContent = text
      return node
    }
    querySelector(selector: string): FakeElement | null {
      const all: FakeElement[] = []
      collectMatching(this, selector, all)
      return all[0] ?? null
    }
    querySelectorAll(selector: string): FakeElement[] {
      const all: FakeElement[] = []
      collectMatching(this, selector, all)
      return all
    }
    getElementById(id: string): FakeElement | null {
      return this.querySelector(`[id="${id}"]`)
    }
  }

  const doc = new FakeDocument()
  return { doc, win: doc.defaultView, FakeElement }
}

function makeRealSelectorHook<T>(value: T) {
  const subscribe = () => () => {}
  const getSnapshot = () => value
  return function useMockStore<R>(selector: (snap: T) => R): R {
    const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    return selector(snap)
  }
}

function makeRealProjectionHook(value: unknown) {
  const subscribe = () => () => {}
  const getSnapshot = () => value
  return function useMockProjection<R = unknown>(_key: string, selector?: (val: unknown) => R): R {
    const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    return (selector ? selector(snap) : snap) as R
  }
}

describe('DSH slot adapters: Rules-of-Hooks stability when optional hooks toggle fn -> undefined -> fn', () => {
  it('survives useChat/useSession/useInput/useProjection toggling across active <-> blank Hero transitions without crashing', () => {
    const { doc, win } = createMinimalReactDom()
    const g = globalThis as Record<string, unknown>
    const prevWindow = g.window
    const prevDocument = g.document
    const prevAct = g.IS_REACT_ACT_ENVIRONMENT

    g.window = win
    g.document = doc
    g.IS_REACT_ACT_ENVIRONMENT = true

    const hooks = createApsisStoreHooks({})
    const headerDeps = { hooks, getClients: () => ({}), resolveT: () => tZh }

    const ComposerFxBridge = createApsisComposerFxBridge(() => tZh)
    const TurnProcessSlot = createApsisTurnProcessSlot(() => tZh)
    const HeaderAgentSlot = createApsisHeaderAgentSlot(headerDeps)
    const HeaderMemorySlot = createApsisHeaderMemorySlot(headerDeps)
    const HeaderUtilitiesSlot = createApsisHeaderUtilitiesSlot(headerDeps)

    const useSessionReal = makeRealSelectorHook({ running: false, blank: false })
    const useInputReal = makeRealSelectorHook({ draft: 'hello', attachmentIds: [], phase: 'plain' })
    const useProjectionReal = makeRealProjectionHook(null)
    const useChatReal = makeRealSelectorHook({ legacy: { partial: null, runningCalls: [] } })

    const turnNode = {
      kind: 'turn-process' as const,
      location: {
        kind: 'turn',
        turn: { turn: 1, status: 'open' as const },
      },
      data: { turn: 1, messageCount: 0, toolCallCount: 0, subagentCount: 0 },
    }

    const container = doc.createElement('div')
    doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    try {
      // Phase 1: all DSH hooks present (active session)
      expect(() => {
        act(() => {
          root.render(
            createElement(
              'div',
              null,
              createElement(ComposerFxBridge, {
                sessionId: 's_active',
                useSession: useSessionReal,
                useInput: useInputReal,
                useProjection: useProjectionReal,
                useChat: useChatReal,
              }),
              createElement(TurnProcessSlot, {
                node: turnNode,
                useSession: useSessionReal,
                useChat: useChatReal,
              }),
              createElement(HeaderAgentSlot, {
                sessionId: 's_active',
                useSession: useSessionReal,
                useProjection: useProjectionReal,
              }),
              createElement(HeaderMemorySlot, {
                sessionId: 's_active',
                useSession: useSessionReal,
              }),
              createElement(HeaderUtilitiesSlot, {
                sessionId: 's_active',
                useSession: useSessionReal,
              }),
            ),
          )
        })
      }).not.toThrow()

      // Phase 2: switch to blank Hero (useChat drops to undefined; sessionId/optional hooks drop)
      expect(() => {
        act(() => {
          root.render(
            createElement(
              'div',
              null,
              createElement(ComposerFxBridge, {
                sessionId: 's_blank',
                useSession: useSessionReal,
                useInput: useInputReal,
                useProjection: useProjectionReal,
                useChat: undefined,
              }),
              createElement(TurnProcessSlot, {
                node: turnNode,
                useSession: undefined,
                useChat: undefined,
              }),
              createElement(HeaderAgentSlot, {
                sessionId: undefined,
                useSession: undefined,
                useProjection: undefined,
              }),
              createElement(HeaderMemorySlot, {
                sessionId: undefined,
                useSession: undefined,
              }),
              createElement(HeaderUtilitiesSlot, {
                sessionId: undefined,
                useSession: undefined,
              }),
            ),
          )
        })
      }).not.toThrow()

      // Phase 3: switch back to active session (all hooks return -> fn again)
      expect(() => {
        act(() => {
          root.render(
            createElement(
              'div',
              null,
              createElement(ComposerFxBridge, {
                sessionId: 's_active_2',
                useSession: useSessionReal,
                useInput: useInputReal,
                useProjection: useProjectionReal,
                useChat: useChatReal,
              }),
              createElement(TurnProcessSlot, {
                node: turnNode,
                useSession: useSessionReal,
                useChat: useChatReal,
              }),
              createElement(HeaderAgentSlot, {
                sessionId: 's_active_2',
                useSession: useSessionReal,
                useProjection: useProjectionReal,
              }),
              createElement(HeaderMemorySlot, {
                sessionId: 's_active_2',
                useSession: useSessionReal,
              }),
              createElement(HeaderUtilitiesSlot, {
                sessionId: 's_active_2',
                useSession: useSessionReal,
              }),
            ),
          )
        })
      }).not.toThrow()

      expect(() => {
        act(() => {
          root.unmount()
        })
      }).not.toThrow()
    } finally {
      if (prevWindow === undefined) delete g.window
      else g.window = prevWindow
      if (prevDocument === undefined) delete g.document
      else g.document = prevDocument
      if (prevAct === undefined) delete g.IS_REACT_ACT_ENVIRONMENT
      else g.IS_REACT_ACT_ENVIRONMENT = prevAct
    }
  })
})

function withMinimalDom<T>(fn: (ctx: ReturnType<typeof createMinimalReactDom>) => T): T {
  const dom = createMinimalReactDom()
  const g = globalThis as Record<string, unknown>
  const prevWindow = g.window
  const prevDocument = g.document
  const prevAct = g.IS_REACT_ACT_ENVIRONMENT

  g.window = dom.win
  g.document = dom.doc
  g.IS_REACT_ACT_ENVIRONMENT = true

  const restore = () => {
    if (prevWindow === undefined) delete g.window
    else g.window = prevWindow
    if (prevDocument === undefined) delete g.document
    else g.document = prevDocument
    if (prevAct === undefined) delete g.IS_REACT_ACT_ENVIRONMENT
    else g.IS_REACT_ACT_ENVIRONMENT = prevAct
  }

  try {
    const result = fn(dom)
    if (result && typeof (result as Promise<unknown>).finally === 'function') {
      return (result as Promise<unknown>).finally(restore) as T
    }
    restore()
    return result
  } catch (err) {
    restore()
    throw err
  }
}

describe('Codex P1/P2 Runtime Regression Tests (Findings #1, #2, #7, #8)', () => {
  it('Finding #1: scopes ApsisMetalSend strictly to bottom trailing Send button and never hijacks attachment thumbnails', () => {
    withMinimalDom(({ doc }) => {
      const card = doc.createElement('div')
      card.setAttribute('data-composer-card', '')
      doc.body.appendChild(card)

      // Attachment preview rendered BEFORE the bottom toolbar with aria-busy="false"
      const attachmentsSlot = doc.createElement('div')
      attachmentsSlot.setAttribute('data-slot', 'conversation.input.attachments')
      const thumbBtn = doc.createElement('button')
      thumbBtn.type = 'button'
      thumbBtn.setAttribute('aria-busy', 'false')
      thumbBtn.setAttribute('aria-label', 'Preview attachment')
      attachmentsSlot.appendChild(thumbBtn)
      card.appendChild(attachmentsSlot)

      // Bottom toolbar row: tools (left) + trailing (right + model + primary send)
      const row = doc.createElement('div')
      const tools = doc.createElement('div')
      const fileInput = doc.createElement('input')
      fileInput.type = 'file'
      tools.appendChild(fileInput)
      row.appendChild(tools)

      const trailing = doc.createElement('div')
      const standardControls = doc.createElement('div')
      const inputRight = doc.createElement('div')
      inputRight.setAttribute('data-slot', 'conversation.input.right')
      const modelSlot = doc.createElement('div')
      modelSlot.setAttribute('data-slot', 'conversation.input.model')
      const modelBtn = doc.createElement('button')
      modelBtn.type = 'button'
      modelBtn.setAttribute('aria-haspopup', 'menu')
      modelBtn.setAttribute('aria-busy', 'false')
      modelSlot.appendChild(modelBtn)
      standardControls.appendChild(inputRight)
      standardControls.appendChild(modelSlot)
      trailing.appendChild(standardControls)

      const primarySendBtn = doc.createElement('button')
      primarySendBtn.type = 'button'
      primarySendBtn.setAttribute('aria-busy', 'false')
      primarySendBtn.setAttribute('aria-label', '发送消息')
      trailing.appendChild(primarySendBtn)
      row.appendChild(trailing)
      card.appendChild(row)

      const ComposerFxBridge = createApsisComposerFxBridge(() => tZh)
      const root = createRoot(inputRight as unknown as Element)
      const useSessionReal = makeRealSelectorHook({ running: false, blank: true })
      const useInputReal = makeRealSelectorHook({ draft: 'hello', attachmentIds: [], phase: 'plain' })

      act(() => {
        root.render(
          createElement(ComposerFxBridge, {
            sessionId: 's_attach_test',
            useSession: useSessionReal,
            useInput: useInputReal,
          }),
        )
      })

      // Attachment thumbnail & model trigger must stay completely untouched!
      expect(thumbBtn.hasAttribute('data-apsis-native-send-hidden')).toBe(false)
      expect(modelBtn.hasAttribute('data-apsis-native-send-hidden')).toBe(false)
      // Primary Send button is the sole hidden native send target
      expect(primarySendBtn.getAttribute('data-apsis-native-send-hidden')).toBe('true')

      // Clicking the portaled ApsisMetalSend triggers primarySendBtn, NEVER thumbBtn
      const metalSendBtn = trailing.querySelector('[data-apsis-metal-send="true"] button')
      expect(metalSendBtn).not.toBeNull()
      act(() => {
        metalSendBtn!.click()
      })
      expect(primarySendBtn.clickCount).toBe(1)
      expect(thumbBtn.clickCount).toBe(0)

      // Even if primary Send button disappears (e.g. promptDenied) AND a right-slot extension button
      // has aria-busy="false", findTrailingSendButton must return null (never hijack right-slot or attachments)
      primarySendBtn.remove()
      const rightSlotExtBtn = doc.createElement('button')
      rightSlotExtBtn.type = 'button'
      rightSlotExtBtn.setAttribute('aria-busy', 'false')
      rightSlotExtBtn.setAttribute('aria-label', 'Voice input extension')
      inputRight.appendChild(rightSlotExtBtn)

      const anchor = inputRight.querySelector('span')
      const afterRemove = findTrailingSendButton(
        anchor as unknown as HTMLElement,
        card as unknown as HTMLElement,
      )
      expect(afterRemove.sendBtn).toBeNull()
      expect(rightSlotExtBtn.hasAttribute('data-apsis-native-send-hidden')).toBe(false)

      act(() => {
        root.unmount()
      })
    })
  })

  it('Finding #2a: gates both ApsisMetalSend click and capture-phase Enter while set_session_mode is in flight and aborts send on 409 error', async () => {
    resetSessionMemorySyncForTest()
    await withMinimalDom(async ({ doc }) => {
      const card = doc.createElement('div')
      card.setAttribute('data-composer-card', '')
      doc.body.appendChild(card)

      const editor = doc.createElement('div')
      editor.setAttribute('contenteditable', 'true')
      card.appendChild(editor)

      const row = doc.createElement('div')
      const trailing = doc.createElement('div')
      const inputRight = doc.createElement('div')
      inputRight.setAttribute('data-slot', 'conversation.input.right')
      const primarySendBtn = doc.createElement('button')
      primarySendBtn.type = 'button'
      primarySendBtn.setAttribute('aria-busy', 'false')
      trailing.appendChild(inputRight)
      trailing.appendChild(primarySendBtn)
      row.appendChild(trailing)
      card.appendChild(row)

      const ComposerFxBridge = createApsisComposerFxBridge(() => tZh)
      const root = createRoot(inputRight as unknown as Element)
      const useSessionReal = makeRealSelectorHook({ running: false, blank: true })
      const useInputReal = makeRealSelectorHook({ draft: 'secret prompt', attachmentIds: [], phase: 'plain' })

      act(() => {
        root.render(
          createElement(ComposerFxBridge, {
            sessionId: 's_gate_1',
            useSession: useSessionReal,
            useInput: useInputReal,
          }),
        )
      })

      // 1. Start in-flight incognito switch; capture-phase Enter must block premature send until resolved
      let resolveSwitch!: () => void
      const switchPromise = new Promise<void>(resolve => {
        resolveSwitch = resolve
      })
      act(() => {
        beginSessionMemorySwitch('s_gate_1', switchPromise)
      })

      const metalSendBtn = trailing.querySelector('[data-apsis-metal-send="true"] button')
      expect(metalSendBtn).not.toBeNull()
      expect(metalSendBtn!.getAttribute('aria-busy')).toBe('true')

      const enterEvt = createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      act(() => {
        editor.dispatchEvent(enterEvt)
      })
      expect(enterEvt.defaultPrevented).toBe(true)
      expect(primarySendBtn.clickCount).toBe(0)

      // Once set_session_mode resolves with no error, queued send fires exactly once
      await act(async () => {
        resolveSwitch()
        await switchPromise
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(primarySendBtn.clickCount).toBe(1)

      // 2. When switch fails (e.g. 409 lock), clicking ApsisMetalSend must NOT dispatch under wrong mode
      let resolveFailedSwitch!: () => void
      const failingRun = new Promise<void>(resolve => {
        resolveFailedSwitch = resolve
      }).then(() => {
        setSessionMemoryError('s_gate_1', {
          code: 'APSIS_MEMORY_SESSION_MODE_LOCKED',
          messageKey: 'chat.memory.switchLockedError',
        })
      })
      act(() => {
        beginSessionMemorySwitch('s_gate_1', failingRun)
      })
      act(() => {
        metalSendBtn!.click()
      })
      expect(primarySendBtn.clickCount).toBe(1)

      await act(async () => {
        resolveFailedSwitch()
        await failingRun
        await Promise.resolve()
        await Promise.resolve()
      })
      // Still 1 — send was aborted because memory switch failed!
      expect(primarySendBtn.clickCount).toBe(1)
      expect(getSessionMemoryError('s_gate_1')?.code).toBe('APSIS_MEMORY_SESSION_MODE_LOCKED')

      act(() => {
        root.unmount()
      })
      resetSessionMemorySyncForTest()
    })
  })

  it('Finding #2 (re-check): passes Enter through open slash-command overlay and aborts stale delayed send if draft changes or button flips to Stop', async () => {
    resetSessionMemorySyncForTest()
    await withMinimalDom(async ({ doc }) => {
      const card = doc.createElement('div')
      card.setAttribute('data-composer-card', '')
      doc.body.appendChild(card)

      const overlay = doc.createElement('div')
      overlay.setAttribute('data-composer-overlay', '')
      card.appendChild(overlay)

      const editor = doc.createElement('div')
      editor.setAttribute('contenteditable', 'true')
      card.appendChild(editor)

      const row = doc.createElement('div')
      const trailing = doc.createElement('div')
      const inputRight = doc.createElement('div')
      inputRight.setAttribute('data-slot', 'conversation.input.right')
      const primarySendBtn = doc.createElement('button')
      primarySendBtn.type = 'button'
      primarySendBtn.setAttribute('aria-busy', 'false')
      trailing.appendChild(inputRight)
      trailing.appendChild(primarySendBtn)
      row.appendChild(trailing)
      card.appendChild(row)

      // Mutable stores so we can change draft A -> B and running false -> true mid-wait
      let sessionState = { running: false, blank: true }
      let inputState: { draft: string; attachmentIds: readonly string[]; phase: string } = {
        draft: 'draft A',
        attachmentIds: [],
        phase: 'plain',
      }
      const sessionListeners = new Set<() => void>()
      const inputListeners = new Set<() => void>()
      const useLiveSession = <R,>(sel: (s: typeof sessionState | undefined) => R): R => {
        const snap = useSyncExternalStore(
          cb => {
            sessionListeners.add(cb)
            return () => sessionListeners.delete(cb)
          },
          () => sessionState,
          () => sessionState,
        )
        return sel(snap)
      }
      const useLiveInput = <R,>(sel: (s: typeof inputState | undefined) => R): R => {
        const snap = useSyncExternalStore(
          cb => {
            inputListeners.add(cb)
            return () => inputListeners.delete(cb)
          },
          () => inputState,
          () => inputState,
        )
        return sel(snap)
      }

      const ComposerFxBridge = createApsisComposerFxBridge(() => tZh)
      const root = createRoot(inputRight as unknown as Element)

      act(() => {
        root.render(
          createElement(ComposerFxBridge, {
            sessionId: 's_gate_edge',
            useSession: useLiveSession,
            useInput: useLiveInput,
          }),
        )
      })

      // (i) Open slash-command overlay `[data-composer-overlay] [role="listbox"]` -> Enter MUST NOT be hijacked
      const listbox = doc.createElement('div')
      listbox.setAttribute('role', 'listbox')
      overlay.appendChild(listbox)

      let resolveOverlaySwitch!: () => void
      const overlaySwitch = new Promise<void>(resolve => {
        resolveOverlaySwitch = resolve
      })
      act(() => {
        beginSessionMemorySwitch('s_gate_edge', overlaySwitch)
      })

      const slashEnter = createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      act(() => {
        editor.dispatchEvent(slashEnter)
      })
      expect(slashEnter.defaultPrevented).toBe(false)

      await act(async () => {
        resolveOverlaySwitch()
        await overlaySwitch
        await Promise.resolve()
      })
      expect(primarySendBtn.clickCount).toBe(0)
      listbox.remove()

      // (ii) Draft replaced A -> B during wait -> delayed send MUST abort cleanly
      let resolveDraftSwitch!: () => void
      const draftSwitch = new Promise<void>(resolve => {
        resolveDraftSwitch = resolve
      })
      act(() => {
        beginSessionMemorySwitch('s_gate_edge', draftSwitch)
      })
      const enterA = createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      act(() => {
        editor.dispatchEvent(enterA)
      })
      expect(enterA.defaultPrevented).toBe(true)

      // User replaces draft A -> B before memory switch finishes
      act(() => {
        inputState = { draft: 'draft B', attachmentIds: [], phase: 'plain' }
        for (const cb of sessionListeners) cb()
        for (const cb of inputListeners) cb()
      })

      await act(async () => {
        resolveDraftSwitch()
        await draftSwitch
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(primarySendBtn.clickCount).toBe(0)

      // (iii) Primary button flips to 'stop' during wait -> delayed click MUST NOT click Stop!
      let resolveStopSwitch!: () => void
      const stopSwitch = new Promise<void>(resolve => {
        resolveStopSwitch = resolve
      })
      act(() => {
        beginSessionMemorySwitch('s_gate_edge', stopSwitch)
      })
      const metalSendBtn = trailing.querySelector('[data-apsis-metal-send="true"] button')
      expect(metalSendBtn).not.toBeNull()
      act(() => {
        metalSendBtn!.click()
      })

      // Session flips to running + native button switches to Stop (<rect>) before switch resolves
      const stopRect = doc.createElement('rect')
      primarySendBtn.appendChild(stopRect)
      act(() => {
        sessionState = { running: true, blank: false }
        inputState = { draft: '', attachmentIds: [], phase: 'plain' }
        for (const cb of sessionListeners) cb()
        for (const cb of inputListeners) cb()
      })

      await act(async () => {
        resolveStopSwitch()
        await stopSwitch
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(primarySendBtn.clickCount).toBe(0)

      act(() => {
        root.unmount()
      })
      resetSessionMemorySyncForTest()
    })
  })

  it('Finding #2b: persists HTTP 409 memory lock error in ApsisHeaderMemoryControl after ApsisHeroMemoryQuickRow unmounts', async () => {
    resetSessionMemorySyncForTest()
    await withMinimalDom(async ({ doc }) => {
      let rejectSetMode!: (err: unknown) => void
      const setSessionMode = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSetMode = reject
          }),
      )
      const memoryClient: ApsisMemoryClientLike = {
        store: createStaticStore({ sessionModes: { race409: 'write' } }),
        setSessionMode,
        refresh: vi.fn(async () => {}),
      }
      const hooks = createApsisStoreHooks({ memory: memoryClient })
      const deps = { hooks, getClients: () => ({ memory: memoryClient }), resolveT: () => tZh }
      const HeaderMemorySlot = createApsisHeaderMemorySlot(deps)
      const HeroMemoryHarness = ({ sessionId, useSession }: { readonly sessionId: string; readonly useSession: typeof useBlankSession }) => {
        const blank = Boolean(useSession(s => s?.blank))
        const controller = useSessionMemoryController({
          sessionId,
          sessionBlank: blank,
          agentLocked: false,
          hooks: deps.hooks,
          getClients: deps.getClients,
          t: tZh,
        })
        return createElement(ApsisHeroMemoryQuickRow, {
          memory: controller.memory,
          pending: controller.pending,
          errorMessage: controller.errorMessage,
          onDismissError: controller.clearError,
          onSelectMode: controller.selectMode,
          t: tZh,
        })
      }

      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)
      const useBlankSession = makeRealSelectorHook({ blank: true, running: false })
      const useStartedSession = makeRealSelectorHook({ blank: false, running: true })

      // Mount both Hero and Header while session is blank
      act(() => {
        root.render(
          createElement(
            'div',
            null,
            createElement(HeaderMemorySlot, { sessionId: 's_race409', useSession: useBlankSession }),
            createElement(HeroMemoryHarness, { sessionId: 's_race409', useSession: useBlankSession }),
          ),
        )
      })

      // Click Incognito on Hero -> starts in-flight setSessionMode
      const incognitoRadio = container.querySelector('button[data-mode="incognito"]')
      expect(incognitoRadio).not.toBeNull()
      act(() => {
        incognitoRadio!.click()
      })
      expect(setSessionMode).toHaveBeenCalledWith('s_race409', 'incognito')

      // Unmount Hero (session.blank flips to false as first turn begins) BEFORE 409 returns
      act(() => {
        root.render(
          createElement(
            'div',
            null,
            createElement(HeaderMemorySlot, {
              sessionId: 's_race409',
              useSession: useStartedSession,
            }),
          ),
        )
      })
      expect(container.querySelector('[data-apsis-hero-memory="true"]')).toBeNull()

      // Reject with HTTP 409 APSIS_MEMORY_SESSION_MODE_LOCKED
      await act(async () => {
        rejectSetMode({ status: 409, code: 'APSIS_MEMORY_SESSION_MODE_LOCKED' })
        await Promise.resolve()
        await Promise.resolve()
      })

      // Header must display the persisted 409 error notice even with popover closed!
      const headerError = container.querySelector('[data-apsis-memory-error="true"]')
      expect(headerError).not.toBeNull()
      expect(headerError!.textContent).toContain(tZh('chat.memory.switchLockedError'))

      // Clicking dismiss button clears the persisted error cleanly
      const dismissBtn = headerError!.querySelector('button')
      expect(dismissBtn).not.toBeNull()
      act(() => {
        dismissBtn!.click()
      })
      expect(container.querySelector('[data-apsis-memory-error="true"]')).toBeNull()
      expect(getSessionMemoryError('s_race409')).toBeNull()

      act(() => {
        root.unmount()
      })
      resetSessionMemorySyncForTest()
    })
  })

  it('Finding #7: restores native <input type="file"> accept cleanly on cancel (without window blur), subsequent file pick, and unmount', () => {
    withMinimalDom(({ doc }) => {
      const card = doc.createElement('div')
      card.setAttribute('data-composer-card', '')
      doc.body.appendChild(card)

      const fileInput = doc.createElement('input')
      fileInput.type = 'file'
      card.appendChild(fileInput)

      const leftSlot = doc.createElement('div')
      leftSlot.setAttribute('data-slot', 'conversation.input.left')
      card.appendChild(leftSlot)

      const InputAttachSlot = createApsisInputAttachSlot(() => tZh)
      const root = createRoot(leftSlot as unknown as Element)

      act(() => {
        root.render(createElement(InputAttachSlot, { sessionId: 's_attach_accept' }))
      })

      const openAndPick = (label: string) => {
        const trigger = leftSlot.querySelector('button[aria-haspopup="menu"]')
        expect(trigger).not.toBeNull()
        act(() => {
          trigger!.click()
        })
        const items = leftSlot.querySelectorAll('button[role="menuitem"]')
        const target = items.find(btn => (btn.textContent ?? '').includes(label))
        expect(target).toBeDefined()
        act(() => {
          target!.click()
        })
      }

      // 1. Open image picker -> sets accept="image/*" -> user cancels via native cancel event (no window blur!)
      openAndPick(tZh('chat.composer.attach.uploadImage'))
      expect(fileInput.getAttribute('accept')).toBe('image/*')
      act(() => {
        fileInput.dispatchEvent(createFakeEvent('cancel', { bubbles: false }))
      })
      expect(fileInput.getAttribute('accept')).toBeNull()

      // 2. Open image picker -> silent cancel (neither cancel nor focus fires) -> open regular file picker
      openAndPick(tZh('chat.composer.attach.uploadImage'))
      expect(fileInput.getAttribute('accept')).toBe('image/*')
      let acceptSeenOnFileClick: string | null = 'UNSET'
      fileInput.addEventListener('click', () => {
        acceptSeenOnFileClick = fileInput.getAttribute('accept')
      })
      openAndPick(tZh('chat.composer.attach.uploadFile'))
      expect(acceptSeenOnFileClick).toBeNull()
      expect(fileInput.getAttribute('accept')).toBeNull()

      // 3. Preserve non-null original accept across back-to-back image picks and unmount
      fileInput.setAttribute('accept', '.md,.txt')
      openAndPick(tZh('chat.composer.attach.uploadImage'))
      expect(fileInput.getAttribute('accept')).toBe('image/*')
      openAndPick(tZh('chat.composer.attach.uploadImage'))
      expect(fileInput.getAttribute('accept')).toBe('image/*')

      act(() => {
        root.unmount()
      })
      expect(fileInput.getAttribute('accept')).toBe('.md,.txt')
    })
  })

  it('Finding #8: keeps dsh.conversation.contentWidth seeded past microtasks during pointerdown and clears on pointerup/pointercancel only if drag did not commit', async () => {
    await withMinimalDom(async ({ doc, win }) => {
      const storeMap = new Map<string, string>()
      const mockStorage = {
        getItem: (k: string) => storeMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storeMap.set(k, v)
        },
        removeItem: (k: string) => {
          storeMap.delete(k)
        },
      }

      const shell = doc.createElement('div')
      shell.setAttribute('data-apsis-root-shell', 'true')
      const content = doc.createElement('div')
      content.setAttribute('data-conversation-content', '')
      const flow = doc.createElement('div')
      flow.setAttribute('data-chat-flow', '')
      flow.rectWidth = 704
      const handle = doc.createElement('div')
      handle.setAttribute('data-width-handle', 'right')
      content.appendChild(flow)
      content.appendChild(handle)
      shell.appendChild(content)
      doc.body.appendChild(shell)

      const dispose = installWidthHandleSeedBridge(
        doc as unknown as Pick<Document, 'addEventListener' | 'removeEventListener'> & {
          readonly defaultView?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null
        },
        mockStorage,
        win as unknown as Pick<Window, 'addEventListener' | 'removeEventListener'>,
      )

      const flushMacrotask = () => new Promise<void>(resolve => setTimeout(resolve, 0))

      // 1. Capture pointerdown seeds 704 and MUST survive microtask checkpoints (Chromium dispatches
      //    microtasks between document capture and React's #root bubble onPointerDown -> onStart()!)
      let widthSeenByOnStart: string | null = null
      handle.addEventListener('pointerdown', () => {
        widthSeenByOnStart = mockStorage.getItem(DSH_CONTENT_WIDTH_STORAGE_KEY)
      })

      handle.dispatchEvent(createFakeEvent('pointerdown', { button: 0, bubbles: true }))
      expect(widthSeenByOnStart).toBe('704')
      await Promise.resolve()
      await Promise.resolve()
      expect(mockStorage.getItem(DSH_CONTENT_WIDTH_STORAGE_KEY)).toBe('704')

      // Press-without-drag: pointerup with no onCommit clears the temporary seed after setTimeout(0)
      shell.style.setProperty('--dsh-chat-user-width', '704px')
      win.dispatchEvent(createFakeEvent('pointerup', { bubbles: true }))
      await flushMacrotask()
      expect(mockStorage.getItem(DSH_CONTENT_WIDTH_STORAGE_KEY)).toBeNull()
      expect(shell.style.getPropertyValue('--dsh-chat-user-width')).toBe('')

      // 2. Real drag: WidthHandle onCommit writes '760' during pointerup -> MUST be preserved!
      handle.dispatchEvent(createFakeEvent('pointerdown', { button: 0, bubbles: true }))
      expect(mockStorage.getItem(DSH_CONTENT_WIDTH_STORAGE_KEY)).toBe('704')
      // Simulate React onPointerUp -> onCommit(760) running before window bubble pointerup
      mockStorage.setItem(DSH_CONTENT_WIDTH_STORAGE_KEY, '760')
      win.dispatchEvent(createFakeEvent('pointerup', { bubbles: true }))
      await flushMacrotask()
      expect(mockStorage.getItem(DSH_CONTENT_WIDTH_STORAGE_KEY)).toBe('760')

      // 3. Existing saved user preference ('760') must NEVER be overwritten or cleared on next press
      widthSeenByOnStart = null
      handle.dispatchEvent(createFakeEvent('pointerdown', { button: 0, bubbles: true }))
      expect(widthSeenByOnStart).toBe('760')
      win.dispatchEvent(createFakeEvent('pointercancel', { bubbles: true }))
      await flushMacrotask()
      expect(mockStorage.getItem(DSH_CONTENT_WIDTH_STORAGE_KEY)).toBe('760')

      // 4. Cancelled first drag clears temporary seed cleanly
      mockStorage.removeItem(DSH_CONTENT_WIDTH_STORAGE_KEY)
      handle.dispatchEvent(createFakeEvent('pointerdown', { button: 0, bubbles: true }))
      expect(mockStorage.getItem(DSH_CONTENT_WIDTH_STORAGE_KEY)).toBe('704')
      win.dispatchEvent(createFakeEvent('pointercancel', { bubbles: true }))
      await flushMacrotask()
      expect(mockStorage.getItem(DSH_CONTENT_WIDTH_STORAGE_KEY)).toBeNull()

      // 5. After dispose(), zero listener residue
      dispose()
      widthSeenByOnStart = null
      handle.dispatchEvent(createFakeEvent('pointerdown', { button: 0, bubbles: true }))
      expect(widthSeenByOnStart).toBeNull()
      expect(mockStorage.getItem(DSH_CONTENT_WIDTH_STORAGE_KEY)).toBeNull()
    })
  })

  it('supports inline 2-click confirm forget per recalled memory item with session write gates, expectedText guard, cross-agent isolation, remount persistence, and suppresses memory-recall-redacted (M3)', async () => {
    clearForgottenRecallUiCacheForTest()
    const calls: Array<{ itemId: string; opts?: Record<string, unknown> }> = []
    let nextResultMode: 'ok' | 'fail' | 'mismatch' | 'not_found' = 'ok'
    let pendingDeferred: { resolve: (v: unknown) => void } | null = null
    let holdNextCall = false

    const memorySnapshot = {
      enabled: true,
      defaultSessionMemoryMode: 'write' as const,
      sessionModes: {
        s_write_1: 'write' as const,
        s_readonly_1: 'readonly' as const,
        s_incognito_1: 'incognito' as const,
      },
      sessionModeReasons: {
        s_readonly_1: 'fork_readonly' as const,
      },
      pendingDeleteSessionIds: ['s_pending_del_1'],
      agents: {},
    }
    const mockMemoryClient = {
      store: {
        getSnapshot: () => memorySnapshot,
        subscribe: () => () => {},
      },
      forgetItem: vi.fn(async (itemId: string, opts?: Record<string, unknown>) => {
        calls.push({ itemId, opts })
        if (holdNextCall) {
          holdNextCall = false
          return await new Promise(resolve => {
            pendingDeferred = { resolve }
          })
        }
        const mode = nextResultMode
        nextResultMode = 'ok'
        if (mode === 'fail') {
          throw new Error('Disk temporarily busy')
        }
        if (mode === 'mismatch') {
          throw Object.assign(new Error('edited'), {
            code: 'APSIS_MEMORY_FORGET_TEXT_MISMATCH',
            statusCode: 409,
          })
        }
        if (mode === 'not_found') {
          return { found: false, itemId, agentId: String(opts?.agentId ?? '') }
        }
        return { found: true, itemId, agentId: String(opts?.agentId ?? '') }
      }),
    }

    const hooks = createApsisStoreHooks({ memory: mockMemoryClient })
    const ContextSlot = createApsisContextNodeSlot(() => tZh, {
      getMemoryClient: () => mockMemoryClient,
      hooks,
    })

    // 1. `apsis:memory-recall-redacted` MUST stay completely silent
    const redactedHtml = renderToStaticMarkup(
      createElement(ContextSlot, {
        sessionId: 's_write_1',
        node: {
          kind: 'context',
          data: {
            source: { kind: 'apsis:memory-recall-redacted' },
            content: [],
          },
        },
      }),
    )
    expect(redactedHtml).toBe('')

    const makeRecallNode = (agentId: string, itemId = 'm_agent_01', category = 'facts_and_prefs') => ({
      kind: 'context' as const,
      data: {
        source: {
          kind: 'apsis:memory-recall',
          form: 'recall',
          agentId,
          itemIds: [itemId, 'm_shared_02'],
          items: [
            {
              itemId,
              sinceDate: '2026-12-12',
              sourceKind: 'session',
              category,
            },
            {
              itemId: 'm_shared_02',
              sinceDate: '2026-12-12',
              sourceKind: 'manual',
              category: 'shared_facts',
            },
          ],
          references: [
            {
              label: 'Long-Term Memory (2)',
              retainedMessages: 2,
              omittedMessages: 0,
              truncated: false,
            },
          ],
        },
        content: [
          {
            type: 'text',
            text: `- [${itemId} · since:2026-12-12] 晚上画画改喝冰无糖冷萃拿铁。\n- [m_shared_02 · shared · since:2026-12-12] Apsis 使用 Node 24 与 pnpm。`,
          },
        ],
      },
    })

    // A mixed recall card must stop exposing its journal row on incognito or hot disable.
    const renderMixed = (sessionId: string) => renderToStaticMarkup(createElement(ContextSlot, {
      sessionId, node: makeRecallNode('test-agent', 'j_20261212_12345678901234567890', 'journal'),
    }))
    expect(renderMixed('s_write_1')).toContain('data-recall-count="2"')
    expect(renderMixed('s_incognito_1')).toContain('data-recall-count="1"')
    memorySnapshot.enabled = false
    expect(renderMixed('s_write_1')).toContain('data-recall-count="1"')
    memorySnapshot.enabled = true

    // 2. Interactive checks across P1-01, P1-02, P2-01..04
    await withMinimalDom(async ({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const clickEl = (el: ReturnType<typeof container.querySelector>): void => {
        expect(el).not.toBeNull()
        el!.dispatchEvent(createFakeEvent('click', { bubbles: true }))
      }

      try {
        // P1-01: readonly, incognito, pendingDelete, and missing sessionId MUST hide forget buttons!
        for (const blockedSessionId of ['s_readonly_1', 's_incognito_1', 's_pending_del_1', undefined]) {
          act(() => {
            root.render(
              createElement(ContextSlot, {
                sessionId: blockedSessionId,
                node: makeRecallNode('linyu'),
              }),
            )
          })
          const hdr = container.querySelector('button[aria-expanded]')
          if (hdr?.getAttribute('aria-expanded') !== 'true') {
            act(() => clickEl(hdr))
          }
          expect(
            container.querySelector('button[data-recall-forget-btn]'),
            `sessionId=${String(blockedSessionId)} must not expose forget button`,
          ).toBeNull()
        }

        // P2-02: missing agentId or unknown/fallback category MUST disable destructive forget!
        act(() => {
          root.render(
            createElement(ContextSlot, {
              sessionId: 's_write_1',
              node: makeRecallNode('', 'm_missing_agent', 'facts_and_prefs'),
            }),
          )
        })
        expect(container.querySelector('button[data-recall-forget-btn]')).toBeNull()

        act(() => {
          root.render(
            createElement(ContextSlot, {
              sessionId: 's_write_1',
              node: makeRecallNode('linyu', 'm_bad_cat', 'unknown_legacy_category'),
            }),
          )
        })
        expect(container.querySelector('button[data-recall-forget-btn="m_bad_cat"]')).toBeNull()
        expect(container.querySelector('button[data-recall-forget-btn="m_shared_02"]')).not.toBeNull()

        // Normal writable session with valid provenance
        const linyuNode = makeRecallNode('linyu')
        act(() => {
          root.render(createElement(ContextSlot, { sessionId: 's_write_1', node: linyuNode }))
        })
        expect(container.textContent).toContain('召回了 2 条记忆')

        // Click forget -> confirm + cancel appear without calling backend yet
        act(() => {
          clickEl(container.querySelector('button[data-recall-forget-btn="m_agent_01"]'))
        })
        expect(calls).toHaveLength(0)
        act(() => {
          clickEl(container.querySelector('button[data-recall-forget-cancel="m_agent_01"]'))
        })
        expect(calls).toHaveLength(0)

        // P1-02: 409 text mismatch surfaces localized conflict alert & does NOT mark forgotten
        nextResultMode = 'mismatch'
        act(() => {
          clickEl(container.querySelector('button[data-recall-forget-btn="m_agent_01"]'))
        })
        await act(async () => {
          clickEl(container.querySelector('button[data-recall-forget-confirm="m_agent_01"]'))
          await Promise.resolve()
        })
        expect(calls[0]).toEqual({
          itemId: 'm_agent_01',
          opts: {
            agentId: 'linyu',
            scope: 'agent',
            sessionId: 's_write_1',
            expectedText: '晚上画画改喝冰无糖冷萃拿铁。',
          },
        })
        expect(
          container.querySelector('[data-recall-forget-error="m_agent_01"]')?.textContent,
        ).toContain('该记忆内容已被修改')
        expect(container.querySelector('[data-recall-item-forgotten="true"]')).toBeNull()

        // Generic backend failure surfaces error and allows retry
        nextResultMode = 'fail'
        act(() => {
          clickEl(container.querySelector('button[data-recall-forget-btn="m_agent_01"]'))
        })
        await act(async () => {
          clickEl(container.querySelector('button[data-recall-forget-confirm="m_agent_01"]'))
          await Promise.resolve()
        })
        expect(
          container.querySelector('[data-recall-forget-error="m_agent_01"]')?.textContent,
        ).toContain('Disk temporarily busy')

        // P2-03: pending async forget for `linyu` MUST NOT leak onto `guzhou` when component re-renders with same itemId!
        holdNextCall = true
        act(() => {
          clickEl(container.querySelector('button[data-recall-forget-btn="m_agent_01"]'))
        })
        act(() => {
          clickEl(container.querySelector('button[data-recall-forget-confirm="m_agent_01"]'))
        })
        // Switch component to another agent with the same itemId while linyu's forget is still in flight
        act(() => {
          root.render(
            createElement(ContextSlot, {
              sessionId: 's_write_1',
              node: makeRecallNode('guzhou', 'm_agent_01'),
            }),
          )
        })
        await act(async () => {
          pendingDeferred?.resolve({ found: true, itemId: 'm_agent_01', agentId: 'linyu' })
          await Promise.resolve()
        })
        // guzhou's m_agent_01 MUST remain active & unforgiven!
        expect(container.querySelector('button[data-recall-forget-btn="m_agent_01"]')).not.toBeNull()

        // Switch back to linyu + unmount/remount (`P2-04`): linyu's m_agent_01 MUST stay forgotten across remount!
        act(() => {
          root.unmount()
        })
        const root2 = createRoot(container as unknown as Element)
        try {
          act(() => {
            root2.render(createElement(ContextSlot, { sessionId: 's_write_1', node: linyuNode }))
          })
          act(() => {
            clickEl(container.querySelector('button[aria-expanded]'))
          })
          expect(container.querySelector('[data-recall-item-forgotten="true"]')?.textContent).toContain(
            '已遗忘，后续不再召回',
          )
          expect(container.textContent).toContain('召回了 1 条记忆')

          // P2-01: `found: false` renders distinct "not found" state (not falsely labeled as newly deleted)
          nextResultMode = 'not_found'
          act(() => {
            clickEl(container.querySelector('button[data-recall-forget-btn="m_shared_02"]'))
          })
          await act(async () => {
            clickEl(container.querySelector('button[data-recall-forget-confirm="m_shared_02"]'))
            await Promise.resolve()
          })
          expect(container.querySelector('[data-recall-item-not-found="true"]')?.textContent).toContain(
            '该记忆已不存在或已被移除',
          )
          expect(container.textContent).toContain('已遗忘本条召回的记忆')
        } finally {
          act(() => {
            root2.unmount()
          })
        }
      } finally {
        clearForgottenRecallUiCacheForTest()
      }
    })
  })
})
