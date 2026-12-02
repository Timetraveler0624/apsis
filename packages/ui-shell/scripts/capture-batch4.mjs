#!/usr/bin/env node
/**
 * Phase 4 Batch 4 ("Full-Viewport Settings Page") dual-viewport visual capture,
 * automated DOM/theme/contrast verification, and isolated live-host regression harness.
 *
 * Output directory: `D:\workspace\agy_workspace\Apsis\collab\design\snaps\batch-4\`
 */

import { execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const __filename = fileURLToPath(import.meta.url)
const PACKAGE_ROOT = resolve(__filename, '..', '..')
const REPO_ROOT = resolve(PACKAGE_ROOT, '..', '..')
const APSIS_ROOT = resolve(REPO_ROOT, '..')
const OUTPUT_DIR = resolve(APSIS_ROOT, 'collab', 'design', 'snaps', 'batch-4')
const SHOWCASE_CONFIG = resolve(PACKAGE_ROOT, 'showcase', 'vite.config.ts')
const PREPARE_FONTS_SCRIPT = resolve(PACKAGE_ROOT, 'scripts', 'prepare-fonts.mjs')
const PREPARE_BACKDROPS_SCRIPT = resolve(PACKAGE_ROOT, 'scripts', 'prepare-backdrops.mjs')
const CHECK_TOKENS_SCRIPT = resolve(PACKAGE_ROOT, 'scripts', 'check-tokens.mjs')
const HOST_APP_DIR = resolve(REPO_ROOT, 'apps', 'host')

const CHROMIUM_ARGS = [
  '--no-sandbox',
  '--disable-gpu-sandbox',
  '--ignore-gpu-blocklist',
]

function resolveChromiumExecutable() {
  const envPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  if (envPath && existsSync(envPath)) return envPath

  try {
    const defaultPath = chromium.executablePath()
    if (defaultPath && existsSync(defaultPath)) return defaultPath
  } catch {
    // Fall back to cache scanning below
  }

  const cacheCandidates = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'ms-playwright') : null,
    join(homedir(), '.cache', 'ms-playwright'),
  ].filter(Boolean)

  for (const cacheDir of cacheCandidates) {
    if (!existsSync(cacheDir)) continue
    const entries = readdirSync(cacheDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && /^chromium-\d+$/.test(e.name))
      .sort((a, b) => Number.parseInt(b.name.slice(9), 10) - Number.parseInt(a.name.slice(9), 10))
    for (const entry of entries) {
      for (const rel of [
        ['chrome-win64', 'chrome.exe'],
        ['chrome-win', 'chrome.exe'],
        ['chrome-linux64', 'chrome'],
        ['chrome-linux', 'chrome'],
      ]) {
        const candidate = join(cacheDir, entry.name, ...rel)
        if (existsSync(candidate)) return candidate
      }
    }
  }

  for (const candidate of [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ]) {
    if (existsSync(candidate)) return candidate
  }

  throw new Error('Unable to locate Chromium/Edge executable for playwright-core.')
}

function resolveTsxCli() {
  for (const candidate of [
    join(HOST_APP_DIR, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
  ]) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error('Unable to locate tsx CLI.')
}

function readPngDimensions(filePath) {
  const buf = readFileSync(filePath)
  if (buf.length < 24 || buf.toString('ascii', 1, 4) !== 'PNG') return null
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

function parseRgb(str) {
  const raw = str || ''
  const rgbMatch = /rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/i.exec(raw)
  if (rgbMatch) {
    return [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])]
  }
  const srgbMatch =
    /color\(\s*srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)/i.exec(raw)
  if (srgbMatch) {
    return [
      Number(srgbMatch[1]) * 255,
      Number(srgbMatch[2]) * 255,
      Number(srgbMatch[3]) * 255,
    ]
  }
  return null
}

function relativeLuminance(rgb) {
  if (!rgb) return null
  const [r, g, b] = rgb.map(v => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrastRatio(rgbA, rgbB) {
  const lA = relativeLuminance(rgbA)
  const lB = relativeLuminance(rgbB)
  if (lA === null || lB === null) return null
  const hi = Math.max(lA, lB)
  const lo = Math.min(lA, lB)
  return Number(((hi + 0.05) / (lo + 0.05)).toFixed(2))
}

async function waitStable(page, ms = 350) {
  await page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) {
      await document.fonts.ready
    }
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))
  })
  await page.waitForTimeout(ms)
}

