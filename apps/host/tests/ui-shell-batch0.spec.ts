/// <reference lib="dom" />
import { once } from 'node:events'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { json as readJson } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootApsisHost } from '../src/index.js'

function resolveChromiumExecutablePath(): string | undefined {
  const envPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  if (envPath && existsSync(envPath)) return envPath

  try {
    const defaultPath = chromium.executablePath()
    if (defaultPath && existsSync(defaultPath)) return undefined
  } catch {
    // Fall back to scanning installed Playwright cache below
  }

  const cacheDir =
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
    (process.platform === 'win32'
      ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright')
      : process.platform === 'darwin'
        ? join(homedir(), 'Library', 'Caches', 'ms-playwright')
        : join(homedir(), '.cache', 'ms-playwright'))

  if (!existsSync(cacheDir)) return undefined

  const dirs = readdirSync(cacheDir)
    .filter(name => /^chromium(?:_headless_shell)?-\d+$/.test(name))
    .sort((a, b) => {
      // Prefer full `chromium-*` over `chromium_headless_shell-*`, newest revision first
      const aFull = a.startsWith('chromium-') ? 1 : 0
      const bFull = b.startsWith('chromium-') ? 1 : 0
      if (aFull !== bFull) return bFull - aFull
      const aRev = Number.parseInt(a.split('-').pop() ?? '0', 10)
      const bRev = Number.parseInt(b.split('-').pop() ?? '0', 10)
      return bRev - aRev
    })

  const relCandidates =
    process.platform === 'win32'
      ? [
          join('chrome-win64', 'chrome.exe'),
          join('chrome-win', 'chrome.exe'),
          join('chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
        ]
      : process.platform === 'darwin'
        ? [
            join('chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
            join('chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
            join('chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
            join('chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
          ]
        : [
            join('chrome-linux64', 'chrome'),
            join('chrome-linux', 'chrome'),
            join('chrome-headless-shell-linux64', 'chrome-headless-shell'),
          ]

  for (const dir of dirs) {
    for (const rel of relCandidates) {
      const candidate = join(cacheDir, dir, rel)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

const CRASHING_PLUGIN_ENTRY = fileURLToPath(
  new URL('./fixtures/crashing-slot-plugin/index.mjs', import.meta.url),
)

const COMPOSER_SELECTOR = 'textarea, [contenteditable="true"]'
const APSIS_ROOT_SELECTOR = '[data-apsis-root-shell="active"]'

interface DomResidueSnapshot {
  readonly htmlAttrs: ReadonlyArray<readonly [string, string]>
  readonly htmlStyleKeys: readonly string[]
  readonly bodyAttrs: ReadonlyArray<readonly [string, string]>
  readonly bodyStyleKeys: readonly string[]
  readonly apsisStyleCount: number
  readonly hostOverridesStyleMounted: boolean
  readonly conversationScrollMaskImage: string | null
  readonly themeColorMetaCount: number
  readonly hasApsisDomNodes: boolean
  readonly leakedApsisCssVars: readonly string[]
  readonly activeListenerCount: number
  readonly leakedApsisListenerStacks: readonly string[]
}

interface UiModeApiResponse {
  readonly ok: boolean
  readonly mode?: 'apsis' | 'native'
  readonly hotSwitchAvailable?: boolean
  readonly overriddenByCliPatch?: boolean
  readonly result?: {
    readonly mode: 'apsis' | 'native'
    readonly requestedMode: 'apsis' | 'native'
    readonly changed: boolean
    readonly hotSwitched: boolean
    readonly restartRequired: boolean
    readonly overriddenByCliPatch: boolean
  }
  readonly error?: string
}

async function removeDirWithRetry(targetDir: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      rmSync(targetDir, { recursive: true, force: true })
      return
    } catch {
      await new Promise(r => setTimeout(r, 150))
    }
  }
}

function createTempPatchFile(yamlContent: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'apsis-batch0-patch-'))
  const path = join(dir, 'override.patch.yml')
  writeFileSync(path, yamlContent, 'utf8')
  return { dir, path }
}

/**
 * Init script injected before page scripts execute: tracks active window/document event listeners
 * (respecting `capture` and `{ once: true }`) and records stacks so hot-disable tests can verify
 * zero leaked global listeners from `@apsis-ai/ui-shell`.
 */
const GLOBAL_LISTENER_SPY_INIT_SCRIPT = `(() => {
  const tracked = [];
  const normCapture = (opts) => (typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture));
  const isOnce = (opts) => Boolean(opts && typeof opts === 'object' && opts.once);

  const patchTarget = (target, label) => {
    const origAdd = target.addEventListener.bind(target);
    const origRemove = target.removeEventListener.bind(target);

    target.addEventListener = function(type, listener, options) {
      if (listener) {
        const capture = normCapture(options);
        const dup = tracked.find(
          (entry) =>
            entry.target === label &&
            entry.type === type &&
            entry.listener === listener &&
            entry.capture === capture,
        );
        if (!dup) {
          const stack = String(new Error().stack || '');
          const entry = {
            target: label,
            type: String(type),
            listener,
            capture,
            stack,
          };
          tracked.push(entry);
          if (isOnce(options)) {
            const wrapped = function(...args) {
              const idx = tracked.indexOf(entry);
              if (idx !== -1) tracked.splice(idx, 1);
              if (typeof listener === 'function') return listener.apply(this, args);
              if (listener && typeof listener.handleEvent === 'function') return listener.handleEvent.apply(listener, args);
            };
            entry.wrapped = wrapped;
            return origAdd(type, wrapped, options);
          }
        }
      }
      return origAdd(type, listener, options);
    };

    target.removeEventListener = function(type, listener, options) {
      if (listener) {
        const capture = normCapture(options);
        const idx = tracked.findIndex(
          (entry) =>
            entry.target === label &&
            entry.type === type &&
            entry.listener === listener &&
            entry.capture === capture,
        );
        if (idx !== -1) {
          const [removed] = tracked.splice(idx, 1);
          if (removed && removed.wrapped) {
            return origRemove(type, removed.wrapped, options);
          }
        }
      }
      return origRemove(type, listener, options);
    };
  };

  patchTarget(window, 'window');
  patchTarget(document, 'document');

  window.__apsisListenerSpy = {
    count() {
      return tracked.length;
    },
    apsisStacks() {
      // Match standalone @apsis-ai/ui-shell bundle URLs or explicit ui-shell symbols without
      // false-matching unrelated plugins bundled in DSH's initial '/plugins/??...,@apsis-ai/ui-shell/client.js' combo script.
      return tracked
        .filter((e) => /\\/plugins\\/@apsis-ai\\/ui-shell\\/|apsis-ui-shell|ApsisShell|shouldHandleSidebarToggleKeydown|resolveRightbarEscapeAction/i.test(e.stack))
        .map((e) => e.target + ':' + e.type + ' -> ' + e.stack.split('\\n').slice(1, 4).join(' | '));
    },
  };
})();`

async function openTrackedPage(
  browser: Browser,
  entryUrl: string,
  options: {
    readonly viewport?: { width: number; height: number }
    readonly initScript?: string
    readonly locale?: string
  } = {},
): Promise<{
  context: BrowserContext
  page: Page
  consoleErrors: string[]
  pageErrors: string[]
}> {
  const context = await browser.newContext({
    viewport: options.viewport ?? { width: 1360, height: 828 },
    deviceScaleFactor: 1,
    locale: options.locale ?? 'zh-CN',
  })
  const page = await context.newPage()
  await page.addInitScript(GLOBAL_LISTENER_SPY_INIT_SCRIPT)
  if (options.initScript) {
    await page.addInitScript(options.initScript)
  }

  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  page.on('console', msg => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text())
    }
  })
  page.on('pageerror', err => {
    pageErrors.push(err instanceof Error ? err.message : String(err))
  })

  await page.goto(entryUrl, { waitUntil: 'domcontentloaded' })
  return { context, page, consoleErrors, pageErrors }
}

async function dismissInitialPreviewModal(page: Page): Promise<void> {
  // Fresh DSH profiles display sequential first-run onboarding modals (`预览版说明` -> `添加一个 API Key 开始使用`)
  // that mark `#root` inert and block pointer clicks/shortcuts until dismissed.
  const modalSelector = '[role="dialog"][aria-modal="true"]:not([data-shortcut-modal="settings"])'
  const dismissLabel = /^(?:继续|Continue|稍后配置|Configure later|跳过|Skip|关闭|Close)$/i

  for (let step = 0; step < 5; step += 1) {
    const modal = page.locator(modalSelector).first()
    try {
      await modal.waitFor({ state: 'visible', timeout: step === 0 ? 2_000 : 600 })
    } catch {
      break
    }
    const dismissBtn = modal.locator('button', { hasText: dismissLabel }).first()
    if (await dismissBtn.isVisible().catch(() => false)) {
      await dismissBtn.click()
    } else {
      await page.keyboard.press('Escape')
    }
    await page.waitForTimeout(200)
  }

  await page.waitForFunction(
    sel => document.querySelector(sel) === null,
    modalSelector,
    { timeout: 5_000 },
  )

  // UX-1: Clean zero-model sandboxes present Apsis's non-modal floating onboarding card
  // centered over Home. Collapse it into the left rail so tests exercising the composer
  // directly are not intercepted by the floating card.
  const onboardingCollapseBtn = page.locator('[data-apsis-onboarding-collapse="true"]').first()
  if (await onboardingCollapseBtn.isVisible().catch(() => false)) {
    await onboardingCollapseBtn.click()
    await page
      .locator('[data-apsis-model-onboarding="true"]')
      .waitFor({ state: 'detached', timeout: 5_000 })
      .catch(() => {})
  }
}

async function waitForNativeUiReady(page: Page, timeout = 25_000): Promise<void> {
  await page.waitForFunction(
    ({ composerSel, apsisSel }) =>
      document.querySelector(apsisSel) === null &&
      document.querySelector(composerSel) !== null &&
      document.querySelector('meta[name="theme-color"]') !== null,
    { composerSel: COMPOSER_SELECTOR, apsisSel: APSIS_ROOT_SELECTOR },
    { timeout },
  )
  await dismissInitialPreviewModal(page)
  // Allow layout/theme effects to settle for 2 animation frames
  await page.evaluate(
    () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )
}

async function waitForApsisUiReady(page: Page, timeout = 25_000): Promise<void> {
  await page.waitForFunction(
    ({ composerSel, apsisSel }) =>
      document.querySelector(apsisSel) !== null &&
      document.querySelector('[data-apsis-slot="main"]') !== null &&
      document.querySelector(composerSel) !== null &&
      document.querySelectorAll('style[data-apsis-style]').length > 0,
    { composerSel: COMPOSER_SELECTOR, apsisSel: APSIS_ROOT_SELECTOR },
    { timeout },
  )
  await dismissInitialPreviewModal(page)
  await page.evaluate(
    () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )
}

async function getUiModeFromPage(page: Page): Promise<UiModeApiResponse> {
  return page.evaluate(async () => {
    const resp = await fetch('/api/apsis/ui-mode', {
      method: 'GET',
      credentials: 'same-origin',
    })
    return (await resp.json()) as UiModeApiResponse
  })
}

async function setUiModeFromPage(page: Page, mode: 'apsis' | 'native'): Promise<UiModeApiResponse> {
  return page.evaluate(async targetMode => {
    const resp = await fetch('/api/apsis/ui-mode', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'setUiMode', mode: targetMode }),
    })
    return (await resp.json()) as UiModeApiResponse
  }, mode)
}

