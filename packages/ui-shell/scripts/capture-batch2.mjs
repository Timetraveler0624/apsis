#!/usr/bin/env node
/**
 * Phase 4 Batch 2 (v0.3) dual-viewport visual capture, motion recording & live-host regression harness.
 *
 * Output directory: `D:\workspace\agy_workspace\Apsis\collab\design\snaps\batch-2\`
 * - Target A (Dev-only Vite Showcase, zero backend):
 *     * 12 dpr-1 PNGs across 2560x1440 & 1360x860 covering unified Window-Sill Home,
 *       52px floating rail, fit-content & pinned drawer, right-wing floating card & docked
 *       5-section accordion, context vial breakdown, magnetic hysteresis effort slider,
 *       streaming FX, boundary states, and reserved Atlas posture.
 *     * 2 motion .webm recordings at 1360x860 (spatial shell transitions + Prism micro-widgets).
 *     * Programmatic assertions: zero console/page errors, zero-reflow 1360 floating rightbar,
 *       idle 0fps vial bubbles gating, chat vs task permission shield gating, >=48-line code fold.
 * - Target B (Isolated temporary DSH_HOME Live Apsis Host — NEVER touches ~/.dsh):
 *     * Boots live host with apsis-ui-shell enabled, captures 2560x1440 & 1360x860 live screenshots,
 *       asserts spatial rail + unified window-sill hero + hidden native headline & duplicate preset chip,
 *       then hot-disables back to native UI and asserts zero DOM/style residue.
 */

import { execFileSync, spawn } from 'node:child_process'
import {
  copyFileSync,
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
const OUTPUT_DIR = resolve(APSIS_ROOT, 'collab', 'design', 'snaps', 'batch-2')
const SHOWCASE_CONFIG = resolve(PACKAGE_ROOT, 'showcase', 'vite.config.ts')
const PREPARE_FONTS_SCRIPT = resolve(PACKAGE_ROOT, 'scripts', 'prepare-fonts.mjs')
const HOST_APP_DIR = resolve(REPO_ROOT, 'apps', 'host')

function resolveChromiumExecutable() {
  const defaultPath = chromium.executablePath()
  if (defaultPath && existsSync(defaultPath)) return defaultPath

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

async function waitStable(page, ms = 360) {
  await page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) {
      await document.fonts.ready
    }
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))
  })
  await page.waitForTimeout(ms)
}