function runTokenLint() {
  const out = execFileSync(process.execPath, [CHECK_TOKENS_SCRIPT], {
    cwd: PACKAGE_ROOT,
    encoding: 'utf8',
  }).trim()
  return { passed: /PASS:.*0 violations/i.test(out), output: out }
}

function attachErrorCollectors(page) {
  const consoleErrors = []
  const pageErrors = []
  const failedRequests = []

  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', err => {
    pageErrors.push(err instanceof Error ? err.message : String(err))
  })
  page.on('requestfailed', req => {
    failedRequests.push(`${req.method()} ${req.url()} (${req.failure()?.errorText ?? 'failed'})`)
  })
  page.on('response', res => {
    if (res.status() >= 400) {
      failedRequests.push(`${res.status()} ${res.url()}`)
    }
  })

  return {
    allErrors: () => [
      ...consoleErrors.map(e => `console.error: ${e}`),
      ...pageErrors.map(e => `pageerror: ${e}`),
      ...failedRequests.map(e => `network: ${e}`),
    ],
  }
}

async function measurePageStyles(page) {
  return page.evaluate(() => {
    const appEl = document.querySelector('[data-apsis-root-shell]')
    const sectionEl = document.querySelector('[data-apsis-settings-section]')
    const headingEl = sectionEl?.querySelector('h2') ?? null
    const appStyle = appEl ? getComputedStyle(appEl) : null
    const headingStyle = headingEl ? getComputedStyle(headingEl) : null
    const rootStyle = getComputedStyle(document.documentElement)
    return {
      themeAttr: document.documentElement.getAttribute('data-apsis-theme'),
      canvasBg: appStyle?.backgroundColor ?? null,
      textColor: headingStyle?.color ?? appStyle?.color ?? null,
      fontFamily: appStyle?.fontFamily ?? null,
      fontSize: appStyle?.fontSize ?? null,
      apsisCanvasToken: rootStyle.getPropertyValue('--apsis-canvas').trim(),
    }
  })
}

