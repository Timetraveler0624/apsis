/// <reference lib="dom" />
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright-core'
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

const COMPOSER_SELECTOR = 'textarea, [contenteditable="true"]'
const APSIS_ROOT_SELECTOR = '[data-apsis-root-shell="active"]'

async function dismissInitialPreviewModal(page: Page): Promise<void> {
  const modalSelector = '[role="dialog"][aria-modal="true"]:not([data-shortcut-modal="settings"])'
  const dismissLabel = /^(?:继续|Continue|稍后配置|Configure later|跳过|Skip|关闭|Close)$/i

  for (let step = 0; step < 5; step += 1) {
    const modal = page.locator(modalSelector).first()
    try {
      await modal.waitFor({ state: 'visible', timeout: step === 0 ? 1_800 : 500 })
    } catch {
      break
    }
    const dismissBtn = modal.locator('button', { hasText: dismissLabel }).first()
    if (await dismissBtn.isVisible().catch(() => false)) {
      await dismissBtn.click()
    } else {
      await page.keyboard.press('Escape')
    }
    await page.waitForTimeout(180)
  }
}

async function waitForApsisReady(page: Page): Promise<void> {
  await page.waitForFunction(
    ({ composerSel, apsisSel }) =>
      document.querySelector(apsisSel) !== null &&
      document.querySelector('[data-apsis-left-rail="true"]') !== null &&
      document.querySelector(composerSel) !== null &&
      document.querySelectorAll('style[data-apsis-style]').length > 0,
    { composerSel: COMPOSER_SELECTOR, apsisSel: APSIS_ROOT_SELECTOR },
    { timeout: 25_000 },
  )
  await dismissInitialPreviewModal(page)
}

