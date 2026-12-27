import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { DesktopUpdateBridge, DesktopUpdateState, DesktopUpdateStatus } from '../src/desktop-updates.js'
import { createShellTranslator } from '../src/client/i18n.js'
import { AppUpdatesCard } from '../src/client/settings/components/AppUpdatesCard.js'
import { createUpdateStore, showUpdateButton, updateAction } from '../src/client/updates/desktop-updates.js'
import { UpdateNotes, UpdateRailButton, updateBottomLimit } from '../src/client/updates/UpdateRailButton.js'

const zh = createShellTranslator('zh')
const en = createShellTranslator('en')

function fixture(status: DesktopUpdateStatus) {
  const state: DesktopUpdateState = {
    currentVersion: '0.1.0',
    autoCheck: status !== 'disabled',
    source: 'auto',
    status,
    version: '0.2.0',
    percent: 67,
  }
  const bridge: DesktopUpdateBridge = {
    getUpdateState: vi.fn(async () => state),
    checkForUpdates: vi.fn(async () => state),
    setAutoCheckUpdates: vi.fn(async () => state),
    setUpdateSource: vi.fn(async () => state),
    restartAndInstallUpdate: vi.fn(async () => state),
    openUpdateDownload: vi.fn(async () => true),
    onUpdateState: vi.fn(() => () => {}),
  }
  return { bridge, state }
}

describe('shared desktop status subscription', () => {
  it('subscribes once across rail and settings and ignores stale queries after a push or unmount', async () => {
    const { bridge, state } = fixture('ready')
    const off = vi.fn()
    let receive!: (next: DesktopUpdateState) => void
    bridge.onUpdateState = vi.fn(listener => {
      receive = listener
      return off
    })
    const store = createUpdateStore(bridge)
    expect(store.snapshot()).toBeUndefined()
    const notify = vi.fn()
    const first = store.subscribe(notify)
    const second = store.subscribe(vi.fn())
    receive({ ...state, status: 'installing' })
    await Promise.resolve()
    expect(store.snapshot()?.state.status).toBe('installing')
    expect(notify).toHaveBeenCalledOnce()
    expect(bridge.getUpdateState).toHaveBeenCalledOnce()
    first()
    expect(off).not.toHaveBeenCalled()
    second()
    expect(off).toHaveBeenCalledOnce()
    receive(state)
    expect(store.snapshot()).toBeUndefined()
  })
})

describe('edge update button', () => {
  it.each(['idle', 'disabled', 'check-error', 'up-to-date', 'checking', 'downloading', 'verifying'] as const)(
    'occupies no rail space while %s', status => {
      expect(showUpdateButton(fixture(status).state)).toBe(false)
      expect(showUpdateButton()).toBe(false)
    },
  )

  it.each([
    ['ready', '新版本 0.2.0 已就绪', '新版本已就绪 · 重启更新', 'Update 0.2.0 ready'],
    ['manual-download', '发现新版本 0.2.0', '发现新版本 · 前往下载', 'Update 0.2.0 available'],
    ['installing', '正在准备更新…', '正在准备更新…', 'Preparing update…'],
    ['install-error', '更新未能启动，请重试或前往发布页下载。', '前往发布页', 'Open releases'],
  ] as const)('displays the approved copy for %s', (status, label, copy, english) => {
    const updates = fixture(status)
    expect(showUpdateButton(updates.state)).toBe(true)
    const render = (t: typeof zh) => renderToStaticMarkup(createElement(UpdateRailButton, {
      t, updates, activeId: 'home', buttonClass: 'rail', buttonRef: null, onOpen: vi.fn(),
    }))
    const html = render(zh)
    expect(html).toContain('aria-label="' + label + '"')
    expect(html).toContain(copy)
    expect(render(en)).toContain(english)
    expect(html).not.toContain('role="alert"')
    if (status === 'install-error') {
      expect(html).toContain('重试')
      expect(html).toContain('稍后')
    }
  })

  it('renders capped release notes as literal text and falls back when empty', () => {
    const notes = ['- <img alt=note>', '* [text](https://example.org)', ...Array(10).fill('A'.repeat(400))].join('\n')
    const html = renderToStaticMarkup(createElement(UpdateNotes, { t: zh, notes }))
    expect(html).not.toMatch(/<img|<a\s/)
    expect(html).toContain('&lt;img alt=note&gt;')
    expect(html.match(/<li>/g)).toHaveLength(6)
    expect(html).not.toContain('A'.repeat(321))
    expect(renderToStaticMarkup(createElement(UpdateNotes, { t: en }))).toContain('Includes improvements and bug fixes.')
    expect(renderToStaticMarkup(createElement(UpdateNotes, { t: zh, notes: '  ' }))).toContain('包含体验优化与问题修复。')
  })

  it('clears the atlas HUD and input but ignores an input outside the popup width', () => {
    const panel = { left: 80, right: 380 }
    const hud = { left: 86, right: 240, top: 560, height: 45, width: 154 } as DOMRect
    const input = { ...hud, top: 490, left: 340, right: 950 }
    expect(updateBottomLimit(panel, [hud, input], 620, 16)).toBe(474)
    expect(updateBottomLimit(panel, [hud, { ...input, left: 400 }], 620, 16)).toBe(544)
    expect(updateBottomLimit(panel, [], 620, 16)).toBe(604)
  })
})