async function runTargetAShowcase(executablePath) {
  execFileSync(process.execPath, [PREPARE_FONTS_SCRIPT], { cwd: PACKAGE_ROOT, stdio: 'pipe' })
  execFileSync(process.execPath, [PREPARE_BACKDROPS_SCRIPT], { cwd: PACKAGE_ROOT, stdio: 'pipe' })

  const viteServer = await createServer({
    configFile: SHOWCASE_CONFIG,
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    logLevel: 'silent',
  })
  await viteServer.listen()
  const addr = viteServer.httpServer.address()
  const baseUrl = `http://127.0.0.1:${addr.port}`

  const report = {
    target: 'showcase',
    baseUrl,
    screenshots: [],
    assertions: {
      themeContrasts: {},
    },
    errors: [],
  }

  let browser = null
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: CHROMIUM_ARGS,
    })

    const shots = [
      {
        file: '01_appearance_nord_1360x860.png',
        w: 1360,
        h: 860,
        query: 'batch=4&capture=1&section=appearance&theme=nord&locale=zh',
        checkDefaultAppearance: true,
      },
      {
        file: '02_appearance_nord_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=4&capture=1&section=appearance&theme=nord&locale=zh',
        auditThemeContrast: 'nord',
      },
      {
        file: '03_appearance_window_env_real_weather_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=4&capture=1&section=appearance&theme=nord&locale=zh&realWeather=1',
        expandRealWeather: true,
      },
      {
        file: '04_theme_neutral_gray_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=4&capture=1&section=appearance&theme=neutral-gray&locale=zh',
        auditThemeContrast: 'neutral-gray',
      },
      {
        file: '05_theme_warm_charcoal_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=4&capture=1&section=appearance&theme=warm-charcoal&locale=zh',
        auditThemeContrast: 'warm-charcoal',
      },
      {
        file: '06_theme_blue_hour_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=4&capture=1&section=appearance&theme=blue-hour&locale=zh',
        auditThemeContrast: 'blue-hour',
      },
      {
        file: '07_theme_ink_teal_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=4&capture=1&section=appearance&theme=ink-teal&locale=zh',
        auditThemeContrast: 'ink-teal',
      },
      {
        file: '08_models_providers_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=4&capture=1&section=models&theme=nord&locale=zh',
        expandFirstProvider: true,
      },
      {
        file: '09_web_search_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=4&capture=1&section=web&theme=nord&locale=zh',
        runWebProbeAndTest: true,
      },
      {
        file: '10_memory_downloading_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=4&capture=1&section=memory&scenario=downloading&theme=nord&locale=zh',
      },
      {
        file: '11_budget_ledger_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=4&capture=1&section=budget&theme=nord&locale=zh',
      },
      {
        file: '12_hotkeys_desktop_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=4&capture=1&section=hotkeys&scenario=desktop&theme=nord&locale=zh',
      },
      {
        file: '13_hotkeys_browser_1360x860.png',
        w: 1360,
        h: 860,
        query: 'batch=4&capture=1&section=hotkeys&scenario=browser&theme=nord&locale=zh',
      },
      {
        file: '14_plugins_advanced_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=4&capture=1&section=plugins&theme=nord&locale=zh',
      },
      {
        file: '15_error_state_1360x860.png',
        w: 1360,
        h: 860,
        query: 'batch=4&capture=1&section=models&scenario=error&theme=nord&locale=zh',
      },
      {
        file: '16_appearance_en_1360x860.png',
        w: 1360,
        h: 860,
        query: 'batch=4&capture=1&section=appearance&theme=nord&locale=en',
      },
    ]

    for (const shot of shots) {
      const ctx = await browser.newContext({
        viewport: { width: shot.w, height: shot.h },
        deviceScaleFactor: 1,
      })
      const page = await ctx.newPage()
      const collector = attachErrorCollectors(page)

      await page.goto(`${baseUrl}/?${shot.query}`, { waitUntil: 'networkidle' })
      await page.waitForSelector('[data-apsis-settings-section]', { timeout: 15_000 })
      await waitStable(page, 300)

      if (shot.checkDefaultAppearance) {
        // Assert all 10 theme swatches have distinct computed backgroundColor & reference city hidden by default
        const appearanceAudit = await page.evaluate(() => {
          const swatches = Array.from(
            document.querySelectorAll('[data-apsis-theme-option] [data-apsis-theme]'),
          )
          const swatchColors = swatches.map(el => {
            const cs = getComputedStyle(el)
            return {
              id: el.getAttribute('data-apsis-theme'),
              canvas: cs.getPropertyValue('--apsis-canvas').trim(),
              bgImage: cs.backgroundImage,
            }
          })
          const uniqueBgCount = new Set(swatchColors.map(s => s.bgImage).filter(v => v && v !== 'none')).size
          const uniqueCanvasCount = new Set(swatchColors.map(s => s.canvas).filter(Boolean)).size
          const refCityCount = document.querySelectorAll('[data-testid="reference-city-console"]').length
          const devBarCount = document.querySelectorAll('[data-apsis-showcase-devbar="true"]').length
          const navItems = Array.from(document.querySelectorAll('[data-apsis-settings-nav-item]')).map(el => {
            const r = el.getBoundingClientRect()
            const svg = el.querySelector('svg')
            const sr = svg ? svg.getBoundingClientRect() : null
            return {
              id: el.getAttribute('data-apsis-settings-nav-item'),
              top: r.top,
              bottom: r.bottom,
              height: r.height,
              svgWidth: sr ? sr.width : 0,
              svgHeight: sr ? sr.height : 0,
            }
          })
          const maxNavItemHeight = navItems.reduce((m, item) => Math.max(m, item.height), 0)
          const maxNavSvgDim = navItems.reduce((m, item) => Math.max(m, item.svgWidth, item.svgHeight), 0)
          let navItemsOverlap = false
          for (let i = 1; i < navItems.length; i++) {
            if (navItems[i].top < navItems[i - 1].bottom - 0.5) navItemsOverlap = true
          }
          return {
            swatchCount: swatchColors.length,
            uniqueBgCount,
            uniqueCanvasCount,
            swatchColors,
            referenceCityCountWhenDefault: refCityCount,
            devBarCount,
            navItemCount: navItems.length,
            maxNavItemHeight,
            maxNavSvgDim,
            navItemsOverlap,
          }
        })
        report.assertions.defaultAppearance = appearanceAudit
      }

      if (shot.expandRealWeather) {
        const consoleEl = page.locator('[data-testid="reference-city-console"]')
        await consoleEl.waitFor({ state: 'visible', timeout: 8_000 })
        await consoleEl.scrollIntoViewIfNeeded()
        await waitStable(page, 180)
        const cityInput = page.locator('[data-testid="reference-city-input"]')
        await cityInput.click()
        await waitStable(page, 220)
        const realWeatherAudit = await page.evaluate(() => {
          const visible = Boolean(document.querySelector('[data-testid="reference-city-console"]'))
          const options = document.querySelectorAll(
            '[data-testid="reference-city-console"] [role="listbox"] [role="option"]',
          ).length
          return { referenceCityVisibleWhenReal: visible, autocompleteOptionCount: options }
        })
        report.assertions.realWeatherConsole = realWeatherAudit
      }

      if (shot.expandFirstProvider) {
        const firstExpand = page.locator('[data-testid^="provider-expand-"]').first()
        if (await firstExpand.isVisible().catch(() => false)) {
          await firstExpand.click()
          await waitStable(page, 240)
        }
        const modelsAudit = await page.evaluate(() => ({
          expandedEditors: document.querySelectorAll('[data-testid^="provider-editor-"]').length,
          hasOrganizerSlot: Boolean(document.querySelector('[data-testid="aux-slot-organizer"]')),
          hasJudgeSlot: Boolean(document.querySelector('[data-testid="aux-slot-judge"]')),
        }))
        report.assertions.modelsExpanded = modelsAudit
      }

      if (shot.runWebProbeAndTest) {
        const probeBtn = page.locator('[data-testid="web-probe-route-btn"]')
        if (await probeBtn.isVisible().catch(() => false)) {
          await probeBtn.click()
          await waitStable(page, 200)
        }
        const testBtn = page.locator('[data-testid="web-test-search-btn"]')
        if (await testBtn.isVisible().catch(() => false)) {
          await testBtn.click()
          await waitStable(page, 240)
        }
        report.assertions.webProbeAndTest = await page.evaluate(() => ({
          hasProbeResult: Boolean(document.querySelector('[data-testid="web-probe-result"]')),
          hasTestResult: Boolean(document.querySelector('[data-testid="web-test-result"]')),
        }))
      }

      if (shot.auditThemeContrast) {
        const metrics = await measurePageStyles(page)
        const ratio = contrastRatio(parseRgb(metrics.textColor), parseRgb(metrics.canvasBg))
        report.assertions.themeContrasts[shot.auditThemeContrast] = {
          ...metrics,
          contrastRatio: ratio,
        }
      }

      const outPath = join(OUTPUT_DIR, shot.file)
      await page.screenshot({ path: outPath })
      const dims = readPngDimensions(outPath)
      const errs = collector.allErrors()
      report.screenshots.push({
        file: shot.file,
        width: dims?.width,
        height: dims?.height,
        errors: errs.length,
      })
      if (errs.length > 0) {
        report.errors.push({ file: shot.file, errs })
      }
      await ctx.close()
    }
  } finally {
    if (browser) await browser.close().catch(() => {})
    await viteServer.close().catch(() => {})
  }

  return report
}