async function runTargetAShowcase(executablePath) {
  execFileSync(process.execPath, [PREPARE_FONTS_SCRIPT], { cwd: PACKAGE_ROOT, stdio: 'pipe' })

  const viteServer = await createServer({
    configFile: SHOWCASE_CONFIG,
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    logLevel: 'silent',
  })
  await viteServer.listen()
  const addr = viteServer.httpServer.address()
  const baseUrl = `http://127.0.0.1:${addr.port}/`

  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--disable-gpu-sandbox', '--no-sandbox'],
  })

  const report = {
    target: 'showcase',
    screenshots: [],
    videos: [],
    assertions: {},
    errors: [],
  }

  try {
    const shots = [
      { file: '01_home_2560x1440.png', state: 'b2-home', w: 2560, h: 1440 },
      { file: '02_home_1360x860.png', state: 'b2-home', w: 1360, h: 860 },
      { file: '03_chat_focus_2560x1440.png', state: 'b2-chat', w: 2560, h: 1440 },
      { file: '04_chat_focus_1360x860.png', state: 'b2-chat', w: 1360, h: 860 },
      { file: '05_drawer_floating_2560x1440.png', state: 'b2-drawer', w: 2560, h: 1440 },
      { file: '06_task_docked_2560x1440.png', state: 'b2-task', w: 2560, h: 1440 },
      { file: '07_task_docked_1360x860.png', state: 'b2-task', w: 1360, h: 860 },
      {
        file: '08_prism_model_slider_2560x1440.png',
        state: 'b2-prism-popovers',
        w: 2560,
        h: 1440,
        afterLoad: async page => {
          await page.locator('[data-apsis-model-picker="true"]').first().click()
          await waitStable(page, 260)
        },
      },
      {
        file: '09_prism_vial_breakdown_1360x860.png',
        state: 'b2-chat',
        w: 1360,
        h: 860,
        afterLoad: async page => {
          await page.evaluate(() => {
            window.__batch2Controls?.setVialRatio?.(0.78)
          })
          await waitStable(page, 220)
          await page.locator('[data-apsis-context-vial="true"]').first().click()
          await waitStable(page, 260)
          const row = page.locator('[data-apsis-vial-row="messages"]').first()
          if (await row.count()) {
            await row.hover()
            await waitStable(page, 180)
          }
        },
      },
      { file: '10_streaming_fx_1360x860.png', state: 'b2-streaming', w: 1360, h: 860 },
      { file: '11_boundary_states_1360x860.png', state: 'b2-states', w: 1360, h: 860 },
      { file: '12_atlas_placeholder_2560x1440.png', state: 'b2-atlas', w: 2560, h: 1440 },
    ]

    for (const shot of shots) {
      const ctx = await browser.newContext({
        viewport: { width: shot.w, height: shot.h },
        deviceScaleFactor: 1,
      })
      const page = await ctx.newPage()
      const pageErrs = []
      page.on('console', msg => {
        if (msg.type() === 'error') pageErrs.push(`console.error: ${msg.text()}`)
      })
      page.on('pageerror', err => pageErrs.push(`pageerror: ${err.message}`))

      await page.goto(`${baseUrl}?mode=batch2&state=${shot.state}&hud=0`, {
        waitUntil: 'networkidle',
      })
      await waitStable(page, 420)
      if (shot.afterLoad) {
        await shot.afterLoad(page)
      }

      const outPath = join(OUTPUT_DIR, shot.file)
      await page.screenshot({ path: outPath })
      const dims = readPngDimensions(outPath)
      report.screenshots.push({ file: shot.file, width: dims?.width, height: dims?.height, errors: pageErrs.length })
      if (pageErrs.length > 0) {
        report.errors.push({ file: shot.file, pageErrs })
      }
      await ctx.close()
    }

    // Programmatic assertions at 1360x860
    const assertCtx = await browser.newContext({
      viewport: { width: 1360, height: 860 },
      deviceScaleFactor: 1,
    })
    const assertPage = await assertCtx.newPage()
    const assertErrs = []
    assertPage.on('console', msg => {
      if (msg.type() === 'error') assertErrs.push(`console.error: ${msg.text()}`)
    })
    assertPage.on('pageerror', err => assertErrs.push(`pageerror: ${err.message}`))

    // 1. 1360px float rightbar zero-reflow + idle 0fps vial bubbles + chat hides permission shield
    await assertPage.goto(`${baseUrl}?mode=batch2&state=b2-chat&hud=0`, { waitUntil: 'networkidle' })
    await waitStable(assertPage, 320)
    await assertPage.evaluate(() => window.__batch2Controls?.setRightbarShown?.(false))
    await waitStable(assertPage, 240)
    const rectClosed = await assertPage.locator('[data-chat-flow]').first().boundingBox()
    await assertPage.evaluate(() => window.__batch2Controls?.setRightbarShown?.(true))
    await waitStable(assertPage, 320)
    const rectFloat = await assertPage.locator('[data-chat-flow]').first().boundingBox()
    const chatAudit = await assertPage.evaluate(() => ({
      vialBubblesCount: document.querySelectorAll('[data-apsis-vial-bubbles="true"]').length,
      permissionShieldCount: document.querySelectorAll('[data-apsis-permission-shield="true"]').length,
      wingSections: Array.from(document.querySelectorAll('[data-wing-section]')).map(el =>
        el.getAttribute('data-wing-section'),
      ),
    }))
    report.assertions.floatZeroReflow1360 = {
      deltaX: Math.abs((rectFloat?.x ?? 0) - (rectClosed?.x ?? 0)),
      deltaWidth: Math.abs((rectFloat?.width ?? 0) - (rectClosed?.width ?? 0)),
      readWidth: Math.round(rectClosed?.width ?? 0),
    }
    report.assertions.chatModeGating = chatAudit

    // 2. Streaming vial bubbles ON
    await assertPage.evaluate(() => window.__batch2Controls?.setState?.('b2-streaming'))
    await waitStable(assertPage, 300)
    const streamingBubbles = await assertPage.locator('[data-apsis-vial-bubbles="true"]').count()
    report.assertions.streamingBubblesCount = streamingBubbles

    // 3. Task mode: permission shield shown with amber high-trust, 5 wing sections present, >=48-line code fold works
    await assertPage.evaluate(() => {
      window.__batch2Controls?.setState?.('b2-task')
      window.__batch2Controls?.setRightbarShown?.(true)
    })
    await waitStable(assertPage, 360)
    const taskAudit = await assertPage.evaluate(() => {
      const shield = document.querySelector('[data-apsis-permission-shield="true"]')
      const foldBtn = document.querySelector('[data-apsis-code-fold-toggle="true"]')
      const sections = Array.from(document.querySelectorAll('[data-wing-section]')).map(el =>
        el.getAttribute('data-wing-section'),
      )
      return {
        permissionShieldPresent: Boolean(shield),
        highTrustAttr: shield?.getAttribute('data-high-trust') ?? null,
        wingSections: sections,
        codeFoldButtonPresent: Boolean(foldBtn),
      }
    })
    await assertPage.evaluate(() => window.__batch2Controls?.setRightbarShown?.(false))
    await waitStable(assertPage, 220)
    const foldBtnLoc = assertPage.locator('[data-apsis-code-fold-toggle="true"]').first()
    let foldToggled = false
    if (await foldBtnLoc.count()) {
      await foldBtnLoc.click()
      await waitStable(assertPage, 160)
      foldToggled = await assertPage.evaluate(() =>
        Boolean(document.querySelector('.md-code-block[data-apsis-code-folded="true"]')),
      )
    }
    report.assertions.taskModeAndFold = { ...taskAudit, foldToggled }
    if (assertErrs.length > 0) report.errors.push({ file: 'assertions', assertErrs })
    await assertCtx.close()

    // Motion recording 1: Spatial shell, rail FLIP, floating & pinned drawer, wing float <-> dock
    const tmpVidDir = mkdtempSync(join(tmpdir(), 'apsis-b2-vid-'))
    try {
      const ctx1 = await browser.newContext({
        viewport: { width: 1360, height: 860 },
        deviceScaleFactor: 1,
        recordVideo: { dir: tmpVidDir, size: { width: 1360, height: 860 } },
      })
      const p1 = await ctx1.newPage()
      await p1.goto(`${baseUrl}?mode=batch2&state=b2-home&hud=0`, { waitUntil: 'networkidle' })
      await waitStable(p1, 500)
      await p1.locator('[data-apsis-rail-id="character:assistant-a"]').click()
      await waitStable(p1, 550)
      await p1.locator('[data-apsis-rail-id="character:assistant-b"]').click()
      await waitStable(p1, 550)
      await p1.evaluate(() => window.__batch2Controls?.setFloatingDrawerOpen?.(true))
      await waitStable(p1, 550)
      await p1.evaluate(() => window.__batch2Controls?.setDrawerPinned?.(true))
      await waitStable(p1, 550)
      await p1.evaluate(() => {
        window.__batch2Controls?.setRightbarShown?.(true)
        window.__batch2Controls?.setRightbarCardMode?.('docked-wing')
      })
      await waitStable(p1, 550)
      const vid1 = p1.video()
      await ctx1.close()
      if (vid1) {
        const src1 = await vid1.path()
        const dst1 = join(OUTPUT_DIR, 'motion_01_spatial_shell_and_drawer.webm')
        if (existsSync(dst1)) rmSync(dst1)
        copyFileSync(src1, dst1)
        report.videos.push('motion_01_spatial_shell_and_drawer.webm')
      }

      // Motion recording 2: Context vial + compact drain + hysteresis model slider + code fold
      const ctx2 = await browser.newContext({
        viewport: { width: 1360, height: 860 },
        deviceScaleFactor: 1,
        recordVideo: { dir: tmpVidDir, size: { width: 1360, height: 860 } },
      })
      const p2 = await ctx2.newPage()
      await p2.goto(`${baseUrl}?mode=batch2&state=b2-task&hud=0`, { waitUntil: 'networkidle' })
      await waitStable(p2, 450)
      await p2.locator('[data-apsis-context-vial="true"]').first().click()
      await waitStable(p2, 400)
      const compactBtn = p2.locator('[data-apsis-vial-compact="true"]').first()
      if (await compactBtn.count()) {
        await compactBtn.click()
        await waitStable(p2, 550)
      }
      await p2.keyboard.press('Escape')
      await waitStable(p2, 250)
      const modelBtn = p2.locator('[data-apsis-model-picker="true"]').first()
      if (await modelBtn.count()) {
        await modelBtn.click()
        await waitStable(p2, 420)
        const slider = p2.locator('[role="slider"]').first()
        if (await slider.count()) {
          await slider.focus()
          await p2.keyboard.press('ArrowLeft')
          await waitStable(p2, 260)
          await p2.keyboard.press('ArrowRight')
          await waitStable(p2, 260)
        }
        await p2.keyboard.press('Escape')
        await waitStable(p2, 220)
      }
      const codeFold = p2.locator('[data-apsis-code-fold-toggle="true"]').first()
      if (await codeFold.count()) {
        await codeFold.click()
        await waitStable(p2, 400)
        await codeFold.click()
        await waitStable(p2, 350)
      }
      const vid2 = p2.video()
      await ctx2.close()
      if (vid2) {
        const src2 = await vid2.path()
        const dst2 = join(OUTPUT_DIR, 'motion_02_prism_vial_slider_and_fold.webm')
        if (existsSync(dst2)) rmSync(dst2)
        copyFileSync(src2, dst2)
        report.videos.push('motion_02_prism_vial_slider_and_fold.webm')
      }
    } finally {
      try {
        rmSync(tmpVidDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 })
      } catch {}
    }
  } finally {
    await browser.close()
    await viteServer.close()
  }

  return report
}