async function captureDomResidueSnapshot(page: Page): Promise<DomResidueSnapshot> {
  return page.evaluate(() => {
    const sortedAttrs = (el: Element): Array<[string, string]> =>
      [...el.attributes]
        .filter(a => a.name !== 'style')
        .map(a => [a.name, a.value] as [string, string])
        .sort(([a], [b]) => a.localeCompare(b))

    const sortedStyleKeys = (el: HTMLElement): string[] => {
      const keys: string[] = []
      for (let i = 0; i < el.style.length; i += 1) {
        const prop = el.style.item(i)
        if (prop) keys.push(prop)
      }
      return keys.sort()
    }

    const htmlStyleKeys = sortedStyleKeys(document.documentElement)
    const bodyStyleKeys = sortedStyleKeys(document.body)
    const leakedApsisCssVars = [...htmlStyleKeys, ...bodyStyleKeys].filter(
      key => key.startsWith('--apsis-') || key === '--dsh-frame-leading-clearance',
    )

    const spy = (
      window as unknown as {
        __apsisListenerSpy?: { count(): number; apsisStacks(): string[] }
      }
    ).__apsisListenerSpy

    const hostOverridesStyle = document.querySelector(
      'style[data-apsis-style="@apsis-ai/ui-shell/src/client/theme/host-overrides.css"]',
    )
    const convScrollEl = document.querySelector('[data-conversation-scroll]')
    const convScrollStyle = convScrollEl ? getComputedStyle(convScrollEl) : null

    return {
      htmlAttrs: sortedAttrs(document.documentElement),
      htmlStyleKeys,
      bodyAttrs: sortedAttrs(document.body),
      bodyStyleKeys,
      apsisStyleCount: document.querySelectorAll('style[data-apsis-style]').length,
      hostOverridesStyleMounted: hostOverridesStyle !== null,
      conversationScrollMaskImage: convScrollStyle
        ? convScrollStyle.maskImage || convScrollStyle.webkitMaskImage || 'none'
        : null,
      themeColorMetaCount: document.querySelectorAll('meta[name="theme-color"]').length,
      hasApsisDomNodes: Boolean(
        document.querySelector(
          '[data-apsis-root-shell], [data-apsis-slot], [data-apsis-far], [data-apsis-theme], [data-apsis-rightbar-surface]',
        ),
      ),
      leakedApsisCssVars,
      activeListenerCount: spy?.count() ?? -1,
      leakedApsisListenerStacks: spy?.apsisStacks() ?? [],
    }
  })
}