async function runTargetBLiveHost(executablePath) {
  const tsxCli = resolveTsxCli()
  const runnerDir = mkdtempSync(join(tmpdir(), 'apsis-b4-live-runner-'))
  const runnerScript = join(runnerDir, 'boot.ts')
  let child = null
  let browser = null

  const report = {
    target: 'live-host',
    screenshots: [],
    assertions: {},
    errors: [],
  }

  try {
    writeFileSync(
      runnerScript,
      `
import { bootApsisHost } from '${join(HOST_APP_DIR, 'src', 'index.ts').replace(/\\/g, '/')}';
async function main() {
  const host = await bootApsisHost({
    mode: 'clean',
    port: 0,
    openBrowser: false,
  });
  process.stdout.write('__LIVE_READY__' + JSON.stringify({ entryUrl: host.entryUrl, url: host.url }) + '\\n');
  process.stdin.resume();
  process.stdin.on('data', async (buf) => {
    if (String(buf).includes('STOP')) {
      await host.stop();
      process.exit(0);
    }
  });
}
main().catch((err) => { console.error(err); process.exit(1); });
`,
      'utf8',
    )

    child = spawn(process.execPath, [tsxCli, runnerScript], {
      cwd: HOST_APP_DIR,
      env: { ...process.env, DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY || 'sk-apsis-b4-offline' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    const hostInfo = await new Promise((resolveInfo, rejectInfo) => {
      let stdout = ''
      let stderr = ''
      let settled = false
      const settle = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn(value)
      }
      const timer = setTimeout(() => {
        settle(rejectInfo, new Error(`Host boot timeout. stderr=${stderr}`))
      }, 30_000)
      child.stdout.on('data', chunk => {
        stdout += String(chunk)
        const readyIdx = stdout.indexOf('__LIVE_READY__')
        if (readyIdx === -1) return
        const afterMarker = stdout.slice(readyIdx + '__LIVE_READY__'.length)
        const nlIdx = afterMarker.indexOf('\n')
        if (nlIdx === -1) return
        const rawJson = afterMarker.slice(0, nlIdx).replace(/\r$/, '')
        try {
          settle(resolveInfo, JSON.parse(rawJson))
        } catch (err) {
          settle(rejectInfo, new Error(`Malformed __LIVE_READY__ line: ${rawJson} (${err})`))
        }
      })
      child.stderr.on('data', chunk => {
        stderr += String(chunk)
      })
      child.on('error', err => {
        settle(rejectInfo, new Error(`Host spawn error: ${err instanceof Error ? err.message : String(err)}`))
      })
      child.on('exit', code => {
        settle(rejectInfo, new Error(`Host exited early (${code}): ${stderr}`))
      })
    })

    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: CHROMIUM_ARGS,
    })

    for (const vp of [
      { file: 'live-host-settings-1360x860.png', w: 1360, h: 860 },
      { file: 'live-host-settings-2560x1440.png', w: 2560, h: 1440 },
    ]) {
      const ctx = await browser.newContext({
        viewport: { width: vp.w, height: vp.h },
        deviceScaleFactor: 1,
        locale: 'zh-CN',
      })
      try {
        const page = await ctx.newPage()
        const errs = []
        page.on('console', m => {
          if (m.type() === 'error') errs.push(`console.error: ${m.text()}`)
        })
        page.on('pageerror', e => errs.push(`pageerror: ${e.message}`))

        await page.goto(hostInfo.entryUrl, { waitUntil: 'domcontentloaded' })
        await page.waitForSelector('textarea, [contenteditable="true"]', { timeout: 25_000 })

        const hasApsis = await page.evaluate(() => Boolean(document.querySelector('[data-apsis-root-shell="active"]')))
        if (!hasApsis) {
          const enableRes = await page.evaluate(async () => {
            const r = await fetch('/api/apsis/ui-mode', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ action: 'setUiMode', mode: 'apsis' }),
            })
            return { status: r.status, ok: r.ok, body: await r.json().catch(() => null) }
          })
          if (!enableRes.ok) {
            throw new Error(`Failed to enable apsis mode: ${JSON.stringify(enableRes)}`)
          }
        }

        await page.waitForSelector('[data-apsis-root-shell="active"]', { timeout: 25_000 })
        await page.waitForSelector('[data-apsis-left-rail="true"]', { timeout: 25_000 })

        // Dismiss any first-run preview modals cleanly
        for (let step = 0; step < 4; step++) {
          const modal = page.locator('[role="dialog"][aria-modal="true"]:not([data-shortcut-modal="settings"])').first()
          if (!(await modal.isVisible().catch(() => false))) break
          const dismissBtn = modal
            .locator('button', { hasText: /^(?:继续|Continue|稍后配置|Configure later|跳过|Skip|关闭|Close)$/i })
            .first()
          if (await dismissBtn.isVisible().catch(() => false)) {
            await dismissBtn.click().catch(() => {})
          } else {
            await page.keyboard.press('Escape')
          }
          await page.waitForTimeout(200)
        }

        // Click left-rail Settings button -> opens Settings page in posture="page"
        await page.locator('[data-apsis-rail-id="settings"]').first().click()
        await page.waitForSelector('[data-apsis-settings-section="appearance"]', { timeout: 10_000 })
        await waitStable(page, 400)

        // Check GET /api/apsis/ui-shell/weather while enabled
        const weatherBefore = await page.evaluate(async () => {
          const r = await fetch('/api/apsis/ui-shell/weather', { credentials: 'same-origin' })
          return { status: r.status, body: await r.json().catch(() => null) }
        })

        // Test live theme switch (`warm-charcoal` -> verify DOM + style -> restore `nord`)
        const beforeBg = await page.evaluate(() =>
          getComputedStyle(document.querySelector('[data-apsis-root-shell="active"]')).backgroundColor,
        )
        await page.locator('[data-apsis-theme-option="warm-charcoal"]').click()
        await waitStable(page, 180)
        const warmCheck = await page.evaluate(() => ({
          themeAttr: document.documentElement.dataset.apsisTheme ?? null,
          bg: getComputedStyle(document.querySelector('[data-apsis-root-shell="active"]')).backgroundColor,
        }))
        await page.locator('[data-apsis-theme-option="nord"]').click()
        await waitStable(page, 220)

        const posture = await page.evaluate(
          () => document.querySelector('[data-apsis-root-shell="active"]')?.getAttribute('data-apsis-posture') ?? null,
        )

        const outPath = join(OUTPUT_DIR, vp.file)
        await page.screenshot({ path: outPath })
        const dims = readPngDimensions(outPath)
        report.assertions[vp.file] = {
          posture,
          weatherHttpStatus: weatherBefore.status,
          weatherEnabled: weatherBefore.body?.enabled ?? null,
          weatherFeedCity: weatherBefore.body?.feed?.city ?? null,
          themeSwitchWorked: warmCheck.themeAttr === 'warm-charcoal' && warmCheck.bg !== beforeBg,
          beforeBg,
          warmCharcoalBg: warmCheck.bg,
        }

        // Verify zero-residue hot-disable back to Native UI & re-enable on 1360 run (collecting any errors across the full phase!)
        if (vp.w === 1360) {
          const res = await page.evaluate(async () => {
            const r = await fetch('/api/apsis/ui-mode', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ action: 'setUiMode', mode: 'native' }),
            })
            return { status: r.status, ok: r.ok }
          })
          await page.waitForFunction(
            () =>
              document.querySelector('[data-apsis-root-shell]') === null &&
              document.querySelectorAll('style[data-apsis-style]').length === 0,
            { timeout: 15_000 },
          )
          const weatherAfterResp = await ctx.request.get(
            new URL('/api/apsis/ui-shell/weather', hostInfo.url).toString(),
          )
          const weatherAfterDisable = weatherAfterResp.status()
          const residue = await page.evaluate(() => ({
            rootShellCount: document.querySelectorAll('[data-apsis-root-shell]').length,
            apsisStyleCount: document.querySelectorAll('style[data-apsis-style]').length,
            apsisThemeAttr: document.documentElement.getAttribute('data-apsis-theme'),
            sansOverride: document.documentElement.style.getPropertyValue('--apsis-font-sans-override'),
            monoOverride: document.documentElement.style.getPropertyValue('--apsis-font-mono-override'),
            bodySizeOverride: document.documentElement.style.getPropertyValue('--apsis-body-font-size-override'),
            codeSizeOverride: document.documentElement.style.getPropertyValue('--apsis-code-font-size-override'),
          }))
          report.assertions.hotDisableToNative = {
            api: res,
            residue,
            weatherStatusAfterDisable: weatherAfterDisable,
          }
          // Restore apsis mode for the 2560 capture
          await page.evaluate(async () => {
            await fetch('/api/apsis/ui-mode', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ action: 'setUiMode', mode: 'apsis' }),
            })
          })
          await page.waitForSelector('[data-apsis-root-shell="active"]', { timeout: 15_000 })
        }

        report.screenshots.push({ file: vp.file, width: dims?.width, height: dims?.height, errors: errs.length })
        if (errs.length > 0) report.errors.push({ file: vp.file, errs })
      } finally {
        await ctx.close().catch(() => {})
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (child && child.exitCode === null && child.signalCode === null) {
      const waitForExit = (ms) =>
        new Promise(resolveExit => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolveExit()
            return
          }
          const killTimer = setTimeout(resolveExit, ms)
          child.once('exit', () => {
            clearTimeout(killTimer)
            resolveExit()
          })
        })
      try {
        child.stdin?.write('STOP\n')
      } catch {}
      await waitForExit(2_500)
      if (child.exitCode === null && child.signalCode === null) {
        if (process.platform === 'win32' && child.pid) {
          try {
            execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
            })
          } catch {}
        } else {
          try {
            child.kill('SIGKILL')
          } catch {}
        }
        await waitForExit(2_000)
      }
    }
    try {
      rmSync(runnerDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 })
    } catch {}
  }

  return report
}