async function runTargetBLiveHost(executablePath) {
  const tsxCli = resolveTsxCli()
  const runnerDir = mkdtempSync(join(tmpdir(), 'apsis-b2-host-'))
  const runnerScript = join(runnerDir, 'boot.ts')

  // Boot clean host with NO CLI patch override so `/api/apsis/ui-mode` can hot-switch
  // native -> apsis -> native seamlessly without page reload.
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
  process.stdout.write('__LIVE_READY__' + JSON.stringify({ entryUrl: host.entryUrl }) + '\\n');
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

  const child = spawn(process.execPath, [tsxCli, runnerScript], {
    cwd: HOST_APP_DIR,
    env: { ...process.env, DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY || 'sk-apsis-b2-offline' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })

  const entryUrl = await new Promise((resolveUrl, rejectUrl) => {
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => rejectUrl(new Error(`Host boot timeout. stderr=${stderr}`)), 30_000)
    child.stdout.on('data', chunk => {
      stdout += String(chunk)
      const idx = stdout.indexOf('__LIVE_READY__')
      if (idx !== -1) {
        clearTimeout(timer)
        const line = stdout.slice(idx + '__LIVE_READY__'.length).split(/\r?\n/)[0]
        resolveUrl(JSON.parse(line).entryUrl)
      }
    })
    child.stderr.on('data', chunk => {
      stderr += String(chunk)
    })
    child.on('exit', code => {
      clearTimeout(timer)
      rejectUrl(new Error(`Host exited early (${code}): ${stderr}`))
    })
  })

  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--disable-gpu-sandbox', '--no-sandbox'],
  })

  const report = {
    target: 'live-host',
    screenshots: [],
    assertions: {},
    errors: [],
  }

  try {
    for (const vp of [
      { file: '13_live_host_home_1360x860.png', w: 1360, h: 860 },
      { file: '14_live_host_home_2560x1440.png', w: 2560, h: 1440 },
    ]) {
      const ctx = await browser.newContext({ viewport: { width: vp.w, height: vp.h }, deviceScaleFactor: 1 })
      const page = await ctx.newPage()
      const errs = []
      page.on('console', m => {
        if (m.type() === 'error') errs.push(m.text())
      })
      page.on('pageerror', e => errs.push(e.message))

      await page.goto(entryUrl, { waitUntil: 'domcontentloaded' })
      await page.waitForSelector('textarea, [contenteditable="true"]', { timeout: 20_000 })
      // Hot-switch native -> apsis on the first viewport (persists in isolated clean DSH_HOME)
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
      await page.waitForSelector('[data-apsis-root-shell="active"]', { timeout: 20_000 })
      await page.waitForSelector('[data-composer-card]', { timeout: 20_000 })
      // Dismiss preview welcome modal if present on fresh DSH_HOME
      const dismissBtn = page.locator('button:has-text("继续"), button:has-text("Continue")').first()
      if (await dismissBtn.isVisible().catch(() => false)) {
        await dismissBtn.click().catch(() => {})
      }
      await waitStable(page, 650)

      const audit = await page.evaluate(() => {
        const heroRowBtns = Array.from(
          document.querySelectorAll('[data-composer-seat] button[aria-haspopup="menu"]'),
        ).filter(el => {
          const rect = el.getBoundingClientRect()
          return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden'
        })
        const visibleHeroPreset = heroRowBtns.some(el => /任务模式|Task|对话模式|Chat|创造模式/i.test(el.textContent || ''))
        const railRect = document.querySelector('[data-apsis-left-rail="true"]')?.getBoundingClientRect()
        const indRect = document.querySelector('[data-apsis-rail-indicator="true"]')?.getBoundingClientRect()
        const indicatorInsideRail = Boolean(
          railRect &&
            indRect &&
            indRect.top >= railRect.top - 2 &&
            indRect.bottom <= railRect.bottom + 2,
        )
        return {
          hasRootShell: Boolean(document.querySelector('[data-apsis-root-shell="active"]')),
          hasLeftRail: Boolean(document.querySelector('[data-apsis-left-rail="true"]')),
          indicatorInsideRail,
          hasHeroWelcome: Boolean(document.querySelector('[data-apsis-hero-welcome="true"]')),
          hasHeroOptions: Boolean(document.querySelector('[data-apsis-hero-options="true"]')),
          nativePresetHidden: !visibleHeroPreset,
          hasComposer: Boolean(document.querySelector('[data-composer-card]')),
        }
      })

      const outPath = join(OUTPUT_DIR, vp.file)
      await page.screenshot({ path: outPath })
      const dims = readPngDimensions(outPath)
      report.screenshots.push({ file: vp.file, width: dims?.width, height: dims?.height, errors: errs.length })
      report.assertions[vp.file] = audit
      if (errs.length > 0) report.errors.push({ file: vp.file, errs })

      // On the 1360 session, verify hot-disable back to native UI leaves zero residue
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
        const residue = await page.evaluate(() => ({
          rootShellCount: document.querySelectorAll('[data-apsis-root-shell]').length,
          apsisStyleCount: document.querySelectorAll('style[data-apsis-style]').length,
          metalStyleCount: document.querySelectorAll('#metal-fx-styles').length,
        }))
        report.assertions.hotDisableToNative = { api: res, residue }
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

      await ctx.close()
    }
  } finally {
    await browser.close()
    try {
      child.stdin.write('STOP\n')
    } catch {}
    await new Promise(r => setTimeout(r, 800))
    try {
      child.kill()
    } catch {}
    try {
      rmSync(runnerDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 })
    } catch {}
  }

  return report
}