async function openSettingsModal(page: Page): Promise<void> {
  // DSH web shortcut for `settings.open` is Primary+Alt+Comma (`Control+Alt+,` on Windows/Linux, `Meta+Alt+,` on macOS).
  const shortcut = process.platform === 'darwin' ? 'Meta+Alt+Comma' : 'Control+Alt+Comma'
  await page.keyboard.press(shortcut)
  await page.locator('[data-shortcut-modal="settings"]').waitFor({ state: 'visible', timeout: 15_000 })
}

async function closeSettingsModal(page: Page): Promise<void> {
  await page.keyboard.press('Escape')
  await page.locator('[data-shortcut-modal="settings"]').waitFor({ state: 'hidden', timeout: 10_000 })
}

describe('Phase 4 Batch 0 End-to-End Integration Suite (§6)', () => {
  let browser: Browser

  beforeAll(async () => {
    const executablePath = resolveChromiumExecutablePath()
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    })
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
  }, 30_000)

  it(
    'Test 1 — Default Apsis UI + Hot-disable zero residue: clean boot lands in Apsis UI, disabling ui-shell restores exact fresh native DOM, attributes, styles, meta, theme, and listeners (§6 L146)',
    async () => {
      // 1. Capture fresh native UI baseline in Host A via explicit native override patch
      let baseline: DomResidueSnapshot
      let baselineAppearanceLabels: string[]
      const nativeBaselinePatch = createTempPatchFile(
        ['- id: ui-layout', '  disabled: false', '- id: apsis-ui-shell', '  disabled: true', ''].join('\n'),
      )
      const freshHost = await bootApsisHost({
        mode: 'clean',
        port: 0,
        openBrowser: false,
        patchFiles: [nativeBaselinePatch.path],
      })
      try {
        const fresh = await openTrackedPage(browser, freshHost.entryUrl)
        try {
          await waitForNativeUiReady(fresh.page)
          baseline = await captureDomResidueSnapshot(fresh.page)

          await openSettingsModal(fresh.page)
          baselineAppearanceLabels = await fresh.page
            .locator('[data-shortcut-modal="settings"] button[aria-pressed]')
            .allTextContents()
          await closeSettingsModal(fresh.page)

          expect(baseline.apsisStyleCount).toBe(0)
          expect(baseline.hostOverridesStyleMounted).toBe(false)
          expect(baseline.conversationScrollMaskImage).toBe('none')
          expect(baseline.themeColorMetaCount).toBe(1)
          expect(baseline.hasApsisDomNodes).toBe(false)
          expect(baseline.leakedApsisCssVars).toEqual([])
          expect(baselineAppearanceLabels).toHaveLength(3)
          expect(fresh.consoleErrors).toEqual([])
          expect(fresh.pageErrors).toEqual([])
        } finally {
          await fresh.context.close()
        }
      } finally {
        await freshHost.stop()
        await removeDirWithRetry(nativeBaselinePatch.dir)
      }

      // 2. Boot Host B in default clean mode (lands in Apsis UI by default!) ->
      //    hot-switch to native -> hot-switch back to Apsis -> hot-switch to native WITHOUT page reload
      const toggleHost = await bootApsisHost({ mode: 'clean', port: 0, openBrowser: false })
      try {
        const toggled = await openTrackedPage(browser, toggleHost.entryUrl)
        try {
          await waitForApsisUiReady(toggled.page)
          expect((await getUiModeFromPage(toggled.page)).mode).toBe('apsis')

          await toggled.page.evaluate(() => {
            ;(window as unknown as Record<string, unknown>).__apsisNoReloadSentinel = 'alive'
          })

          const whileApsis = await captureDomResidueSnapshot(toggled.page)
          expect(whileApsis.apsisStyleCount).toBeGreaterThan(0)
          expect(whileApsis.hostOverridesStyleMounted).toBe(true)
          expect(whileApsis.hasApsisDomNodes).toBe(true)
          // Verify host-overrides.css carries the scoped conversation scroll top-fade mask rule while active.
          const activeHostOverridesText = await toggled.page.evaluate(
            () =>
              document.querySelector(
                'style[data-apsis-style="@apsis-ai/ui-shell/src/client/theme/host-overrides.css"]',
              )?.textContent ?? '',
          )
          expect(activeHostOverridesText).toContain('[data-apsis-root-shell]')
          expect(activeHostOverridesText).toContain('[data-conversation-scroll]')
          expect(activeHostOverridesText).toContain('mask-image:')

          // Verify offline /apsis-backdrops WebP route (ETag + must-revalidate + 304), traversal/extension hardening, and offline LXGW WenKai Screen font slice
          const backdropRes = await fetch(new URL('/apsis-backdrops/city-night-rain.webp', toggleHost.url))
          expect(backdropRes.status).toBe(200)
          expect(backdropRes.headers.get('content-type')).toBe('image/webp')
          expect(backdropRes.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate')
          expect(backdropRes.headers.get('x-content-type-options')).toBe('nosniff')
          const backdropEtag = backdropRes.headers.get('etag')
          expect(backdropEtag).toMatch(/^"[0-9a-f]{32}"$/)
          const backdropBytes = Buffer.from(await backdropRes.arrayBuffer())
          expect(backdropBytes.byteLength).toBeGreaterThan(16 * 1024)
          expect(backdropBytes.subarray(0, 4).toString('ascii')).toBe('RIFF')
          expect(backdropBytes.subarray(8, 12).toString('ascii')).toBe('WEBP')

          const backdrop304Res = await fetch(new URL('/apsis-backdrops/city-night-rain.webp', toggleHost.url), {
            headers: { 'if-none-match': backdropEtag! },
          })
          expect(backdrop304Res.status).toBe(304)
          expect(backdrop304Res.headers.get('etag')).toBe(backdropEtag)
          expect(backdrop304Res.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate')

          const normalizedTraversalRes = await fetch(new URL('/apsis-backdrops/../package.json', toggleHost.url))
          expect(normalizedTraversalRes.status).toBe(404)
          const nonWebpBackdropRes = await fetch(new URL('/apsis-backdrops/not-webp.png', toggleHost.url))
          expect(nonWebpBackdropRes.status).toBe(403)
          const doubleEncodedTraversalRes = await fetch(
            new URL('/apsis-backdrops/%252e%252e/package.json', toggleHost.url),
          )
          expect(doubleEncodedTraversalRes.status).toBe(403)

          // fonts.css is bundled into an inline <style data-apsis-style> while /apsis-fonts serves .woff2 slices only.
          const activeFontsCssText = await toggled.page.evaluate(
            () =>
              document.querySelector('style[data-apsis-style="@apsis-ai/ui-shell/lib/fonts/fonts.css"]')
                ?.textContent ?? '',
          )
          expect(activeFontsCssText).toMatch(/font-family:\s*['"]?LXGW WenKai Screen['"]?/i)
          const lxgwSliceMatch = activeFontsCssText.match(
            /url\(['"]?(apsis-fonts\/lxgw-wenkai-screen\/[^)'"]+\.woff2)['"]?\)/i,
          )
          expect(lxgwSliceMatch, 'expected LXGW WenKai Screen woff2 slice URL in active fonts.css').not.toBeNull()
          const firstLxgwSlicePath = `/${lxgwSliceMatch![1]!}`

          const lxgwFontRes = await fetch(new URL(firstLxgwSlicePath, toggleHost.url))
          expect(lxgwFontRes.status).toBe(200)
          expect(lxgwFontRes.headers.get('content-type')).toBe('font/woff2')
          expect(lxgwFontRes.headers.get('cache-control')).toContain('immutable')
          expect(lxgwFontRes.headers.get('x-content-type-options')).toBe('nosniff')
          expect((await lxgwFontRes.arrayBuffer()).byteLength).toBeGreaterThan(0)

          // Non-.woff2 files under /apsis-fonts must remain rejected with 403.
          const fontsCssHttpRes = await fetch(new URL('/apsis-fonts/fonts.css', toggleHost.url))
          expect(fontsCssHttpRes.status).toBe(403)

          // Hot-switch default Apsis -> native (no page reload!)
          const firstToNative = await setUiModeFromPage(toggled.page, 'native')
          expect(firstToNative.ok).toBe(true)
          expect(firstToNative.result?.mode).toBe('native')
          expect(firstToNative.result?.hotSwitched).toBe(true)
          await waitForNativeUiReady(toggled.page)

          // Both /apsis-backdrops and /apsis-fonts must unregister cleanly after hot-disable (404).
          const backdropBeforeReEnable = await fetch(new URL('/apsis-backdrops/city-night-rain.webp', toggleHost.url))
          expect(backdropBeforeReEnable.status).toBe(404)
          const lxgwFontBeforeReEnable = await fetch(new URL(firstLxgwSlicePath, toggleHost.url))
          expect(lxgwFontBeforeReEnable.status).toBe(404)

          const beforeReEnableSnapshot = await captureDomResidueSnapshot(toggled.page)

          // Hot-switch native -> Apsis (no page reload!)
          const reEnableApsis = await setUiModeFromPage(toggled.page, 'apsis')
          expect(reEnableApsis.ok).toBe(true)
          expect(reEnableApsis.result?.mode).toBe('apsis')
          expect(reEnableApsis.result?.hotSwitched).toBe(true)
          await waitForApsisUiReady(toggled.page)
          const backdropAfterReEnable = await fetch(new URL('/apsis-backdrops/city-night-rain.webp', toggleHost.url))
          expect(backdropAfterReEnable.status).toBe(200)

          // Hot-switch Apsis -> native again (no page reload!) and assert zero residue / listener leak
          const backToNative = await setUiModeFromPage(toggled.page, 'native')
          expect(backToNative.ok).toBe(true)
          expect(backToNative.result?.mode).toBe('native')
          expect(backToNative.result?.hotSwitched).toBe(true)
          await waitForNativeUiReady(toggled.page)

          const backdropAfterDisable = await fetch(new URL('/apsis-backdrops/city-night-rain.webp', toggleHost.url))
          expect(backdropAfterDisable.status).toBe(404)
          const lxgwFontAfterDisable = await fetch(new URL(firstLxgwSlicePath, toggleHost.url))
          expect(lxgwFontAfterDisable.status).toBe(404)

          const sentinel = await toggled.page.evaluate(
            () => (window as unknown as Record<string, unknown>).__apsisNoReloadSentinel,
          )
          expect(sentinel).toBe('alive')

          const postDisable = await captureDomResidueSnapshot(toggled.page)

          // Zero DOM, style, meta, attribute, inline-style, and listener residue compared to fresh native boot.
          // Normalize only DSH's transient `data-input-modality` value (`pointer` vs `keyboard` based on last click/key),
          // while asserting identical attribute key sets and exact values for every other `<html>` attribute.
          const normalizeTransientInputModality = (
            attrs: ReadonlyArray<readonly [string, string]>,
          ): ReadonlyArray<readonly [string, string]> =>
            attrs.map(([k, v]) => (k === 'data-input-modality' ? [k, '<modality>'] : [k, v]))

          expect(postDisable.hasApsisDomNodes).toBe(false)
          expect(postDisable.apsisStyleCount).toBe(0)
          expect(postDisable.hostOverridesStyleMounted).toBe(false)
          expect(postDisable.conversationScrollMaskImage).toBe(baseline.conversationScrollMaskImage)
          expect(postDisable.leakedApsisCssVars).toEqual([])
          expect(postDisable.themeColorMetaCount).toBe(baseline.themeColorMetaCount)
          expect(normalizeTransientInputModality(postDisable.htmlAttrs)).toEqual(
            normalizeTransientInputModality(baseline.htmlAttrs),
          )
          expect(postDisable.htmlStyleKeys).toEqual(baseline.htmlStyleKeys)
          expect(postDisable.bodyAttrs).toEqual(baseline.bodyAttrs)
          expect(postDisable.bodyStyleKeys).toEqual(baseline.bodyStyleKeys)
          expect(postDisable.leakedApsisListenerStacks).toEqual([])
          expect(postDisable.activeListenerCount).toBeLessThanOrEqual(beforeReEnableSnapshot.activeListenerCount)

          // Appearance settings shows exact same 3 native entries, zero Apsis theme trace
          await openSettingsModal(toggled.page)
          const postAppearanceLabels = await toggled.page
            .locator('[data-shortcut-modal="settings"] button[aria-pressed]')
            .allTextContents()
          expect(postAppearanceLabels).toEqual(baselineAppearanceLabels)
          expect(postAppearanceLabels.join(' ')).not.toMatch(/apsis/i)
          await closeSettingsModal(toggled.page)

          expect(toggled.consoleErrors).toEqual([])
          expect(toggled.pageErrors).toEqual([])
        } finally {
          await toggled.context.close()
        }
      } finally {
        await toggleHost.stop()
      }
    },
    120_000,
  )

  it(
    'Test 2 — Bidirectional hot-switch without reload + durable restart persistence in both directions (§6 L147)',
    async () => {
      const customHome = mkdtempSync(join(tmpdir(), 'apsis-batch0-persist-'))

      try {
        // Boot #1: default Apsis UI -> hot-switch to native without reload
        const host1 = await bootApsisHost({
          mode: 'custom',
          customHome,
          shareExternalAgents: false,
          port: 0,
          openBrowser: false,
        })
        try {
          const run1 = await openTrackedPage(browser, host1.entryUrl)
          try {
            await waitForApsisUiReady(run1.page)
            expect((await getUiModeFromPage(run1.page)).mode).toBe('apsis')

            await run1.page.evaluate(() => {
              ;(window as unknown as Record<string, unknown>).__apsisNoReloadSentinel = 'alive-boot1'
            })

            const sw = await setUiModeFromPage(run1.page, 'native')
            expect(sw.ok).toBe(true)
            expect(sw.result?.mode).toBe('native')
            expect(sw.result?.hotSwitched).toBe(true)
            await waitForNativeUiReady(run1.page)

            expect(
              await run1.page.evaluate(
                () => (window as unknown as Record<string, unknown>).__apsisNoReloadSentinel,
              ),
            ).toBe('alive-boot1')
            expect((await getUiModeFromPage(run1.page)).mode).toBe('native')
            expect(run1.consoleErrors).toEqual([])
            expect(run1.pageErrors).toEqual([])
          } finally {
            await run1.context.close()
          }
        } finally {
          await host1.stop()
        }

        // Boot #2 on SAME homeDir: native UI persisted -> hot-switch back to Apsis without reload
        const host2 = await bootApsisHost({
          mode: 'custom',
          customHome,
          shareExternalAgents: false,
          port: 0,
          openBrowser: false,
        })
        try {
          const run2 = await openTrackedPage(browser, host2.entryUrl)
          try {
            await waitForNativeUiReady(run2.page)
            expect((await getUiModeFromPage(run2.page)).mode).toBe('native')

            await run2.page.evaluate(() => {
              ;(window as unknown as Record<string, unknown>).__apsisNoReloadSentinel = 'alive-boot2'
            })

            const swBack = await setUiModeFromPage(run2.page, 'apsis')
            expect(swBack.ok).toBe(true)
            expect(swBack.result?.mode).toBe('apsis')
            expect(swBack.result?.hotSwitched).toBe(true)
            await waitForApsisUiReady(run2.page)

            expect(
              await run2.page.evaluate(
                () => (window as unknown as Record<string, unknown>).__apsisNoReloadSentinel,
              ),
            ).toBe('alive-boot2')
            expect((await getUiModeFromPage(run2.page)).mode).toBe('apsis')
            expect(run2.consoleErrors).toEqual([])
            expect(run2.pageErrors).toEqual([])
          } finally {
            await run2.context.close()
          }
        } finally {
          await host2.stop()
        }

        // Boot #3 on SAME homeDir: Apsis UI persisted cleanly across restart
        const host3 = await bootApsisHost({
          mode: 'custom',
          customHome,
          shareExternalAgents: false,
          port: 0,
          openBrowser: false,
        })
        try {
          const run3 = await openTrackedPage(browser, host3.entryUrl)
          try {
            await waitForApsisUiReady(run3.page)
            expect((await getUiModeFromPage(run3.page)).mode).toBe('apsis')
            expect(run3.consoleErrors).toEqual([])
            expect(run3.pageErrors).toEqual([])
          } finally {
            await run3.context.close()
          }
        } finally {
          await host3.stop()
        }
      } finally {
        await removeDirWithRetry(customHome)
      }
    },
    120_000,
  )

  it(
    'Test 3 — Theme takeover: forces dark over native light preference, updates font-size live, and restores native light intact (§6 L150)',
    async () => {
      const host = await bootApsisHost({ mode: 'clean', port: 0, openBrowser: false })
      try {
        const { context, page, consoleErrors, pageErrors } = await openTrackedPage(browser, host.entryUrl)
        try {
          // Clean boot lands in Apsis UI by default; switch to native first to configure native Light preference
          await waitForApsisUiReady(page)
          const initialToNative = await setUiModeFromPage(page, 'native')
          expect(initialToNative.ok).toBe(true)
          await waitForNativeUiReady(page)

          // 1. In native UI, choose Light theme via real Appearance settings UI
          await openSettingsModal(page)
          const lightButton = page.locator('[data-shortcut-modal="settings"] button[aria-pressed]').first()
          await lightButton.click()
          await page.waitForFunction(
            () => {
              const firstBtn = document.querySelector('[data-shortcut-modal="settings"] button[aria-pressed]')
              return firstBtn?.getAttribute('aria-pressed') === 'true'
            },
            undefined,
            { timeout: 10_000 },
          )
          expect(await lightButton.getAttribute('aria-pressed')).toBe('true')
          await closeSettingsModal(page)

          await page.waitForFunction(
            () =>
              !document.body.hasAttribute('data-ds-dark-theme') &&
              document.documentElement.style.colorScheme === 'light',
            undefined,
            { timeout: 10_000 },
          )

          // 2. Hot-switch to Apsis -> forces dark DOM projection despite native 'light' preference
          const toApsis = await setUiModeFromPage(page, 'apsis')
          expect(toApsis.ok).toBe(true)
          await waitForApsisUiReady(page)

          const apsisThemeState = await page.evaluate(() => ({
            hasDarkAttr: document.body.hasAttribute('data-ds-dark-theme'),
            colorScheme: document.documentElement.style.colorScheme,
            themeSource: document.documentElement.getAttribute('data-ds-theme-source'),
            contentFontSize: document.body.style.getPropertyValue('--dsh-content-font-size').trim(),
          }))
          expect(apsisThemeState.hasDarkAttr).toBe(true)
          expect(apsisThemeState.colorScheme).toBe('dark')
          expect(apsisThemeState.themeSource).toBe('dark')
          expect(apsisThemeState.contentFontSize).toMatch(/^\d+px$/)
          const initialFontPx = Number.parseInt(apsisThemeState.contentFontSize, 10)

          // 3. Change text font size live inside Settings while Apsis is active
          await openSettingsModal(page)
          const increaseFontBtn = page
            .locator(
              '[data-shortcut-modal="settings"] button[aria-label="增大字号"], [data-shortcut-modal="settings"] button[aria-label="Increase font size"]',
            )
            .first()
          await increaseFontBtn.waitFor({ state: 'visible', timeout: 10_000 })
          await increaseFontBtn.click()

          await page.waitForFunction(
            expected => document.body.style.getPropertyValue('--dsh-content-font-size').trim() === expected,
            `${String(initialFontPx + 1)}px`,
            { timeout: 10_000 },
          )

          // Ensure changing font size did NOT revert Apsis dark mode!
          expect(await page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(true)
          expect(await page.evaluate(() => document.documentElement.style.colorScheme)).toBe('dark')
          await closeSettingsModal(page)

          // 4. Hot-switch back to native UI -> original 'light' preference restored intact with zero Apsis trace
          const toNative = await setUiModeFromPage(page, 'native')
          expect(toNative.ok).toBe(true)
          await waitForNativeUiReady(page)

          await page.waitForFunction(
            () =>
              !document.body.hasAttribute('data-ds-dark-theme') &&
              document.documentElement.style.colorScheme === 'light',
            undefined,
            { timeout: 10_000 },
          )

          await openSettingsModal(page)
          const appearanceButtons = page.locator('[data-shortcut-modal="settings"] button[aria-pressed]')
          expect(await appearanceButtons.count()).toBe(3)
          expect(await appearanceButtons.first().getAttribute('aria-pressed')).toBe('true')
          expect((await appearanceButtons.allTextContents()).join(' ')).not.toMatch(/apsis/i)
          await closeSettingsModal(page)

          expect(consoleErrors).toEqual([])
          expect(pageErrors).toEqual([])
        } finally {
          await context.close()
        }
      } finally {
        await host.stop()
      }
    },
    120_000,
  )

  it(
    'Test 4 — App-width breakpoint at 1599 vs 1600: float -> docked promotion, downward collapse, and no auto-reopen (§6 L151)',
    async () => {
      const host = await bootApsisHost({
        mode: 'clean',
        port: 0,
        openBrowser: false,
      })

      try {
        const { context, page, consoleErrors, pageErrors } = await openTrackedPage(browser, host.entryUrl, {
          viewport: { width: 1599, height: 828 },
        })
        try {
          await waitForApsisUiReady(page)

          const expandBtn = page.locator('[data-sidebar-right-expand]').first()
          await expandBtn.waitFor({ state: 'visible', timeout: 15_000 })

          // Measure main column width before opening floating rightbar at 1599px
          const mainWidthBefore = await page
            .locator('[data-apsis-slot="main"]')
            .evaluate(el => el.getBoundingClientRect().width)

          await expandBtn.click()
          await page.locator('[data-apsis-rightbar-surface="float"]').waitFor({ state: 'attached', timeout: 10_000 })

          const mainWidthFloat = await page
            .locator('[data-apsis-slot="main"]')
            .evaluate(el => el.getBoundingClientRect().width)
          // Floating rightbar must NOT squeeze the main reading column
          expect(Math.abs(mainWidthFloat - mainWidthBefore)).toBeLessThanOrEqual(1)

          // Cross upward 1599 -> 1600: floating rightbar promotes to docked third column
          await page.setViewportSize({ width: 1600, height: 828 })
          await page.locator('[data-apsis-rightbar-surface="docked"]').waitFor({ state: 'attached', timeout: 10_000 })

          const mainWidthDocked = await page
            .locator('[data-apsis-slot="main"]')
            .evaluate(el => el.getBoundingClientRect().width)
          expect(mainWidthDocked).toBeLessThan(mainWidthBefore - 200)

          // Cross downward 1600 -> 1599: docked rightbar collapses per §2.3
          await page.setViewportSize({ width: 1599, height: 828 })
          await page
            .locator('[data-apsis-rightbar-surface="collapsed"]')
            .waitFor({ state: 'attached', timeout: 10_000 })

          // Cross upward 1599 -> 1600 again: collapsed rightbar must stay collapsed (never auto-reopen)
          await page.setViewportSize({ width: 1600, height: 828 })
          await page.evaluate(
            () =>
              new Promise<void>(resolve =>
                requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 250))),
              ),
          )
          const surfaceAfterReWiden = await page
            .locator('[data-apsis-slot="rightbar"]')
            .getAttribute('data-apsis-rightbar-surface')
          expect(surfaceAfterReWiden).toBe('collapsed')

          expect(consoleErrors).toEqual([])
          expect(pageErrors).toEqual([])
        } finally {
          await context.close()
        }
      } finally {
        await host.stop()
      }
    },
    120_000,
  )

  it(
    'Test 5 — Per-slot ErrorBoundary isolates a crashing test plugin and single-slot Reload remounts it without page reload (§6 L149)',
    async () => {
      const patch = createTempPatchFile(
        [
          '- insert:',
          '    - id: apsis-test-crashing-slot',
          `      name: ${JSON.stringify(CRASHING_PLUGIN_ENTRY)}`,
          '',
        ].join('\n'),
      )
      const host = await bootApsisHost({
        mode: 'clean',
        port: 0,
        openBrowser: false,
        patchFiles: [patch.path],
      })

      try {
        const { context, page, consoleErrors } = await openTrackedPage(browser, host.entryUrl, {
          initScript: `window.__APSIS_TEST_SHOULD_CRASH__ = true; window.__APSIS_TEST_CRASH_COUNT__ = 0;`,
        })
        try {
          await waitForApsisUiReady(page)

          const bottomCrash = page.locator('[data-apsis-slot="shell.bottom"] [data-apsis-slot-crash="true"]')
          await bottomCrash.waitFor({ state: 'visible', timeout: 15_000 })

          // Only the crashing slot renders a fallback; every sibling slot stays healthy
          expect(await page.locator('[data-apsis-slot-crash="true"]').count()).toBe(1)
          const crashText = await bottomCrash.innerText()
          expect(crashText).toMatch(/这里没加载出来|This area failed to load/)
          expect(crashText).toContain('@apsis-test/crashing-slot-plugin')
          expect(crashText).toMatch(/重新加载|Reload/)

          // Console logged the crash along with the offending plugin id
          expect(consoleErrors.some(msg => msg.includes('@apsis-test/crashing-slot-plugin'))).toBe(true)

          // Main slot composer remains completely functional while shell.bottom is crashed
          const composer = page.locator(`[data-apsis-slot="main"] ${COMPOSER_SELECTOR}`).first()
          await composer.click()
          await page.keyboard.type('main slot still alive')
          const typedBeforeReload = await composer.evaluate(el =>
            'value' in el ? String((el as HTMLTextAreaElement).value) : (el.textContent ?? ''),
          )
          expect(typedBeforeReload).toContain('main slot still alive')

          // Flip crash flag off, set no-reload sentinel, and click ONLY the crashed slot's Reload button
          await page.evaluate(() => {
            ;(window as unknown as Record<string, unknown>).__APSIS_TEST_SHOULD_CRASH__ = false
            ;(window as unknown as Record<string, unknown>).__apsisNoReloadSentinel = 'alive-after-slot-reload'
          })

          await bottomCrash.locator('button').click()

          // Crashed slot recovers in-place with zero page reload and zero main-slot disturbance
          await page
            .locator('[data-apsis-slot="shell.bottom"] [data-apsis-test-recovered="true"]')
            .waitFor({ state: 'visible', timeout: 15_000 })
          expect(await page.locator('[data-apsis-slot-crash="true"]').count()).toBe(0)
          expect(
            await page.evaluate(
              () => (window as unknown as Record<string, unknown>).__apsisNoReloadSentinel,
            ),
          ).toBe('alive-after-slot-reload')

          const typedAfterReload = await composer.evaluate(el =>
            'value' in el ? String((el as HTMLTextAreaElement).value) : (el.textContent ?? ''),
          )
          expect(typedAfterReload).toContain('main slot still alive')
        } finally {
          await context.close()
        }
      } finally {
        await host.stop()
        await removeDirWithRetry(patch.dir)
      }
    },
    120_000,
  )

  it(
    'keeps one working composer when the same session moves between Focus and Star Atlas',
    async () => {
      // A loopback model exercises real editor bindings and submissions with no account or API key.
      const model = 'atlas-test'
      const server = createServer(async (req, res) => {
        if (req.method === 'GET') {
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ object: 'list', data: [{ id: model }], models: [{ name: model }] }))
          return
        }
        // Finish consuming the prompt before closing the response, including long tool catalogs.
        const body = await readJson(req) as { stream?: boolean }
        if (!body.stream) {
          const message = { role: 'assistant', content: '明信片' }
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ id: 'test', model, object: 'chat.completion', choices: [{ index: 0, message }] }))
          return
        }
        const chunk = { id: 'test', model, object: 'chat.completion.chunk' }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const delta = { role: 'assistant', content: '明信片已寄出' }
        const choices = [{ index: 0, delta, finish_reason: 'stop' }]
        res.end(`data: ${JSON.stringify({ ...chunk, choices })}\n\ndata: [DONE]\n\n`)
      })
      const host = await bootApsisHost({ mode: 'clean', port: 0, openBrowser: false })
      try {
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        const address = server.address()
        if (!address || typeof address === 'string') throw new Error('Missing loopback port')
        const { context, page, pageErrors } = await openTrackedPage(browser, host.entryUrl)
        try {
          await page.locator('[data-apsis-onboarding-options][aria-expanded="false"]').click()
          await page.locator('[data-apsis-onboarding-tab="ollama"]').click()
          await page.getByRole('button', { name: /修改地址|Edit endpoint/i }).click()
          await page.locator('[data-apsis-onboarding-ollama-url]').fill(`http://127.0.0.1:${address.port}/v1`)
          await page.locator('[data-apsis-onboarding-ollama-detect]').click()
          await page.locator('[data-apsis-rail-id="setup-model"]').waitFor({ state: 'hidden' })

          const main = page.locator('[data-apsis-main-conversation-layer]')
          const editor = main.locator('[data-composer-input]')
          const floating = page.locator('[data-apsis-embedded-active="true"] [data-composer-input]')
          const send = main.locator('[data-apsis-send-proxy] button')
          const replies = main.locator('[data-chat-flow-kind="assistant-step"]').filter({ hasText: '明信片已寄出' })
          await main.getByText(model, { exact: true }).first().waitFor()
          await editor.click()
          await page.keyboard.insertText('第一张')
          await editor.press('Enter')
          await replies.first().waitFor()

          // A detached contenteditable still accepts text. Check both a blank return
          // and a draft edited in both views all the way through the next reply.
          for (const [i, submit] of ['enter', 'click'].entries()) {
            const draft = submit === 'click' ? '草稿' : ''
            if (draft) {
              await editor.click()
              await page.keyboard.insertText(draft)
            }
            await main.locator('[data-apsis-minimize-to-atlas]').click()
            await floating.waitFor()
            expect(await floating.textContent()).toBe(draft)
            if (draft) {
              await floating.press('End')
              await page.keyboard.insertText('往返')
            }
            await page.locator('[data-atlas-win-act="focus"]').click()
            await page.locator('[data-apsis-atlas-layer-state="hidden"]').waitFor({ state: 'attached' })
            await editor.waitFor()
            const prefix = draft ? draft + '往返' : ''
            expect(await editor.textContent()).toBe(prefix)
            await editor.press('End')
            await page.keyboard.insertText(submit)
            await expect.poll(() => send.isEnabled()).toBe(true)
            if (submit === 'enter') await editor.press('Enter')
            else await send.click()
            await main.getByText(prefix + submit, { exact: true }).waitFor()
            await replies.nth(i + 1).waitFor()
            expect(await editor.textContent()).toBe('')
          }
          expect(await main.locator('[data-chat-flow-kind="user"]').count()).toBe(3)
          expect(pageErrors).toEqual([])
        } finally {
          await context.close()
        }
      } finally {
        server.close()
        await host.stop()
      }
    },
    120_000,
  )
})