async function main() {
  mkdirSync(OUTPUT_DIR, { recursive: true })
  const tokenLint = runTokenLint()
  const executablePath = resolveChromiumExecutable()
  console.log(`[capture-batch4] Browser: ${executablePath}`)
  console.log(`[capture-batch4] Token lint: ${tokenLint.output}`)

  const targetA = await runTargetAShowcase(executablePath)
  const targetB = await runTargetBLiveHost(executablePath)

  const summary = {
    generatedAt: new Date().toISOString(),
    outputDir: OUTPUT_DIR,
    tokenLint,
    targetA,
    targetB,
  }
  writeFileSync(join(OUTPUT_DIR, 'report.json'), JSON.stringify(summary, null, 2), 'utf8')
  console.log(JSON.stringify(summary, null, 2))

  const failures = []
  if (!tokenLint.passed) failures.push('tokenLint failed')
  if (targetA.errors.length > 0) failures.push(`targetA errors: ${targetA.errors.length}`)
  if (targetB.errors.length > 0) failures.push(`targetB errors: ${targetB.errors.length}`)

  const defApp = targetA.assertions.defaultAppearance
  if (
    !defApp ||
    defApp.swatchCount !== 10 ||
    defApp.uniqueBgCount !== 10 ||
    defApp.uniqueCanvasCount !== 10
  ) {
    failures.push(`Expected 10 distinct theme swatches, got ${JSON.stringify(defApp)}`)
  }
  if (defApp?.referenceCityCountWhenDefault !== 0) {
    failures.push(`Reference city should be hidden by default (got ${defApp?.referenceCityCountWhenDefault})`)
  }
  if (defApp?.devBarCount !== 0) {
    failures.push('Dev switcher bar should be hidden when capture=1')
  }
  if (
    defApp?.navItemCount !== 7 ||
    (defApp?.maxNavItemHeight ?? 999) > 48 ||
    (defApp?.maxNavSvgDim ?? 999) > 24 ||
    defApp?.navItemsOverlap
  ) {
    failures.push(`Settings nav geometry/icon audit failed: ${JSON.stringify(defApp)}`)
  }

  const rw = targetA.assertions.realWeatherConsole
  if (!rw?.referenceCityVisibleWhenReal || (rw?.autocompleteOptionCount ?? 0) < 1) {
    failures.push(`Real weather autocomplete check failed: ${JSON.stringify(rw)}`)
  }

  const modelsExp = targetA.assertions.modelsExpanded
  if (
    !modelsExp ||
    (modelsExp.expandedEditors ?? 0) < 1 ||
    !modelsExp.hasOrganizerSlot ||
    !modelsExp.hasJudgeSlot
  ) {
    failures.push(`Models inline editor / auxiliary slots check failed: ${JSON.stringify(modelsExp)}`)
  }

  const webCheck = targetA.assertions.webProbeAndTest
  if (!webCheck || !webCheck.hasProbeResult || !webCheck.hasTestResult) {
    failures.push(`Web Search probe/test check failed: ${JSON.stringify(webCheck)}`)
  }

  for (const [themeId, entry] of Object.entries(targetA.assertions.themeContrasts ?? {})) {
    if (!entry.fontFamily || (entry.contrastRatio ?? 0) < 4.5) {
      failures.push(`Low contrast or missing font on theme "${themeId}": ${JSON.stringify(entry)}`)
    }
  }

  for (const vpFile of ['live-host-settings-1360x860.png', 'live-host-settings-2560x1440.png']) {
    const live = targetB.assertions[vpFile]
    if (
      !live ||
      live.posture !== 'page' ||
      live.weatherHttpStatus !== 200 ||
      live.weatherEnabled !== false ||
      live.weatherFeedCity !== null ||
      !live.themeSwitchWorked
    ) {
      failures.push(`Live host check failed for ${vpFile}: ${JSON.stringify(live)}`)
    }
  }

  const hd = targetB.assertions.hotDisableToNative
  if (
    !hd ||
    hd.residue?.rootShellCount !== 0 ||
    hd.residue?.apsisStyleCount !== 0 ||
    hd.residue?.apsisThemeAttr !== null ||
    hd.residue?.sansOverride !== '' ||
    hd.residue?.monoOverride !== '' ||
    hd.residue?.bodySizeOverride !== '' ||
    hd.residue?.codeSizeOverride !== '' ||
    hd.weatherStatusAfterDisable !== 404
  ) {
    failures.push(`Live host hot-disable cleanup failed: ${JSON.stringify(hd)}`)
  }

  if (failures.length > 0) {
    console.error('[capture-batch4] FAILED assertions:', failures)
    process.exit(1)
  }
  console.log('[capture-batch4] ALL 18 SCREENSHOTS AND ASSERTIONS PASSED!')
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
