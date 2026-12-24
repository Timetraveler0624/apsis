#!/usr/bin/env node
/**
 * Phase 4 Post-Batch-6 Live Polish visual verification & programmatic DOM/geometry/motion harness.
 *
 * Captures 11 Live Host screenshots (+ 1 bonus Settings switches closeup) at 1360x860 plus
 * runs programmatic assertions for:
 *   - Hero chat <-> task zero horizontal shift (<= 1px) on Mode+Memory & workspace chip below composer
 *   - Hero downward `+` (ApsisAttachMenu) and `/` ([data-composer-overlay]) zero clipping
 *   - Smooth rightbar fullscreen enter/exit transitions (1360 float & 2560 docked, no float-enter replay)
 *   - Native DSH `[data-apsis-return-btn="sidebar"]` zero residue in Apsis, visible in Native, clean round-trip
 *   - Zero pageErrors across the full run
 *
 * Output directory: `D:\workspace\agy_workspace\Apsis\collab\design\snaps\phase4-polish\`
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
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const __filename = fileURLToPath(import.meta.url)
const PACKAGE_ROOT = resolve(__filename, '..', '..')
const REPO_ROOT = resolve(PACKAGE_ROOT, '..', '..')
const APSIS_ROOT = resolve(REPO_ROOT, '..')
const OUTPUT_DIR = resolve(APSIS_ROOT, 'collab', 'design', 'snaps', 'phase4-polish')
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

function resolveTsxLoaderUrl() {
  for (const pkgJson of [
    join(HOST_APP_DIR, 'package.json'),
    join(PACKAGE_ROOT, 'package.json'),
    join(REPO_ROOT, 'package.json'),
  ]) {
    if (!existsSync(pkgJson)) continue
    try {
      const req = createRequire(pkgJson)
      return pathToFileURL(req.resolve('tsx')).href
    } catch {
      // Try next workspace package manifest
    }
  }
  throw new Error('Unable to resolve tsx loader module via createRequire.')
}

function readPngDimensions(filePath) {
  const buf = readFileSync(filePath)
  if (buf.length < 24 || buf.toString('ascii', 1, 4) !== 'PNG') return null
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

function runTokenLint() {
  const out = execFileSync(process.execPath, [CHECK_TOKENS_SCRIPT], {
    cwd: PACKAGE_ROOT,
    encoding: 'utf8',
  }).trim()
  return { passed: /PASS:.*0 violations/i.test(out), output: out }
}

async function waitStable(page, ms = 320) {
  await page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) {
      await document.fonts.ready
    }
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))
  })
  await page.waitForTimeout(ms)
}

async function dismissOnboardingModals(page) {
  for (let step = 0; step < 5; step += 1) {
    const modal = page
      .locator('[role="dialog"][aria-modal="true"]:not([data-shortcut-modal="settings"])')
      .first()
    if (!(await modal.isVisible().catch(() => false))) break
    const dismissBtn = modal
      .locator('button', {
        hasText: /^(?:继续|Continue|稍后配置|Configure later|跳过|Skip|关闭|Close)$/i,
      })
      .first()
    if (await dismissBtn.isVisible().catch(() => false)) {
      await dismissBtn.click().catch(() => {})
    } else {
      await page.keyboard.press('Escape')
    }
    await page.waitForTimeout(200)
  }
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
    const errText = req.failure()?.errorText ?? 'failed'
    if (errText === 'net::ERR_ABORTED') return
    failedRequests.push(`${req.method()} ${req.url()} (${errText})`)
  })
  page.on('response', res => {
    if (res.status() >= 400) {
      failedRequests.push(`${res.status()} ${res.url()}`)
    }
  })

  return {
    consoleErrors: () => [...consoleErrors],
    pageErrors: () => [...pageErrors],
    failedRequests: () => [...failedRequests],
    allErrors: () => [
      ...consoleErrors.map(e => `console.error: ${e}`),
      ...pageErrors.map(e => `pageerror: ${e}`),
      ...failedRequests.map(e => `network: ${e}`),
    ],
  }
}

// ---------------------------------------------------------------------------
// Target 1: Isolated Live Host Polish Visual Verification (1360x860)
// ---------------------------------------------------------------------------

async function runLiveHostPolishAudit(executablePath) {
  const tsxLoaderUrl = resolveTsxLoaderUrl()
  const runnerDir = mkdtempSync(join(tmpdir(), 'apsis-polish-live-runner-'))
  const runnerScript = join(runnerDir, 'boot.ts')
  let child = null
  let browser = null

  const report = {
    target: 'live-host-polish',
    viewport: '1360x860',
    screenshots: [],
    assertions: {},
    errors: [],
    pageErrorsCount: 0,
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
  let shuttingDown = false;
  const shutdown = async (code: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await host.stop();
    } catch {
      // Ignore secondary stop errors during teardown.
    }
    process.exit(code);
  };
  process.on('SIGTERM', () => { void shutdown(0); });
  process.on('SIGINT', () => { void shutdown(0); });
  process.stdin.on('end', () => { void shutdown(0); });
  process.stdin.on('close', () => { void shutdown(0); });

  process.stdout.write('__LIVE_READY__' + JSON.stringify({ entryUrl: host.entryUrl, url: host.url }) + '\\n');
  process.stdin.resume();
  let bufText = '';
  process.stdin.on('data', async (chunk) => {
    bufText += String(chunk);
    const lines = bufText.split(/\\r?\\n/);
    bufText = lines.pop() ?? '';
    for (const rawLine of lines) {
      if (rawLine.trim() === 'STOP') {
        await shutdown(0);
      }
    }
  });
}
main().catch((err) => { console.error(err); process.exit(1); });
`,
      'utf8',
    )

    child = spawn(process.execPath, ['--import', tsxLoaderUrl, runnerScript], {
      cwd: HOST_APP_DIR,
      env: {
        ...process.env,
        DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY || 'sk-apsis-polish-offline',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let stdoutAccum = ''
    let stderrAccum = ''
    const hostInfo = await new Promise((resolveMarker, rejectMarker) => {
      let settled = false
      const settle = (fn, val) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn(val)
      }
      const timer = setTimeout(() => {
        settle(rejectMarker, new Error(`Timeout waiting for __LIVE_READY__. stderr=${stderrAccum}`))
      }, 35_000)

      child.stdout.on('data', chunk => {
        stdoutAccum += String(chunk)
        const idx = stdoutAccum.indexOf('__LIVE_READY__')
        if (idx === -1) return
        const after = stdoutAccum.slice(idx + '__LIVE_READY__'.length)
        const nlIdx = after.indexOf('\n')
        if (nlIdx === -1) return
        const rawJson = after.slice(0, nlIdx).replace(/\r$/, '')
        try {
          settle(resolveMarker, JSON.parse(rawJson))
        } catch (err) {
          settle(rejectMarker, new Error(`Malformed __LIVE_READY__: ${rawJson} (${err})`))
        }
      })
      child.stderr.on('data', chunk => {
        stderrAccum += String(chunk)
      })
      child.on('error', err => {
        settle(rejectMarker, new Error(`Host spawn error: ${err instanceof Error ? err.message : String(err)}`))
      })
      child.on('exit', code => {
        settle(rejectMarker, new Error(`Host exited early (${code}): ${stderrAccum}`))
      })
    })

    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: CHROMIUM_ARGS,
    })

    const ctx = await browser.newContext({
      viewport: { width: 1360, height: 860 },
      deviceScaleFactor: 1,
      locale: 'zh-CN',
    })
    try {
      const page = await ctx.newPage()
      const collector = attachErrorCollectors(page)
      const apiUrl = p => new URL(p, hostInfo.url).toString()

      const snap = async file => {
        const outPath = join(OUTPUT_DIR, file)
        await page.screenshot({ path: outPath })
        const dims = readPngDimensions(outPath)
        report.screenshots.push({
          file,
          path: outPath,
          width: dims?.width,
          height: dims?.height,
          errorsSoFar: collector.allErrors().length,
        })
      }

      await page.goto(hostInfo.entryUrl, { waitUntil: 'domcontentloaded' })
      await page.waitForSelector('textarea, [contenteditable="true"]', { timeout: 25_000 })

      const hasApsis = await page.evaluate(() =>
        Boolean(document.querySelector('[data-apsis-root-shell="active"]')),
      )
      if (!hasApsis) {
        const enableRes = await ctx.request.post(apiUrl('/api/apsis/ui-mode'), {
          headers: { 'content-type': 'application/json' },
          data: { action: 'setUiMode', mode: 'apsis' },
        })
        if (!enableRes.ok()) {
          throw new Error(`Failed to enable apsis mode: ${enableRes.status()}`)
        }
      }

      await page.waitForSelector('[data-apsis-root-shell="active"]', { timeout: 25_000 })
      await page.waitForSelector('[data-apsis-left-rail="true"]', { timeout: 25_000 })
      await dismissOnboardingModals(page)
      await waitStable(page, 400)

      // Check zero return-button residue while Apsis shell is active
      const returnBtnCountInApsis = await page.locator('[data-apsis-return-btn="sidebar"]').count()

      // -----------------------------------------------------------------
      // Shot 01: Live Hero in `chat` mode
      // -----------------------------------------------------------------
      const chatModeBtn = page.locator('[data-apsis-home-mode-picker="true"] button[data-mode="chat"]').first()
      await chatModeBtn.waitFor({ state: 'visible', timeout: 15_000 })
      if ((await chatModeBtn.getAttribute('data-selected')) !== 'true') {
        await chatModeBtn.click()
      }
      await page.waitForSelector('[data-apsis-hero-options="true"][data-mode="chat"]', { timeout: 10_000 })
      await waitStable(page, 350)

      const measureHeroGeometry = () =>
        page.evaluate(() => {
          const heroOptions = document.querySelector('[data-apsis-hero-options="true"]')
          const composer = document.querySelector('[data-composer-card]')
          const workspaceBtn = document.querySelector(
            '[data-apsis-hero-frame="true"][data-hero="true"] [data-composer-seat] div:has(> button[aria-haspopup="menu"]:first-child):has(> [data-slot="conversation.hero.workspace"]):not(:has([data-composer-card])) > button[aria-haspopup="menu"]:first-child',
          )
          const hr = heroOptions?.getBoundingClientRect()
          const cr = composer?.getBoundingClientRect()
          const wr = workspaceBtn?.getBoundingClientRect()
          const ws = workspaceBtn ? getComputedStyle(workspaceBtn) : null
          return {
            modeAttr: heroOptions?.getAttribute('data-mode') ?? null,
            modeBox: hr
              ? {
                  x: Number(hr.x.toFixed(2)),
                  y: Number(hr.y.toFixed(2)),
                  width: Number(hr.width.toFixed(2)),
                  height: Number(hr.height.toFixed(2)),
                  centerX: Number((hr.left + hr.width / 2).toFixed(2)),
                }
              : null,
            composerBox: cr
              ? {
                  x: Number(cr.x.toFixed(2)),
                  y: Number(cr.y.toFixed(2)),
                  top: Number(cr.top.toFixed(2)),
                  bottom: Number(cr.bottom.toFixed(2)),
                  width: Number(cr.width.toFixed(2)),
                  centerX: Number((cr.left + cr.width / 2).toFixed(2)),
                }
              : null,
            workspace: wr && ws
              ? {
                  visibility: ws.visibility,
                  opacity: Number.parseFloat(ws.opacity || '1'),
                  top: Number(wr.top.toFixed(2)),
                  bottom: Number(wr.bottom.toFixed(2)),
                  width: Number(wr.width.toFixed(2)),
                  centerX: Number((wr.left + wr.width / 2).toFixed(2)),
                }
              : null,
          }
        })

      const heroChatGeo = await measureHeroGeometry()
      await snap('01_hero_chat_centered.png')

      // -----------------------------------------------------------------
      // Shot 02: Live Hero in `task` mode (Workspace glass chip centered below composer)
      // -----------------------------------------------------------------
      const taskModeBtn = page.locator('[data-apsis-home-mode-picker="true"] button[data-mode="task"]').first()
      await taskModeBtn.click()
      await page.waitForSelector('[data-apsis-hero-options="true"][data-mode="task"]', { timeout: 10_000 })
      await waitStable(page, 350)

      const heroTaskGeo = await measureHeroGeometry()
      await snap('02_hero_task_workspace_below.png')

      const modeHorizontalShiftPx =
        heroChatGeo.modeBox && heroTaskGeo.modeBox
          ? Number(Math.abs(heroChatGeo.modeBox.x - heroTaskGeo.modeBox.x).toFixed(2))
          : null
      const modeCenterSkewChatPx =
        heroChatGeo.modeBox && heroChatGeo.composerBox
          ? Number(Math.abs(heroChatGeo.modeBox.centerX - heroChatGeo.composerBox.centerX).toFixed(2))
          : null
      const modeCenterSkewTaskPx =
        heroTaskGeo.modeBox && heroTaskGeo.composerBox
          ? Number(Math.abs(heroTaskGeo.modeBox.centerX - heroTaskGeo.composerBox.centerX).toFixed(2))
          : null
      const workspaceCenterSkewTaskPx =
        heroTaskGeo.workspace && heroTaskGeo.composerBox
          ? Number(Math.abs(heroTaskGeo.workspace.centerX - heroTaskGeo.composerBox.centerX).toFixed(2))
          : null
      const workspaceBelowComposer = Boolean(
        heroTaskGeo.workspace &&
          heroTaskGeo.composerBox &&
          heroTaskGeo.workspace.top >= heroTaskGeo.composerBox.bottom - 2,
      )

      report.assertions.heroCentering = {
        chat: heroChatGeo,
        task: heroTaskGeo,
        modeHorizontalShiftPx,
        modeCenterSkewChatPx,
        modeCenterSkewTaskPx,
        workspaceCenterSkewTaskPx,
        workspaceHiddenInChat:
          heroChatGeo.workspace === null ||
          heroChatGeo.workspace.visibility === 'hidden' ||
          heroChatGeo.workspace.opacity === 0,
        workspaceVisibleInTask: Boolean(
          heroTaskGeo.workspace &&
            heroTaskGeo.workspace.visibility === 'visible' &&
            heroTaskGeo.workspace.opacity > 0.9,
        ),
        workspaceBelowComposer,
      }

      // Switch back to calm `chat` mode for clean downward popup captures
      await chatModeBtn.click()
      await page.waitForSelector('[data-apsis-hero-options="true"][data-mode="chat"]', { timeout: 10_000 })
      await waitStable(page, 250)

      // -----------------------------------------------------------------
      // Shot 03: Hero downward `+` ApsisAttachMenu
      // -----------------------------------------------------------------
      const attachTrigger = page.locator('[data-apsis-attach-menu="true"] button[aria-haspopup="menu"]').first()
      await attachTrigger.waitFor({ state: 'visible', timeout: 10_000 })
      await attachTrigger.click()
      await page.waitForSelector('[data-apsis-attach-menu="true"][data-apsis-attach-open="true"]', {
        timeout: 8_000,
      })
      await waitStable(page, 480)

      const attachAudit = await page.evaluate(() => {
        const root = document.querySelector('[data-apsis-attach-menu="true"]')
        const trigger = root?.querySelector('button[aria-haspopup="menu"]')
        const items = [...(root?.querySelectorAll('[role="menuitem"]') ?? [])]
        const tr = trigger?.getBoundingClientRect()
        const itemRects = items.map(el => {
          const r = el.getBoundingClientRect()
          return {
            label: (el.textContent ?? '').trim(),
            top: Number(r.top.toFixed(1)),
            bottom: Number(r.bottom.toFixed(1)),
            left: Number(r.left.toFixed(1)),
            right: Number(r.right.toFixed(1)),
            height: Number(r.height.toFixed(1)),
          }
        })
        const minTop = itemRects.reduce((m, r) => Math.min(m, r.top), Infinity)
        const maxBottom = itemRects.reduce((m, r) => Math.max(m, r.bottom), -Infinity)
        return {
          direction: root?.getAttribute('data-apsis-attach-direction') ?? null,
          mode: root?.getAttribute('data-apsis-attach-mode') ?? null,
          open: root?.getAttribute('data-apsis-attach-open') === 'true',
          viewportHeight: window.innerHeight,
          triggerBottom: tr ? Number(tr.bottom.toFixed(1)) : null,
          itemCount: itemRects.length,
          minTop: Number.isFinite(minTop) ? minTop : null,
          maxBottom: Number.isFinite(maxBottom) ? maxBottom : null,
          opensDownward: Boolean(tr && Number.isFinite(minTop) && minTop >= tr.bottom - 4),
          noClipping: Boolean(
            Number.isFinite(minTop) &&
              Number.isFinite(maxBottom) &&
              minTop >= 0 &&
              maxBottom <= window.innerHeight,
          ),
          items: itemRects,
        }
      })
      report.assertions.heroAttachMenuDown = attachAudit
      await snap('03_hero_attach_menu_down.png')

      // Close `+` attach menu cleanly
      await page.keyboard.press('Escape')
      await page.waitForSelector('[data-apsis-attach-menu="true"][data-apsis-attach-open="false"]', {
        timeout: 5_000,
      })
      await waitStable(page, 200)

      // -----------------------------------------------------------------
      // Shot 04: Hero downward `/` slash command overlay
      // -----------------------------------------------------------------
      const composerInput = page.locator('[data-composer-card] [contenteditable="true"], [data-composer-card] textarea').first()
      await composerInput.click()
      await page.keyboard.type('/')
      await page.waitForFunction(
        () => {
          const mat = document.querySelector('[data-composer-overlay] [data-menu-material]')
          if (!mat) return false
          const r = mat.getBoundingClientRect()
          return r.height > 100 && r.width > 120
        },
        undefined,
        { timeout: 10_000 },
      )
      await waitStable(page, 300)

      const slashAudit = await page.evaluate(() => {
        const composer = document.querySelector('[data-composer-card]')
        const overlay = document.querySelector('[data-composer-overlay]')
        const mat = overlay?.querySelector('[data-menu-material]')
        const cr = composer?.getBoundingClientRect()
        const mr = mat?.getBoundingClientRect()
        const ms = mat ? getComputedStyle(mat) : null
        const items = overlay?.querySelectorAll('[role="option"], [role="menuitem"], button') ?? []
        return {
          viewportHeight: window.innerHeight,
          composerBottom: cr ? Number(cr.bottom.toFixed(1)) : null,
          menuRect: mr
            ? {
                top: Number(mr.top.toFixed(1)),
                bottom: Number(mr.bottom.toFixed(1)),
                left: Number(mr.left.toFixed(1)),
                right: Number(mr.right.toFixed(1)),
                width: Number(mr.width.toFixed(1)),
                height: Number(mr.height.toFixed(1)),
              }
            : null,
          itemCount: items.length,
          backgroundColor: ms?.backgroundColor ?? null,
          opensDownward: Boolean(cr && mr && mr.top >= cr.bottom - 4),
          noClipping: Boolean(mr && mr.top >= 0 && mr.bottom <= window.innerHeight),
          tallEnough: Boolean(mr && mr.height > 100),
        }
      })
      report.assertions.heroSlashMenuDown = slashAudit
      await snap('04_hero_slash_menu_down.png')

      // Clear `/` input cleanly
      await page.keyboard.press('Escape')
      await page.keyboard.press('Backspace')
      await waitStable(page, 180)

      // -----------------------------------------------------------------
      // Shot 05 & 05b & 06: Settings Page (Providers 2-col + Switches + Close X + Plugins compact)
      // -----------------------------------------------------------------
      await page.locator('[data-apsis-rail-id="settings"]').first().click()
      await page.waitForSelector('[data-apsis-settings-section="appearance"]', { timeout: 12_000 })

      // Navigate to Models & Providers for Shot 05
      await page.locator('[data-apsis-settings-nav-item="models"]').first().click()
      await page.waitForSelector('[data-apsis-settings-section="models"]', { timeout: 12_000 })
      await waitStable(page, 320)

      const modelsPolishAudit = await page.evaluate(() => {
        const closeBtn = document.querySelector('[data-testid="settings-close-btn"]')
        const closeRect = closeBtn?.getBoundingClientRect()
        const configuredGrid = document.querySelector('[data-testid="settings-providers-configured-grid"]')
        const disclosure = document.querySelector('[data-testid="settings-providers-builtin-disclosure"]')
        const search = document.querySelector('[data-testid="settings-providers-search"]')
        const filter = document.querySelector('[data-testid="settings-providers-filter"]')
        return {
          closeBtnVisible: Boolean(closeRect && closeRect.width > 0 && closeRect.top < 80 && closeRect.right > 1200),
          hasProvidersSearch: Boolean(search),
          hasProvidersFilter: Boolean(filter),
          configuredGridColumns: configuredGrid ? getComputedStyle(configuredGrid).gridTemplateColumns : null,
          builtinDisclosurePresent: Boolean(disclosure),
          builtinDisclosureExpanded: disclosure?.getAttribute('aria-expanded') ?? null,
        }
      })
      report.assertions.settingsModels = modelsPolishAudit
      await snap('05_settings_switches_providers_closex.png')

      // Bonus closeup of redesigned warm-champagne switches ON & OFF in Memory Defaults section
      await page.locator('[data-apsis-settings-nav-item="memory"]').first().click()
      await page.waitForSelector('[data-apsis-settings-section="memory"]', { timeout: 12_000 })
      await waitStable(page, 280)
      await snap('05b_settings_switches_memory_defaults.png')

      // Shot 06: System section (merged Auto-LSP, Plugins card + collapsed runtime modules, Interface mode & Diagnostics)
      await page.locator('[data-apsis-settings-nav-item="system"]').first().click()
      await page.waitForSelector('[data-apsis-settings-section="system"]', { timeout: 12_000 })
      await waitStable(page, 320)
      const modulesToggle = page.locator('[data-testid="settings-system-modules-disclosure"]')
      if (await modulesToggle.isVisible().catch(() => false)) {
        await modulesToggle.click()
        await waitStable(page, 400)
      }

      const pluginsPolishAudit = await page.evaluate(() => {
        const filter = document.querySelector('[data-testid="settings-plugins-filter"]')
        const disclosure = document.querySelector('[data-testid="settings-plugins-builtin-disclosure"]')
        const escapeCard = document.querySelector('[data-testid="settings-escape-hatches"]')
        const escapeRect = escapeCard?.getBoundingClientRect()
        const switches = [...document.querySelectorAll('[data-apsis-settings-section="system"] [role="switch"]')]
        const checkedCount = switches.filter(el => el.getAttribute('aria-checked') === 'true').length
        const uncheckedCount = switches.filter(el => el.getAttribute('aria-checked') === 'false').length
        return {
          hasPluginsFilter: Boolean(filter),
          builtinDisclosurePresent: Boolean(disclosure),
          builtinDisclosureExpanded: disclosure?.getAttribute('aria-expanded') ?? null,
          lowerEscapeCardPresent: Boolean(escapeRect && escapeRect.height > 0),
          switchCount: switches.length,
          checkedSwitchCount: checkedCount,
          uncheckedSwitchCount: uncheckedCount,
        }
      })
      report.assertions.settingsPlugins = pluginsPolishAudit
      await snap('06_settings_plugins_compact.png')

      // -----------------------------------------------------------------
      // Shot 07, 08, 09: Partners & Memory Page
      // -----------------------------------------------------------------
      await page.locator('[data-apsis-rail-id="memory"]').first().click()
      await page.waitForSelector('[data-apsis-memory-page="true"]', { timeout: 15_000 })
      await page.waitForSelector('[data-testid="agent-profile-tab"]', { timeout: 12_000 })
      await waitStable(page, 320)

      const partnersDefaultAudit = await page.evaluate(() => {
        const tabs = [...document.querySelectorAll('[data-apsis-memory-page="true"] [role="tab"]')]
        const firstTabId = tabs[0]?.getAttribute('data-testid') ?? null
        const profileTabSelected =
          document.querySelector('[data-testid="memory-tab-profile"]')?.getAttribute('aria-selected') === 'true'
        const partnerNav = document.querySelector('[data-testid^="memory-nav-agent-"]')?.getBoundingClientRect()
        const personasNav = document.querySelector('[data-testid="memory-nav-user-personas"]')?.getBoundingClientRect()
        const sharedNav = document.querySelector('[data-testid="memory-nav-shared"]')?.getBoundingClientRect()
        const closeBtn = document.querySelector('[data-testid="memory-page-close"]')?.getBoundingClientRect()
        return {
          firstTabId,
          profileTabSelected,
          sidebarOrderOk: Boolean(
            partnerNav && personasNav && sharedNav && partnerNav.top < personasNav.top && personasNav.top < sharedNav.top,
          ),
          closeBtnTopRight: Boolean(closeBtn && closeBtn.top < 80 && closeBtn.right > 1200),
          masterSwitchAbsentFromSidebar:
            document.querySelector('aside [data-testid="memory-page-master-switch"]') === null,
        }
      })
      report.assertions.partnersDefault = partnersDefaultAudit
      await snap('07_partners_memory_profile_default.png')

      // Shot 08: My Identities / User Personas view with created personas + Default warm badge
      await page.locator('[data-testid="memory-nav-user-personas"]').click()
      await page.waitForSelector('[data-testid="user-personas-view"]', { timeout: 12_000 })

      // Create primary User Persona via UI & set as Default
      await page.locator('[data-testid="user-persona-create-btn"]').click()
      await page.locator('[data-testid="user-persona-name-input"]').fill('Alex Reviewer')
      await page.locator('[data-testid="user-persona-slug-input"]').fill('alex-reviewer')
      await page
        .locator('[data-testid="user-persona-bio-input"]')
        .fill('Prefers calm visual hierarchy, direct technical reasoning, and concise summaries.')
      await page.locator('[data-testid="user-persona-form-submit"]').click()
      await page.waitForSelector('[data-testid="user-persona-card-alex-reviewer"]', { timeout: 12_000 })
      await page.locator('[data-testid="user-persona-set-default-alex-reviewer"]').click()
      await page.waitForSelector('[data-testid="user-persona-card-alex-reviewer"][data-active="true"]', {
        timeout: 12_000,
      })

      // Seed a second User Persona via API so multi-set list contrast is showcased cleanly
      const secondPersonaRes = await ctx.request.post(apiUrl('/api/apsis/agents/actions'), {
        headers: { 'content-type': 'application/json' },
        data: {
          action: 'create_user_persona',
          input: {
            personaId: 'morgan-product',
            displayName: 'Morgan Product',
            bio: 'Evaluates user journeys, edge states, and onboarding polish.',
          },
        },
      })
      if (!secondPersonaRes.ok()) {
        throw new Error(`Failed to seed second user persona: ${secondPersonaRes.status()}`)
      }
      await page.waitForSelector('[data-testid="user-persona-card-morgan-product"]', { timeout: 12_000 })
      await waitStable(page, 320)

      report.assertions.userPersonas = await page.evaluate(() => ({
        cardCount: document.querySelectorAll('[data-testid^="user-persona-card-"]').length,
        activeCardId:
          document
            .querySelector('[data-testid^="user-persona-card-"][data-active="true"]')
            ?.getAttribute('data-testid') ?? null,
      }))
      await snap('08_partners_user_personas.png')

      // Shot 09: Shared & Maintenance (Card 1 Master Switch + Card 3 Memory Bundle Export/Import)
      await page.locator('[data-testid="memory-nav-shared"]').click()
      await page.waitForSelector('[data-testid="shared-maintenance-view"]', { timeout: 12_000 })
      await waitStable(page, 320)

      report.assertions.sharedMaintenance = await page.evaluate(() => {
        const masterCard = document.querySelector('[data-testid="shared-master-switch-card"]')
        const bundleCard = document.querySelector('[data-testid="shared-bundle-card"]')
        const masterSwitch = masterCard?.querySelector('[data-testid="memory-page-master-switch"]')
        return {
          hasMasterSwitchCard: Boolean(masterCard),
          masterSwitchChecked: masterSwitch?.getAttribute('aria-checked') === 'true',
          hasBundleCard: Boolean(bundleCard),
          hasExportDirInput: Boolean(document.querySelector('[data-testid="memory-bundle-export-dir"]')),
          hasImportDirInput: Boolean(document.querySelector('[data-testid="memory-bundle-import-dir"]')),
        }
      })
      await snap('09_partners_shared_master_bundle.png')

      // -----------------------------------------------------------------
      // Shot 10: Lounge Room Header (single-line + rightmost close X) + Drawer User Persona selector
      // -----------------------------------------------------------------
      for (const profile of [
        {
          agentId: 'polish-arch',
          displayName: 'Architect',
          bio: 'Systems architecture and interface design',
          accentColor: '#88C0D0',
        },
        {
          agentId: 'polish-res',
          displayName: 'Researcher',
          bio: 'Benchmarks and evidence synthesis',
          accentColor: '#97B38B',
        },
      ]) {
        const res = await ctx.request.post(apiUrl('/api/apsis/agents/actions'), {
          headers: { 'content-type': 'application/json' },
          data: { action: 'create_profile', input: profile },
        })
        if (!res.ok()) throw new Error(`Failed to seed profile ${profile.agentId}: ${res.status()}`)
      }

      const createRoomRes = await ctx.request.post(apiUrl('/api/apsis/groups/actions'), {
        headers: { 'content-type': 'application/json' },
        data: {
          action: 'create_group',
          title: 'Design Polish Lounge',
          topic: 'Verifying single-line header, rightmost close button & user persona selector',
          memberAgentIds: ['polish-arch', 'polish-res'],
          routingMode: 'mention_and_judge',
          maxRelayHops: 3,
          memoryMode: 'readonly',
          userPersonaId: 'alex-reviewer',
        },
      })
      if (!createRoomRes.ok()) {
        throw new Error(`Failed to create Lounge room: ${createRoomRes.status()}`)
      }
      const createRoomJson = await createRoomRes.json()
      const roomSessionId = createRoomJson?.result?.sessionId

      await page.locator('[data-apsis-rail-id="lounge"]').first().click()
      await page.waitForSelector('[data-apsis-lounge-page="true"]', { timeout: 15_000 })
      const roomItem = page.locator(`[data-testid="lounge-room-item-${roomSessionId}"]`)
      await roomItem.waitFor({ state: 'visible', timeout: 12_000 })
      await roomItem.click()
      await page.waitForSelector('[data-testid="lounge-header-title"]', { timeout: 12_000 })
      await waitStable(page, 280)

      // Capture unobstructed single-line header + rightmost close button first, then open drawer for User Persona view
      const headerAudit = await page.evaluate(() => {
        const header = document.querySelector('[data-apsis-lounge-header="true"]')
        const settingsBtn = header?.querySelector('[data-testid="lounge-header-settings-btn"]')
        const closeBtn = header?.querySelector('[data-testid="lounge-page-close"]')
        const hr = header?.getBoundingClientRect()
        const sr = settingsBtn?.getBoundingClientRect()
        const cr = closeBtn?.getBoundingClientRect()
        return {
          headerHeight: hr ? Number(hr.height.toFixed(1)) : null,
          singleLineOk: Boolean(hr && hr.height <= 72),
          closeRightmostOk: Boolean(sr && cr && cr.left >= sr.right - 1),
          closeAlignedYOk: Boolean(
            sr && cr && Math.abs((cr.top + cr.bottom) / 2 - (sr.top + sr.bottom) / 2) <= 4,
          ),
        }
      })
      await snap('10a_lounge_header_closex_unobstructed.png')

      await page.locator('[data-testid="lounge-header-settings-btn"]').click()
      await page.waitForSelector('[data-testid="lounge-room-drawer"]', { timeout: 10_000 })
      await page.locator('[data-testid="lounge-drawer-user-persona-select"]').scrollIntoViewIfNeeded()
      await waitStable(page, 320)

      const selectedUserPersonaId = await page.evaluate(() => {
        const personaSel = document.querySelector('[data-testid="lounge-drawer-user-persona-select"]')
        return personaSel?.value ?? null
      })
      report.assertions.loungeHeaderAndPersona = {
        ...headerAudit,
        selectedUserPersonaId,
      }
      await snap('10_lounge_header_closex_persona.png')

      // -----------------------------------------------------------------
      // Shot 11: Native DSH mode showing [data-apsis-return-btn="sidebar"]
      // -----------------------------------------------------------------
      const toNativeRes = await ctx.request.post(apiUrl('/api/apsis/ui-mode'), {
        headers: { 'content-type': 'application/json' },
        data: { action: 'setUiMode', mode: 'native' },
      })
      if (!toNativeRes.ok()) {
        throw new Error(`Failed to switch to native mode: ${toNativeRes.status()}`)
      }
      await page.waitForFunction(
        () =>
          document.querySelector('[data-apsis-root-shell]') === null &&
          document.querySelectorAll('style[data-apsis-style]').length === 0,
        undefined,
        { timeout: 15_000 },
      )
      await dismissOnboardingModals(page)
      const returnBtn = page.locator('[data-apsis-return-btn="sidebar"]').first()
      await returnBtn.waitFor({ state: 'visible', timeout: 15_000 })
      await waitStable(page, 380)

      const nativeReturnBtnRect = await page.evaluate(() => {
        const btn = document.querySelector('[data-apsis-return-btn="sidebar"]')
        const r = btn?.getBoundingClientRect()
        return r
          ? {
              x: Number(r.x.toFixed(1)),
              y: Number(r.y.toFixed(1)),
              width: Number(r.width.toFixed(1)),
              height: Number(r.height.toFixed(1)),
              label: (btn?.textContent ?? '').trim(),
            }
          : null
      })
      await snap('11_native_dsh_return_btn.png')

      // Verify clicking `[data-apsis-return-btn="sidebar"]` round-trips cleanly back to Apsis!
      await returnBtn.click()
      await page.waitForSelector('[data-apsis-root-shell="active"]', { timeout: 20_000 })
      await page.waitForFunction(
        () => document.querySelectorAll('[data-apsis-return-btn="sidebar"]').length === 0,
        undefined,
        { timeout: 10_000 },
      )
      await waitStable(page, 250)

      report.assertions.nativeReturnRoundTrip = {
        returnBtnCountInApsisBefore: returnBtnCountInApsis,
        nativeReturnBtnRect,
        returnBtnCountInApsisAfter: await page.locator('[data-apsis-return-btn="sidebar"]').count(),
        apsisRestored: (await page.locator('[data-apsis-root-shell="active"]').count()) === 1,
      }

      report.pageErrorsCount = collector.pageErrors().length
      const allErrs = collector.allErrors()
      if (allErrs.length > 0) {
        report.errors.push(...allErrs)
      }
    } finally {
      await ctx.close().catch(() => {})
    }
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (child && child.exitCode === null && child.signalCode === null) {
      const waitForExit = ms =>
        new Promise(resolveExit => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolveExit()
            return
          }
          const t = setTimeout(resolveExit, ms)
          child.once('exit', () => {
            clearTimeout(t)
            resolveExit()
          })
        })
      try {
        child.stdin?.write('STOP\n')
        child.stdin?.end()
      } catch {}
      await waitForExit(3_000)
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

// ---------------------------------------------------------------------------
// Target 2: Smooth Rightbar Fullscreen Enter/Exit Motion Audit (Showcase)
// ---------------------------------------------------------------------------

async function runRightbarFullscreenMotionAudit(executablePath) {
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
    target: 'rightbar-fullscreen-motion',
    baseUrl,
    checks: {},
    errors: [],
    pageErrorsCount: 0,
  }

  let browser = null
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: CHROMIUM_ARGS,
    })

    for (const cfg of [
      { id: 'float_1360x860', w: 1360, h: 860, expectedBaseMode: 'float', minFsWidth: 900 },
      { id: 'docked_2560x1440', w: 2560, h: 1440, expectedBaseMode: 'docked', minFsWidth: 1800 },
    ]) {
      const ctx = await browser.newContext({
        viewport: { width: cfg.w, height: cfg.h },
        deviceScaleFactor: 1,
      })
      try {
        const page = await ctx.newPage()
        const collector = attachErrorCollectors(page)

        await page.goto(`${baseUrl}/?state=rightbar-collapsed&hud=0`, { waitUntil: 'networkidle' })
        await page.waitForSelector('[data-apsis-root-shell="active"]', { timeout: 15_000 })
        await waitStable(page, 250)

        // Open rightbar from collapsed with layout animation enabled
        await page.evaluate(() => {
          window.__showcaseControls?.setAnimateLayout(true)
          window.__showcaseControls?.setRightbarShown(true)
        })
        await waitStable(page, 550)

        const readSurface = () =>
          page.evaluate(() => {
            const root = document.querySelector('[data-apsis-root-shell="active"]')
            const surface = document.querySelector('[data-apsis-rightbar-surface]')
            const rect = surface?.getBoundingClientRect()
            return {
              mode: root?.getAttribute('data-apsis-rightbar-mode') ?? null,
              rootTransition: root?.getAttribute('data-apsis-rightbar-transition') ?? null,
              surfaceTransition: surface?.getAttribute('data-apsis-rightbar-transition') ?? null,
              enteringAttr: surface?.getAttribute('data-apsis-rightbar-entering') ?? null,
              hasFloatEnteringClass: Boolean(
                surface && /rightbarFloatEntering/.test(surface.className ?? ''),
              ),
              width: rect ? Number(rect.width.toFixed(1)) : 0,
            }
          })

        const baseState = await readSurface()

        // Install a MutationObserver to record transitions during fullscreen enter & exit
        const enterProbe = await page.evaluate(
          () =>
            new Promise(resolveProbe => {
              const root = document.querySelector('[data-apsis-root-shell="active"]')
              const observedTransitions = []
              let sawFloatEntering = false
              const sample = () => {
                const tr = root?.getAttribute('data-apsis-rightbar-transition')
                if (tr && !observedTransitions.includes(tr)) observedTransitions.push(tr)
                const surface = document.querySelector('[data-apsis-rightbar-surface]')
                if (
                  surface &&
                  (surface.getAttribute('data-apsis-rightbar-entering') === 'true' ||
                    /rightbarFloatEntering/.test(surface.className ?? ''))
                ) {
                  sawFloatEntering = true
                }
              }
              const obs = new MutationObserver(sample)
              obs.observe(document.body, {
                subtree: true,
                attributes: true,
                attributeFilter: ['data-apsis-rightbar-transition', 'data-apsis-rightbar-entering', 'class'],
              })
              window.__showcaseControls?.setRightbarFullscreen(true)
              sample()
              setTimeout(() => {
                sample()
                obs.disconnect()
                resolveProbe({ observedTransitions, sawFloatEntering })
              }, 620)
            }),
        )
        const fullscreenState = await readSurface()

        // Exit fullscreen back to float / docked: MUST observe fullscreen-exit and NEVER replay rightbarFloatEntering!
        const exitProbe = await page.evaluate(
          () =>
            new Promise(resolveProbe => {
              const root = document.querySelector('[data-apsis-root-shell="active"]')
              const observedTransitions = []
              let sawFloatEntering = false
              const sample = () => {
                const tr = root?.getAttribute('data-apsis-rightbar-transition')
                if (tr && !observedTransitions.includes(tr)) observedTransitions.push(tr)
                const surface = document.querySelector('[data-apsis-rightbar-surface]')
                if (
                  surface &&
                  (surface.getAttribute('data-apsis-rightbar-entering') === 'true' ||
                    /rightbarFloatEntering/.test(surface.className ?? ''))
                ) {
                  sawFloatEntering = true
                }
              }
              const obs = new MutationObserver(sample)
              obs.observe(document.body, {
                subtree: true,
                attributes: true,
                attributeFilter: ['data-apsis-rightbar-transition', 'data-apsis-rightbar-entering', 'class'],
              })
              window.__showcaseControls?.setRightbarFullscreen(false)
              sample()
              setTimeout(() => {
                sample()
                obs.disconnect()
                resolveProbe({ observedTransitions, sawFloatEntering })
              }, 620)
            }),
        )
        const restoredState = await readSurface()

        report.checks[cfg.id] = {
          baseState,
          enterProbe,
          fullscreenState,
          exitProbe,
          restoredState,
          passed:
            baseState.mode === cfg.expectedBaseMode &&
            enterProbe.observedTransitions.includes('fullscreen-enter') &&
            fullscreenState.mode === 'fullscreen' &&
            fullscreenState.width >= cfg.minFsWidth &&
            exitProbe.observedTransitions.includes('fullscreen-exit') &&
            !exitProbe.sawFloatEntering &&
            restoredState.mode === cfg.expectedBaseMode &&
            Math.abs(restoredState.width - baseState.width) <= 2,
        }

        report.pageErrorsCount += collector.pageErrors().length
        const errs = collector.allErrors()
        if (errs.length > 0) report.errors.push({ id: cfg.id, errs })
      } finally {
        await ctx.close().catch(() => {})
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {})
    await viteServer.close().catch(() => {})
  }

  return report
}

// ---------------------------------------------------------------------------
// Entrypoint & Hard Assertions
// ---------------------------------------------------------------------------

async function main() {
  mkdirSync(OUTPUT_DIR, { recursive: true })
  const tokenLint = runTokenLint()
  const executablePath = resolveChromiumExecutable()
  console.log(`[capture-polish] Browser: ${executablePath}`)
  console.log(`[capture-polish] Token lint: ${tokenLint.output}`)

  const liveHost = await runLiveHostPolishAudit(executablePath)
  const rightbarMotion = await runRightbarFullscreenMotionAudit(executablePath)

  const totalPageErrors = liveHost.pageErrorsCount + rightbarMotion.pageErrorsCount
  const summary = {
    generatedAt: new Date().toISOString(),
    outputDir: OUTPUT_DIR,
    tokenLint,
    pageErrorsCount: totalPageErrors,
    liveHost,
    rightbarMotion,
  }
  const reportPath = join(OUTPUT_DIR, 'report.json')
  writeFileSync(reportPath, JSON.stringify(summary, null, 2), 'utf8')
  console.log(JSON.stringify(summary, null, 2))

  const failures = []
  if (!tokenLint.passed) failures.push('tokenLint failed')
  if (totalPageErrors !== 0) failures.push(`pageErrorsCount !== 0 (${totalPageErrors})`)
  if (liveHost.errors.length > 0) failures.push(`liveHost errors: ${JSON.stringify(liveHost.errors)}`)
  if (rightbarMotion.errors.length > 0) {
    failures.push(`rightbarMotion errors: ${JSON.stringify(rightbarMotion.errors)}`)
  }

  const hc = liveHost.assertions.heroCentering
  if (
    !hc ||
    hc.modeHorizontalShiftPx === null ||
    hc.modeHorizontalShiftPx > 1 ||
    !hc.workspaceHiddenInChat ||
    !hc.workspaceVisibleInTask ||
    !hc.workspaceBelowComposer
  ) {
    failures.push(`Hero centering / workspace-below audit failed: ${JSON.stringify(hc)}`)
  }

  const ha = liveHost.assertions.heroAttachMenuDown
  if (!ha || ha.direction !== 'down' || !ha.open || !ha.opensDownward || !ha.noClipping || ha.itemCount < 2) {
    failures.push(`Hero downward + attach menu audit failed: ${JSON.stringify(ha)}`)
  }

  const hs = liveHost.assertions.heroSlashMenuDown
  if (!hs || !hs.opensDownward || !hs.noClipping || !hs.tallEnough) {
    failures.push(`Hero downward / slash menu audit failed: ${JSON.stringify(hs)}`)
  }

  const sm = liveHost.assertions.settingsModels
  if (!sm?.closeBtnVisible || !sm?.hasProvidersSearch || !sm?.hasProvidersFilter || !sm?.builtinDisclosurePresent) {
    failures.push(`Settings models/providers polish audit failed: ${JSON.stringify(sm)}`)
  }

  const sp = liveHost.assertions.settingsPlugins
  if (!sp?.hasPluginsFilter || !sp?.builtinDisclosurePresent || !sp?.lowerEscapeCardPresent) {
    failures.push(`Settings plugins compact polish audit failed: ${JSON.stringify(sp)}`)
  }

  const pd = liveHost.assertions.partnersDefault
  if (
    !pd ||
    pd.firstTabId !== 'memory-tab-profile' ||
    !pd.profileTabSelected ||
    !pd.sidebarOrderOk ||
    !pd.closeBtnTopRight ||
    !pd.masterSwitchAbsentFromSidebar
  ) {
    failures.push(`Partners & Memory default polish audit failed: ${JSON.stringify(pd)}`)
  }

  const up = liveHost.assertions.userPersonas
  if (!up || up.cardCount < 2 || up.activeCardId !== 'user-persona-card-alex-reviewer') {
    failures.push(`User Personas polish audit failed: ${JSON.stringify(up)}`)
  }

  const sh = liveHost.assertions.sharedMaintenance
  if (!sh?.hasMasterSwitchCard || !sh?.masterSwitchChecked || !sh?.hasBundleCard) {
    failures.push(`Shared & Maintenance polish audit failed: ${JSON.stringify(sh)}`)
  }

  const lh = liveHost.assertions.loungeHeaderAndPersona
  if (
    !lh ||
    !lh.singleLineOk ||
    !lh.closeRightmostOk ||
    !lh.closeAlignedYOk ||
    lh.selectedUserPersonaId !== 'alex-reviewer'
  ) {
    failures.push(`Lounge header & persona polish audit failed: ${JSON.stringify(lh)}`)
  }

  const nr = liveHost.assertions.nativeReturnRoundTrip
  if (
    !nr ||
    nr.returnBtnCountInApsisBefore !== 0 ||
    !nr.nativeReturnBtnRect ||
    nr.nativeReturnBtnRect.width <= 0 ||
    !nr.apsisRestored ||
    nr.returnBtnCountInApsisAfter !== 0
  ) {
    failures.push(`Native DSH return button round-trip audit failed: ${JSON.stringify(nr)}`)
  }

  for (const [id, check] of Object.entries(rightbarMotion.checks)) {
    if (!check.passed) {
      failures.push(`Rightbar fullscreen motion audit failed (${id}): ${JSON.stringify(check)}`)
    }
  }

  if (failures.length > 0) {
    console.error('[capture-polish] FAILED assertions:', failures)
    process.exit(1)
  }

  console.log(
    `[capture-polish] ALL ${liveHost.screenshots.length} SCREENSHOTS AND POLISH ASSERTIONS PASSED! Report: ${reportPath}`,
  )
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