describe('system update settings', () => {
  it('omits the card without a desktop version and never assumes idle means up to date', () => {
    expect(renderToStaticMarkup(createElement(AppUpdatesCard, { t: zh }))).toBe('')
    const html = renderToStaticMarkup(createElement(AppUpdatesCard, { t: zh, updates: fixture('idle') }))
    expect(html).toContain('应用更新')
    expect(html).toContain('当前版本')
    expect(html).toContain('>v0.1.0</span>')
    expect(html).toContain('自动检查更新')
    expect(html).toContain('更新源')
    expect(html).toContain('自动')
    expect(html).toContain('国内镜像')
    expect(html).toContain('GitHub')
    expect(html).toContain('检查更新')
    expect(html).not.toContain('已是最新版本')
  })

  it('renders localized update source labels and reflects the active selection', () => {
    const updates = fixture('idle')
    const mirrorUpdates = {
      ...updates,
      state: { ...updates.state, source: 'mirror' as const },
    }
    const zhHtml = renderToStaticMarkup(createElement(AppUpdatesCard, { t: zh, updates: mirrorUpdates }))
    expect(zhHtml).toContain('data-testid="settings-update-source"')
    expect(zhHtml).toContain('data-segment-value="mirror"')
    expect(zhHtml).toContain('aria-checked="true" data-segment-value="mirror"')
    const enHtml = renderToStaticMarkup(createElement(AppUpdatesCard, { t: en, updates: mirrorUpdates }))
    expect(enHtml).toContain('Update source')
    expect(enHtml).toContain('Auto')
    expect(enHtml).toContain('Mirror')
    expect(enHtml).toContain('GitHub')
  })

  it.each(['v0.1.0', 'V0.1.0', '0.1.0'])('keeps a single version prefix for %s', currentVersion => {
    const updates = fixture('idle')
    const html = renderToStaticMarkup(createElement(AppUpdatesCard, {
      t: en,
      updates: { ...updates, state: { ...updates.state, currentVersion } },
    }))
    expect(html).toContain('>v0.1.0</span>')
  })

  it.each([
    ['checking', '正在检查更新…'], ['up-to-date', '已是最新版本'], ['downloading', '正在下载 0.2.0（67%）'],
    ['verifying', '正在校验安装包…'], ['ready', '新版本 0.2.0 已就绪'], ['manual-download', '发现新版本 0.2.0'],
    ['check-error', '检查更新失败'], ['disabled', '当前运行模式未启用自动更新'],
  ] as const)('reports %s in settings', (status, label) => {
    const html = renderToStaticMarkup(createElement(AppUpdatesCard, { t: zh, updates: fixture(status) }))
    expect(html).toContain(label)
    if (status === 'disabled') expect(html).not.toContain('settings-update-action')
  })

  it.each([
    ['idle', 'Check now', 'checkForUpdates'], ['check-error', 'Retry', 'checkForUpdates'],
    ['ready', 'Restart to update', 'restartAndInstallUpdate'], ['install-error', 'Retry', 'restartAndInstallUpdate'],
    ['manual-download', 'Download update', 'openUpdateDownload'],
  ] as const)('dispatches the correct action for %s', async (status, label, method) => {
    const updates = fixture(status)
    const action = updateAction(updates, en)
    expect(action?.label).toBe(label)
    await action?.run()
    expect(updates.bridge[method]).toHaveBeenCalledOnce()
  })
})