describe('Phase 4 Batch 4 — Live Settings Page, Weather Route & Zero-Residue Hot-Disable', () => {
  let browser: Browser

  beforeAll(async () => {
    const executablePath = resolveChromiumExecutablePath()
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox', '--disable-gpu-sandbox'],
    })
  }, 30_000)

  afterAll(async () => {
    await browser?.close()
  })

  it(
    'opens full-viewport Settings via left rail, switches & persists theme, serves /api/apsis/ui-shell/weather (200 -> 404) with zero outbound weather traffic, and cleans up 100% on hot-disable',
    async () => {
      // Spy on process-level fetch to verify strict §9.1 ZERO outbound weather/geocoding requests (`P2-17`)
      const outboundWeatherUrls: string[] = []
      const originalFetch = globalThis.fetch
      globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : typeof input === 'object' && input && 'url' in input
                ? String((input as { url: string }).url)
                : ''
        if (/api\.met\.no|open-meteo\.com|nominatim\.openstreetmap\.org/i.test(url)) {
          outboundWeatherUrls.push(url)
        }
        return originalFetch(input, init)
      }) as typeof fetch

      const host = await bootApsisHost({
        mode: 'clean',
        port: 0,
        openBrowser: false,
      })

      try {
        const context = await browser.newContext({
          viewport: { width: 1360, height: 860 },
          deviceScaleFactor: 1,
          locale: 'zh-CN',
        })
        try {
          const page = await context.newPage()
          const consoleErrors: string[] = []
          const pageErrors: string[] = []
          page.on('console', msg => {
            if (msg.type() === 'error') consoleErrors.push(msg.text())
          })
          page.on('pageerror', err => {
            pageErrors.push(err instanceof Error ? err.message : String(err))
          })

          await page.goto(host.entryUrl, { waitUntil: 'domcontentloaded' })
          await page.waitForSelector(COMPOSER_SELECTOR, { timeout: 25_000 })

          // Ensure Apsis UI mode is active
          const hasApsis = await page.evaluate(() =>
            Boolean(document.querySelector('[data-apsis-root-shell="active"]')),
          )
          if (!hasApsis) {
            const switchRes = await page.evaluate(async () => {
              const r = await fetch('/api/apsis/ui-mode', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ action: 'setUiMode', mode: 'apsis' }),
              })
              return { ok: r.ok, status: r.status }
            })
            expect(switchRes.ok).toBe(true)
          }
          await waitForApsisReady(page)

          // 1. Verify §9.1 weather endpoint returns 200 with enabled=false & triggers ZERO outbound fetch even on explicit refresh
          const weatherWhileEnabled = await page.evaluate(async () => {
            const r = await fetch('/api/apsis/ui-shell/weather', { credentials: 'same-origin' })
            const refreshRes = await fetch('/api/apsis/ui-shell/weather', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ action: 'refresh' }),
            })
            return {
              status: r.status,
              body: await r.json().catch(() => null),
              refreshStatus: refreshRes.status,
            }
          })
          expect(weatherWhileEnabled.status).toBe(200)
          expect(weatherWhileEnabled.refreshStatus).toBe(200)
          expect(weatherWhileEnabled.body).toMatchObject({
            enabled: false,
            city: '',
            provider: 'met-norway',
            feed: { city: null, weatherKind: null, updatedAtMs: null },
          })
          expect(outboundWeatherUrls).toEqual([])

          // 2. Click left-rail Settings button -> opens full-viewport Settings page in `posture="page"` on default `general` section
          const settingsRailBtn = page.locator('[data-apsis-rail-id="settings"]').first()
          await settingsRailBtn.click()

          await page.waitForFunction(
            () =>
              document.querySelector('[data-apsis-root-shell="active"]')?.getAttribute('data-apsis-posture') ===
                'page' &&
              document.querySelector('[data-apsis-settings-section="general"]') !== null,
            undefined,
            { timeout: 10_000 },
          )

          // Navigate to Appearance to exercise 10 Themes & Reference City console
          await page.locator('[data-apsis-settings-nav-item="appearance"]').first().click()
          await page.waitForSelector('[data-apsis-settings-section="appearance"]', { timeout: 10_000 })

          // Live Weather card is visible on Appearance with real-weather sync OFF by default (UX-7.2)
          await page.waitForSelector('[data-testid="reference-city-console"]', { timeout: 10_000 })
          expect(
            await page.locator('[data-testid="live-weather-sync-toggle"]').getAttribute('aria-checked'),
          ).toBe('false')

          // 3. Switch theme to `warm-charcoal` and verify live DOM attribute + persistence
          await page.locator('[data-apsis-theme-option="warm-charcoal"]').click()
          await page.waitForFunction(
            () => document.documentElement.dataset.apsisTheme === 'warm-charcoal',
            undefined,
            { timeout: 5_000 },
          )
          const storedTheme = await page.evaluate(() =>
            window.localStorage.getItem('apsis.ui-shell.theme.v1'),
          )
          expect(storedTheme).toBe('warm-charcoal')

          // Switch font preset via localStorage / appearance store persistence check -> verify override cleanup later
          await page.evaluate(() => {
            window.localStorage.setItem(
              'apsis.ui-shell.typography.v1',
              JSON.stringify({
                sansFontId: 'inter',
                customSansFamily: '',
                monoFontId: 'jetbrains-mono',
                customMonoFamily: '',
                bodyFontSize: 17,
                codeFontSize: 13,
              }),
            )
          })

          // Verify reloading preserves `warm-charcoal` theme & typography override
          await page.reload({ waitUntil: 'domcontentloaded' })
          await waitForApsisReady(page)
          const stateAfterReload = await page.evaluate(() => ({
            theme: document.documentElement.dataset.apsisTheme,
            bodySizeOverride: document.documentElement.style.getPropertyValue('--apsis-body-font-size-override'),
            sansOverride: document.documentElement.style.getPropertyValue('--apsis-font-sans-override'),
          }))
          expect(stateAfterReload.theme).toBe('warm-charcoal')
          expect(stateAfterReload.bodySizeOverride).toBe('17px')
          expect(stateAfterReload.sansOverride).toContain('Inter')

          // Re-open Settings via left rail and exercise real pointer click across sections
          await page.locator('[data-apsis-rail-id="settings"]').first().click()
          await page.waitForSelector('[data-apsis-settings-section="general"]', { timeout: 10_000 })
          await page.locator('[data-apsis-settings-nav-item="models"]').first().click()
          await page.waitForSelector('[data-apsis-settings-section="models"]', { timeout: 10_000 })
          await page.locator('[data-apsis-settings-nav-item="browser"]').first().click()
          await page.waitForSelector('[data-apsis-settings-section="browser"]', { timeout: 10_000 })
          await page.locator('[data-apsis-settings-nav-item="system"]').first().click()
          await page.waitForSelector('[data-apsis-settings-section="system"]', { timeout: 10_000 })
          await page.waitForSelector('[data-testid="settings-system-plugins"]', { timeout: 10_000 })
          await page.locator('[data-apsis-settings-nav-item="appearance"]').first().click()
          await page.waitForSelector('[data-apsis-settings-section="appearance"]', { timeout: 10_000 })

          // 4. Hot-disable back to Native UI -> zero Apsis DOM, zero theme/typography residue, weather route 404
          const disableRes = await page.evaluate(async () => {
            const r = await fetch('/api/apsis/ui-mode', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ action: 'setUiMode', mode: 'native' }),
            })
            return { ok: r.ok, status: r.status }
          })
          expect(disableRes.ok).toBe(true)

          await page.waitForFunction(
            () =>
              document.querySelector('[data-apsis-root-shell]') === null &&
              document.querySelectorAll('style[data-apsis-style]').length === 0,
            undefined,
            { timeout: 15_000 },
          )

          const residue = await page.evaluate(() => ({
            rootShellCount: document.querySelectorAll('[data-apsis-root-shell]').length,
            apsisStyleCount: document.querySelectorAll('style[data-apsis-style]').length,
            apsisThemeAttr: document.documentElement.getAttribute('data-apsis-theme'),
            sansOverride: document.documentElement.style.getPropertyValue('--apsis-font-sans-override'),
            monoOverride: document.documentElement.style.getPropertyValue('--apsis-font-mono-override'),
            bodySizeOverride: document.documentElement.style.getPropertyValue('--apsis-body-font-size-override'),
            codeSizeOverride: document.documentElement.style.getPropertyValue('--apsis-code-font-size-override'),
          }))
          expect(residue.rootShellCount).toBe(0)
          expect(residue.apsisStyleCount).toBe(0)
          expect(residue.apsisThemeAttr).toBeNull()
          expect(residue.sansOverride).toBe('')
          expect(residue.monoOverride).toBe('')
          expect(residue.bodySizeOverride).toBe('')
          expect(residue.codeSizeOverride).toBe('')

          // Weather & clean session-markdown routes unregister completely -> HTTP 404 after hot-disable
          const weatherAfterDisable = await context.request.get(
            new URL('/api/apsis/ui-shell/weather', host.url).toString(),
          )
          expect(weatherAfterDisable.status()).toBe(404)

          const sessionMdAfterDisable = await context.request.get(
            new URL('/api/apsis/ui-shell/session.markdown?sessionId=s_probe', host.url).toString(),
          )
          expect(sessionMdAfterDisable.status()).toBe(404)

          expect(outboundWeatherUrls).toEqual([])
          expect(consoleErrors).toEqual([])
          expect(pageErrors).toEqual([])
        } finally {
          await context.close()
        }
      } finally {
        globalThis.fetch = originalFetch
        await host.stop()
      }
    },
    90_000,
  )

  it(
    'keeps zero return-button residue in Apsis mode, shows [data-apsis-return-btn="sidebar"] in Native DSH mode, and round-trips cleanly back to Apsis',
    async () => {
      const host = await bootApsisHost({
        mode: 'clean',
        port: 0,
        openBrowser: false,
      })

      try {
        const context = await browser.newContext({
          viewport: { width: 1360, height: 860 },
          deviceScaleFactor: 1,
          locale: 'zh-CN',
        })
        try {
          const page = await context.newPage()
          const consoleErrors: string[] = []
          const pageErrors: string[] = []
          page.on('console', msg => {
            if (msg.type() === 'error') consoleErrors.push(msg.text())
          })
          page.on('pageerror', err => {
            pageErrors.push(err instanceof Error ? err.message : String(err))
          })

          await page.goto(host.entryUrl, { waitUntil: 'domcontentloaded' })
          await page.waitForSelector(COMPOSER_SELECTOR, { timeout: 25_000 })

          const hasApsis = await page.evaluate(() =>
            Boolean(document.querySelector('[data-apsis-root-shell="active"]')),
          )
          if (!hasApsis) {
            const enableRes = await page.evaluate(async () => {
              const r = await fetch('/api/apsis/ui-mode', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ action: 'setUiMode', mode: 'apsis' }),
              })
              return { ok: r.ok, status: r.status }
            })
            expect(enableRes.ok).toBe(true)
          }
          await waitForApsisReady(page)

          // 1. In Apsis mode: zero DOM residue of native return button
          expect(await page.locator('[data-apsis-return-btn="sidebar"]').count()).toBe(0)

          // 2. Switch to Native DSH -> verify native return button becomes visible in sidebar footer
          const toNativeRes = await page.evaluate(async () => {
            const r = await fetch('/api/apsis/ui-mode', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ action: 'setUiMode', mode: 'native' }),
            })
            return { ok: r.ok, status: r.status }
          })
          expect(toNativeRes.ok).toBe(true)

          await page.waitForFunction(
            () =>
              document.querySelector('[data-apsis-root-shell]') === null &&
              document.querySelectorAll('style[data-apsis-style]').length === 0,
            undefined,
            { timeout: 15_000 },
          )
          await dismissInitialPreviewModal(page)

          const returnBtn = page.locator('[data-apsis-return-btn="sidebar"]').first()
          await returnBtn.waitFor({ state: 'visible', timeout: 15_000 })
          expect(await returnBtn.isVisible()).toBe(true)

          // 3. Click native sidebar return button -> Apsis shell returns cleanly & return button count drops to 0
          await returnBtn.click()
          await waitForApsisReady(page)

          await page.waitForFunction(
            () => document.querySelectorAll('[data-apsis-return-btn="sidebar"]').length === 0,
            undefined,
            { timeout: 10_000 },
          )
          expect(await page.locator('[data-apsis-root-shell="active"]').count()).toBe(1)
          expect(await page.locator('[data-apsis-return-btn="sidebar"]').count()).toBe(0)
          expect(consoleErrors).toEqual([])
          expect(pageErrors).toEqual([])
        } finally {
          await context.close()
        }
      } finally {
        await host.stop()
      }
    },
    90_000,
  )
})