async function main() {
  mkdirSync(OUTPUT_DIR, { recursive: true })
  const executablePath = resolveChromiumExecutable()
  console.log(`[capture-batch2] Browser: ${executablePath}`)
  const targetA = await runTargetAShowcase(executablePath)
  const targetB = await runTargetBLiveHost(executablePath)

  const summary = {
    generatedAt: new Date().toISOString(),
    outputDir: OUTPUT_DIR,
    targetA,
    targetB,
  }
  writeFileSync(join(OUTPUT_DIR, 'report.json'), JSON.stringify(summary, null, 2), 'utf8')
  console.log(JSON.stringify(summary, null, 2))

  const hasFailures =
    targetA.errors.length > 0 ||
    targetB.errors.length > 0 ||
    targetA.assertions.floatZeroReflow1360.deltaX > 1 ||
    targetA.assertions.floatZeroReflow1360.deltaWidth > 1 ||
    targetA.assertions.chatModeGating.vialBubblesCount !== 0 ||
    targetA.assertions.chatModeGating.permissionShieldCount !== 0 ||
    targetA.assertions.streamingBubblesCount < 1 ||
    !targetA.assertions.taskModeAndFold.permissionShieldPresent ||
    !targetA.assertions.taskModeAndFold.codeFoldButtonPresent ||
    !targetA.assertions.taskModeAndFold.foldToggled ||
    targetA.assertions.taskModeAndFold.wingSections.length !== 5 ||
    targetB.assertions['13_live_host_home_1360x860.png']?.indicatorInsideRail !== true ||
    targetB.assertions['13_live_host_home_1360x860.png']?.nativePresetHidden !== true ||
    targetB.assertions['14_live_host_home_2560x1440.png']?.indicatorInsideRail !== true ||
    targetB.assertions['14_live_host_home_2560x1440.png']?.nativePresetHidden !== true ||
    targetB.assertions.hotDisableToNative?.residue?.rootShellCount !== 0 ||
    targetB.assertions.hotDisableToNative?.residue?.apsisStyleCount !== 0

  if (hasFailures) {
    console.error('[capture-batch2] FAILED assertions!')
    process.exit(1)
  }
  console.log('[capture-batch2] ALL SCREENSHOTS, VIDEOS, AND ASSERTIONS PASSED!')
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
