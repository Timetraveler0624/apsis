#!/usr/bin/env node
/**
 * Phase 4 Batch 1 visual verification, motion recording & programmatic regression harness.
 *
 * Captures & asserts:
 *   - Target A (Dev-only Showcase, zero backend):
 *       * 16 dpr-1 PNGs across 1360x860 & 2560x1440 (settled, docked, expanded, running,
 *         streaming, empty, error, overlays, float rightbar, reducedMotion, graphite)
 *       * 3 motion .webm recordings at 1360x860 (border-beam, thinking-orbs, metal-fx + liquid-gooey)
 *       * Programmatic assertions: metal-fx unmount/remount x2 (>= 12 animated frames / 1.5s),
 *         120px proximity glow gating, §5 single-protagonist mutex, 1360 floating rightbar
 *         zero-reflow (deltaX === 0, deltaWidth === 0, ~704px), fonts & CSS variable resolution
 *   - Target B (Isolated Live Apsis Host, temporary DSH_HOME — NEVER touches ~/.dsh):
 *       * Seeds an active conversation + blank Hero session, hot-enables apsis-ui-shell via
 *         POST /api/apsis/ui-mode, captures 4 dpr-1 PNGs (1360/2560 chat, 1360 empty, 1360
 *         body-portaled memory popover)
 *       * Asserts single-chat slot ownership, 704px reading column, composer overflow:visible,
 *         and native-mode zero-residue teardown via POST /api/apsis/ui-mode
 *
 * Output directory: `D:\workspace\agy_workspace\Apsis\collab\design\snaps\batch-1\`
 */

import { execFileSync, spawn } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const __filename = fileURLToPath(import.meta.url)
const PACKAGE_ROOT = resolve(__filename, '..', '..')
const REPO_ROOT = resolve(PACKAGE_ROOT, '..', '..')
const APSIS_ROOT = resolve(REPO_ROOT, '..')
const OUTPUT_DIR = resolve(APSIS_ROOT, 'collab', 'design', 'snaps', 'batch-1')
const SHOWCASE_CONFIG = resolve(PACKAGE_ROOT, 'showcase', 'vite.config.ts')
const PREPARE_FONTS_SCRIPT = resolve(PACKAGE_ROOT, 'scripts', 'prepare-fonts.mjs')
const HOST_APP_DIR = resolve(REPO_ROOT, 'apps', 'host')

function resolveChromiumExecutable() {
  const defaultPath = chromium.executablePath()
  if (defaultPath && existsSync(defaultPath)) {
    return defaultPath
  }

  const cacheCandidates = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'ms-playwright') : null,
    join(homedir(), '.cache', 'ms-playwright'),
    join(homedir(), 'Library', 'Caches', 'ms-playwright'),
  ].filter(Boolean)

  for (const cacheDir of cacheCandidates) {
    if (!existsSync(cacheDir)) continue
    const entries = readdirSync(cacheDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^chromium-\d+$/.test(entry.name))
      .sort((a, b) => {
        const na = Number.parseInt(a.name.slice('chromium-'.length), 10)
        const nb = Number.parseInt(b.name.slice('chromium-'.length), 10)
        return nb - na
      })
    for (const entry of entries) {
      const candidates = [
        join(cacheDir, entry.name, 'chrome-win64', 'chrome.exe'),
        join(cacheDir, entry.name, 'chrome-win', 'chrome.exe'),
        join(cacheDir, entry.name, 'chrome-linux64', 'chrome'),
        join(cacheDir, entry.name, 'chrome-linux-arm64', 'chrome'),
        join(cacheDir, entry.name, 'chrome-linux', 'chrome'),
        join(
          cacheDir,
          entry.name,
          'chrome-mac-arm64',
          'Google Chrome for Testing.app',
          'Contents',
          'MacOS',
          'Google Chrome for Testing',
        ),
        join(
          cacheDir,
          entry.name,
          'chrome-mac',
          'Google Chrome for Testing.app',
          'Contents',
          'MacOS',
          'Google Chrome for Testing',
        ),
        join(
          cacheDir,
          entry.name,
          'chrome-mac-arm64',
          'Chromium.app',
          'Contents',
          'MacOS',
          'Chromium',
        ),
        join(
          cacheDir,
          entry.name,
          'chrome-mac',
          'Chromium.app',
          'Contents',
          'MacOS',
          'Chromium',
        ),
      ]
      for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate
      }
    }
  }

  const systemCandidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          ]
        : [
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
          ]
  for (const candidate of systemCandidates) {
    if (existsSync(candidate)) return candidate
  }

  throw new Error(
    'Unable to locate Chromium executable for playwright-core. Install Chromium or set PLAYWRIGHT_BROWSERS_PATH.',
  )
}

function readPngDimensions(filePath) {
  const buf = readFileSync(filePath)
  if (buf.length < 24 || buf.toString('ascii', 1, 4) !== 'PNG') {
    return null
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  }
}

async function waitForSettle(page, delayMs = 180) {
  await page.evaluate(async () => {
    await document.fonts.ready
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
  })
  if (delayMs > 0) {
    await page.waitForTimeout(delayMs)
  }
}

async function sleep(ms) {
  await new Promise(r => setTimeout(r, ms))
}

async function removeDirWithRetry(targetDir) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      rmSync(targetDir, { recursive: true, force: true })
      return
    } catch {
      await sleep(150)
    }
  }
}

function ensureFontsPrepared() {
  const manifestPath = resolve(PACKAGE_ROOT, 'lib', 'fonts', 'manifest.json')
  if (!existsSync(manifestPath)) {
    console.log('[capture-batch1] Preparing offline fonts...')
    execFileSync(process.execPath, [PREPARE_FONTS_SCRIPT], { stdio: 'inherit' })
  }
}

function hasFfmpeg() {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

function recordCheck(report, name, pass, detail) {
  report.checks[name] = { pass: Boolean(pass), detail }
  if (!pass) {
    report.failures.push(`${name}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  }
}

async function scrollShowcaseTo(page, where) {
  if (!where) return
  await page.evaluate((pos) => {
    const root = document.querySelector('[data-apsis-single-chat-showcase="true"]')
    if (!root) return
    const candidates = Array.from(root.querySelectorAll('div')).filter((el) => {
      const style = getComputedStyle(el)
      return (style.overflowY === 'auto' || style.overflowY === 'scroll') && el.scrollHeight > el.clientHeight
    })
    const scrollEl = candidates[0]
    if (!scrollEl) return
    if (pos === 'bottom') {
      scrollEl.scrollTop = scrollEl.scrollHeight
    } else if (pos === 'top') {
      scrollEl.scrollTop = 0
    }
  }, where)
}

async function auditCssVarsAndFonts(page) {
  return page.evaluate(async () => {
    await document.fonts.ready
    const loadedFonts = [...new Set(
      Array.from(document.fonts)
        .filter(f => f.status === 'loaded')
        .map(f => f.family.replace(/^["']|["']$/g, '')),
    )]

    const rootEl = document.querySelector('[data-apsis-theme]') ?? document.documentElement
    const csRoot = getComputedStyle(rootEl)
    const beamEl = document.querySelector('[data-apsis-beam="true"]')
    const csBeam = beamEl ? getComputedStyle(beamEl) : csRoot

    const used = new Set()
    for (const sheet of Array.from(document.styleSheets)) {
      let rules
      try {
        rules = sheet.cssRules
      } catch {
        continue
      }
      const walk = (ruleList) => {
        for (const r of Array.from(ruleList)) {
          if (r.cssRules) walk(r.cssRules)
          if (r.style) {
            for (const prop of Array.from(r.style)) {
              const val = r.style.getPropertyValue(prop)
              // Only require top-level resolution for var(--apsis-foo) without an explicit fallback;
              // optional component-local overrides like var(--apsis-hero-accent, var(--apsis-accent))
              // still validate their inner var(--apsis-accent) token.
              for (const m of val.matchAll(/var\(\s*(--apsis-[a-zA-Z0-9_-]+)\s*\)/g)) {
                used.add(m[1])
              }
            }
          }
        }
      }
      walk(rules)
    }
    const unresolved = [...used].filter(v => !csBeam.getPropertyValue(v).trim() && !csRoot.getPropertyValue(v).trim())
    return {
      loadedFonts,
      usedApsisVars: used.size,
      unresolvedApsisVars: unresolved,
    }
  })
}

async function captureShowcase(browser, stageDir, captured, report) {
  console.log('[capture-batch1] Starting dev-only Showcase Vite server...')
  const server = await createServer({
    configFile: SHOWCASE_CONFIG,
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: false,
    },
    logLevel: 'warn',
  })
  await server.listen()
  const address = server.httpServer?.address()
  if (!address || typeof address === 'string') {
    await server.close()
    throw new Error('Failed to resolve Showcase Vite server address')
  }
  const baseUrl = `http://127.0.0.1:${address.port}/`
  console.log(`[capture-batch1] Showcase serving at ${baseUrl}`)

  const showcaseShots = [
    { file: 'a_1360_chat_settled.png', state: 'chat-settled', width: 1360, height: 860, theme: 'nord', scroll: 'top' },
    { file: 'a_2560_chat_settled.png', state: 'chat-settled', width: 2560, height: 1440, theme: 'nord', scroll: 'top' },
    { file: 'a_2560_rightbar_docked.png', state: 'rightbar-docked', width: 2560, height: 1440, theme: 'nord', scroll: 'top' },
    { file: 'a_1360_chat_expanded.png', state: 'chat-expanded', width: 1360, height: 860, theme: 'nord', scroll: 'top' },
    { file: 'a_2560_chat_expanded.png', state: 'chat-expanded', width: 2560, height: 1440, theme: 'nord', scroll: 'top' },
    { file: 'a_1360_chat_running.png', state: 'chat-running', width: 1360, height: 860, theme: 'nord', scroll: 'bottom' },
    { file: 'a_2560_chat_running.png', state: 'chat-running', width: 2560, height: 1440, theme: 'nord', scroll: 'bottom' },
    { file: 'a_1360_chat_streaming.png', state: 'chat-streaming', width: 1360, height: 860, theme: 'nord', scroll: 'bottom', extraDelayMs: 650 },
    { file: 'a_2560_chat_streaming.png', state: 'chat-streaming', width: 2560, height: 1440, theme: 'nord', scroll: 'bottom', extraDelayMs: 650 },
    { file: 'a_1360_chat_empty.png', state: 'chat-empty', width: 1360, height: 860, theme: 'nord' },
    { file: 'a_2560_chat_empty.png', state: 'chat-empty', width: 2560, height: 1440, theme: 'nord' },
    { file: 'a_1360_chat_error.png', state: 'chat-error', width: 1360, height: 860, theme: 'nord', scroll: 'top' },
    { file: 'a_1360_chat_overlays.png', state: 'chat-overlays', width: 1360, height: 860, theme: 'nord', extraDelayMs: 550 },
    { file: 'a_1360_rightbar_float.png', state: 'rightbar-float', width: 1360, height: 860, theme: 'nord', scroll: 'top' },
    { file: 'a_1360_reduced_motion.png', state: 'chat-streaming', width: 1360, height: 860, theme: 'nord', reducedMotion: true, scroll: 'bottom' },
    { file: 'a_1360_theme_graphite.png', state: 'chat-settled', width: 1360, height: 860, theme: 'graphite', scroll: 'top' },
  ]

  const allShowcaseErrors = []
  const dimMismatches = []
  const videoTmpDir = mkdtempSync(join(tmpdir(), 'apsis-batch1-video-'))
  const ffmpegAvailable = hasFfmpeg()

  try {
    // 1. Capture all 16 Showcase PNGs
    for (const shot of showcaseShots) {
      const context = await browser.newContext({
        viewport: { width: shot.width, height: shot.height },
        deviceScaleFactor: 1,
        locale: 'zh-CN',
        colorScheme: 'dark',
      })
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', err => errors.push(String(err)))
      page.on('response', res => {
        if (res.status() >= 400 && !res.url().endsWith('/favicon.ico')) {
          errors.push(`HTTP ${res.status()} ${res.url()}`)
        }
      })
      page.on('console', msg => {
        if (msg.type() === 'error') errors.push(msg.text())
      })

      const q = new URLSearchParams({
        state: shot.state,
        theme: shot.theme,
        hud: '0',
        animate: '0',
      })
      if (shot.reducedMotion) q.set('reducedMotion', '1')
      await page.goto(`${baseUrl}?${q.toString()}`, { waitUntil: 'networkidle' })
      await waitForSettle(page, shot.extraDelayMs ?? 300)
      if (shot.scroll) {
        await scrollShowcaseTo(page, shot.scroll)
        await waitForSettle(page, 120)
      }

      // Hover slightly near metal send on chat-settled? No, keep settled clean & verify glow programmatically + in motion video.
      const outPath = join(stageDir, shot.file)
      const finalPath = join(OUTPUT_DIR, shot.file)
      await page.screenshot({ path: outPath, type: 'png' })
      await context.close()

      const dims = readPngDimensions(outPath)
      const size = statSync(outPath).size
      if (!dims || dims.width !== shot.width || dims.height !== shot.height) {
        dimMismatches.push({ file: shot.file, expected: `${shot.width}x${shot.height}`, actual: dims })
      }
      if (errors.length > 0) {
        allShowcaseErrors.push({ file: shot.file, errors })
      }
      captured.push({ file: shot.file, path: finalPath, kind: 'png', size, dims, target: 'showcase' })
      console.log(`[capture-batch1]   PNG  ${shot.file} (${dims?.width}x${dims?.height}, ${(size / 1024).toFixed(1)} KB)`)
    }

    recordCheck(report, 'showcase.pngDimensions', dimMismatches.length === 0, {
      total: showcaseShots.length,
      mismatches: dimMismatches,
    })

    // 2. Programmatic Showcase Assertions (on dedicated 1360x860 interactive page)
    {
      const context = await browser.newContext({
        viewport: { width: 1360, height: 860 },
        deviceScaleFactor: 1,
        locale: 'zh-CN',
        colorScheme: 'dark',
      })
      const page = await context.newPage()
      const assertErrors = []
      page.on('pageerror', err => assertErrors.push(String(err)))
      page.on('console', msg => {
        if (msg.type() === 'error') assertErrors.push(msg.text())
      })

      await page.goto(`${baseUrl}?state=chat-settled&theme=nord&hud=0&animate=0`, { waitUntil: 'networkidle' })
      await waitForSettle(page, 500)

      // 2a. Fonts & CSS variables audit
      const cssAndFonts = await auditCssVarsAndFonts(page)
      recordCheck(
        report,
        'showcase.fontsAndCssVars',
        cssAndFonts.loadedFonts.length > 0 && cssAndFonts.unresolvedApsisVars.length === 0,
        cssAndFonts,
      )

      // 2b. Floating rightbar zero-reflow check at 1360x860
      const measureReadingCol = () => page.evaluate(() => {
        const composer = document.querySelector('[data-apsis-showcase-composer="true"]')
        const article = document.querySelector('[data-apsis-single-chat-showcase="true"] article')
        const cRect = composer?.getBoundingClientRect()
        const aRect = article?.getBoundingClientRect()
        const docOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth
        return {
          composer: cRect ? { x: Math.round(cRect.left), w: Math.round(cRect.width) } : null,
          article: aRect ? { x: Math.round(aRect.left), w: Math.round(aRect.width) } : null,
          docOverflow,
        }
      })

      const colCollapsed = await measureReadingCol()
      await page.evaluate(() => window.__showcaseControls?.setState('rightbar-float'))
      await waitForSettle(page, 300)
      const colFloat = await measureReadingCol()
      const deltaX = (colFloat.article?.x ?? 0) - (colCollapsed.article?.x ?? 0)
      const deltaWidth = (colFloat.article?.w ?? 0) - (colCollapsed.article?.w ?? 0)
      const compDeltaX = (colFloat.composer?.x ?? 0) - (colCollapsed.composer?.x ?? 0)
      const compDeltaW = (colFloat.composer?.w ?? 0) - (colCollapsed.composer?.w ?? 0)
      const widthNear704 =
        colCollapsed.article !== null &&
        Math.abs(colCollapsed.article.w - 704) <= 2 &&
        colCollapsed.composer !== null &&
        Math.abs(colCollapsed.composer.w - 704) <= 2
      recordCheck(
        report,
        'showcase.floatRightbarZeroReflow',
        deltaX === 0 &&
          deltaWidth === 0 &&
          compDeltaX === 0 &&
          compDeltaW === 0 &&
          widthNear704 &&
          !colCollapsed.docOverflow &&
          !colFloat.docOverflow,
        { colCollapsed, colFloat, deltaX, deltaWidth, compDeltaX, compDeltaW },
      )

      // 2c. §5 Single-protagonist mutex across chat-settled, chat-running, chat-streaming
      // Keep pointer far (300px+ away) so running/streaming stop button stays calmly parked
      await page.mouse.move(100, 100)
      await page.waitForTimeout(150)

      const inspectHeroState = async (stateId) => {
        await page.evaluate(id => window.__showcaseControls?.setState(id), stateId)
        await waitForSettle(page, 350)
        return page.evaluate(() => {
          const root = document.querySelector('[data-apsis-single-chat-showcase="true"]')
          const beam = document.querySelector('[data-apsis-beam="true"]')
          const metal = document.querySelector('[data-apsis-metal-send="true"]')
          const liveOrbs = document.querySelectorAll('[data-apsis-live-orb="true"]').length
          return {
            heroAttr: root?.getAttribute('data-chat-fx-hero'),
            beamActive: beam?.getAttribute('data-apsis-beam-active'),
            metalMode: metal?.getAttribute('data-apsis-metal-mode'),
            metalRunning: metal?.getAttribute('data-apsis-metal-running'),
            metalPaused: metal?.getAttribute('data-apsis-metal-paused'),
            metalGlow: metal?.getAttribute('data-apsis-metal-glow'),
            hasMetalFxRoot: Boolean(metal?.querySelector('.metal-fx-root')),
            liveOrbs,
          }
        })
      }

      const heroSettled = await inspectHeroState('chat-settled')
      const heroRunning = await inspectHeroState('chat-running')
      const heroStreaming = await inspectHeroState('chat-streaming')
      const mutexOk =
        heroSettled.heroAttr === 'metal-fx' &&
        heroSettled.beamActive === 'false' &&
        heroSettled.liveOrbs === 0 &&
        heroSettled.metalMode === 'send' &&
        heroSettled.metalRunning === 'false' &&
        heroSettled.metalPaused === 'false' &&
        heroSettled.hasMetalFxRoot &&
        heroRunning.heroAttr === 'thinking-orbs' &&
        heroRunning.liveOrbs >= 1 &&
        heroRunning.beamActive === 'false' &&
        heroRunning.metalMode === 'stop' &&
        heroRunning.metalRunning === 'true' &&
        heroRunning.metalPaused === 'true' &&
        heroRunning.metalGlow === 'false' &&
        heroRunning.hasMetalFxRoot &&
        heroStreaming.heroAttr === 'border-beam' &&
        heroStreaming.beamActive === 'true' &&
        heroStreaming.liveOrbs === 0 &&
        heroStreaming.metalMode === 'stop' &&
        heroStreaming.metalRunning === 'true' &&
        heroStreaming.metalPaused === 'true' &&
        heroStreaming.metalGlow === 'false' &&
        heroStreaming.hasMetalFxRoot
      recordCheck(report, 'showcase.singleProtagonistMutex', mutexOk, {
        settled: heroSettled,
        running: heroRunning,
        streaming: heroStreaming,
      })

      // 2d. metal-fx 120px proximity glow & flow gating (both send mode and unified stop mode)
      const readMetalProbe = () =>
        page.evaluate(() => {
          const el = document.querySelector('[data-apsis-metal-send="true"]')
          const svg = el?.querySelector('.metal-fx-glow-svg')
          return {
            modeAttr: el?.getAttribute('data-apsis-metal-mode'),
            runningAttr: el?.getAttribute('data-apsis-metal-running'),
            glowAttr: el?.getAttribute('data-apsis-metal-glow'),
            pausedAttr: el?.getAttribute('data-apsis-metal-paused'),
            hasMetalFxRoot: Boolean(el?.querySelector('.metal-fx-root')),
            svgExists: Boolean(svg),
            opacity: svg ? Number.parseFloat(getComputedStyle(svg).opacity) : null,
          }
        })

      await page.evaluate(() => window.__showcaseControls?.setState('chat-settled'))
      await waitForSettle(page, 400)
      const sendBox = await page.locator('[data-apsis-metal-send="true"]').boundingBox()

      // Pointer far (300px+ away) in send mode
      await page.mouse.move(100, 100)
      await page.waitForTimeout(300)
      const glowFar = await readMetalProbe()

      // Pointer within 40px + non-empty draft in send mode
      await page.mouse.move(sendBox.x + sendBox.width / 2 - 28, sendBox.y + sendBox.height / 2 - 8)
      await page.waitForTimeout(350)
      const glowNear = await readMetalProbe()

      // Empty draft while pointer stays within 40px in send mode
      await page.evaluate(() => window.__showcaseControls?.setDraft(''))
      await page.waitForTimeout(320)
      const glowEmpty = await readMetalProbe()

      // Unified Stop button (chat-streaming): far -> static/no-glow; near (<=40px) -> flowing/glow; far again -> static/no-glow
      await page.evaluate(() => window.__showcaseControls?.setState('chat-streaming'))
      await waitForSettle(page, 350)
      await page.mouse.move(100, 100)
      await page.waitForTimeout(350)
      const stopFar = await readMetalProbe()

      const stopBox = await page.locator('[data-apsis-metal-send="true"]').boundingBox()
      await page.mouse.move(stopBox.x + stopBox.width / 2 - 24, stopBox.y + stopBox.height / 2 - 6)
      await page.waitForTimeout(350)
      const stopNear = await readMetalProbe()

      await page.mouse.move(100, 100)
      await page.waitForTimeout(350)
      const stopFarAgain = await readMetalProbe()

      const proximityOk =
        glowFar.glowAttr === 'false' &&
        glowFar.svgExists &&
        glowFar.opacity === 0 &&
        glowNear.glowAttr === 'true' &&
        glowNear.pausedAttr === 'false' &&
        typeof glowNear.opacity === 'number' &&
        glowNear.opacity > 0.5 &&
        glowEmpty.glowAttr === 'false' &&
        glowEmpty.pausedAttr === 'true' &&
        glowEmpty.opacity === 0 &&
        stopFar.hasMetalFxRoot &&
        stopFar.modeAttr === 'stop' &&
        stopFar.runningAttr === 'true' &&
        stopFar.pausedAttr === 'true' &&
        stopFar.glowAttr === 'false' &&
        stopFar.svgExists &&
        stopFar.opacity === 0 &&
        stopNear.hasMetalFxRoot &&
        stopNear.modeAttr === 'stop' &&
        stopNear.runningAttr === 'true' &&
        stopNear.pausedAttr === 'false' &&
        stopNear.glowAttr === 'true' &&
        typeof stopNear.opacity === 'number' &&
        stopNear.opacity > 0.5 &&
        stopFarAgain.modeAttr === 'stop' &&
        stopFarAgain.pausedAttr === 'true' &&
        stopFarAgain.glowAttr === 'false' &&
        stopFarAgain.opacity === 0
      recordCheck(report, 'showcase.metalProximityGlow120px', proximityOk, {
        glowFar,
        glowNear,
        glowEmpty,
        stopFar,
        stopNear,
        stopFarAgain,
      })

      // 2e. metal-fx unmount/remount x2 regression test (>= 12 distinct animated frames over 1500ms)
      await page.evaluate(() => {
        window.__showcaseControls?.setState('chat-settled')
      })
      await waitForSettle(page, 350)
      const remountResult = await page.evaluate(async () => {
        const keeperBefore = document.querySelectorAll('[data-apsis-metal-keeper="true"]').length
        await window.__showcaseControls?.remountMetalSend()
        await new Promise(r => setTimeout(r, 80))
        await window.__showcaseControls?.remountMetalSend()
        await new Promise(r => setTimeout(r, 140))

        const keeperAfter = document.querySelectorAll('[data-apsis-metal-keeper="true"]').length
        const canvas = document.querySelector('[data-apsis-metal-send="true"] .metal-fx-canvas')
        if (!(canvas instanceof HTMLCanvasElement) || canvas.width === 0 || canvas.height === 0) {
          return { frames: 0, fps: 0, keeperBefore, keeperAfter, reason: 'metal-fx-canvas missing or zero-sized' }
        }
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        if (!ctx) {
          return { frames: 0, fps: 0, keeperBefore, keeperAfter, reason: '2D context unavailable' }
        }

        const sample = () => {
          const w = canvas.width
          const h = canvas.height
          const data = ctx.getImageData(0, 0, w, h).data
          const cx = w / 2
          const cy = h / 2
          const r = Math.max(1, Math.min(w, h) / 2 - 1)
          let nonZero = 0
          const parts = []
          for (let i = 0; i < 24; i += 1) {
            const a = (i / 24) * Math.PI * 2
            const px = Math.max(0, Math.min(w - 1, Math.round(cx + Math.cos(a) * r)))
            const py = Math.max(0, Math.min(h - 1, Math.round(cy + Math.sin(a) * r)))
            const idx = (py * w + px) * 4
            const al = data[idx + 3]
            if (al > 10) nonZero += 1
            parts.push(`${data[idx]},${data[idx + 1]},${data[idx + 2]},${al}`)
          }
          return nonZero > 0 ? parts.join('|') : ''
        }

        return new Promise((resolveDone) => {
          const durationMs = 1500
          const start = performance.now()
          let prev = ''
          let frames = 0
          let rafTicks = 0
          const tick = (now) => {
            rafTicks += 1
            const sig = sample()
            if (sig && sig !== prev) {
              frames += 1
              prev = sig
            }
            if (now - start >= durationMs) {
              resolveDone({
                frames,
                fps: Number((frames / (durationMs / 1000)).toFixed(1)),
                rafTicks,
                keeperBefore,
                keeperAfter,
              })
              return
            }
            requestAnimationFrame(tick)
          }
          requestAnimationFrame(tick)
        })
      })

      recordCheck(
        report,
        'showcase.metalRemountX2Frames',
        remountResult.frames >= 12 && remountResult.keeperAfter >= 1,
        remountResult,
      )

      await context.close()
      if (assertErrors.length > 0) {
        allShowcaseErrors.push({ file: 'programmatic-assertions', errors: assertErrors })
      }
    }

    recordCheck(report, 'showcase.zeroConsoleAndPageErrors', allShowcaseErrors.length === 0, {
      errors: allShowcaseErrors,
    })

    // 3. Record 3 motion .webm videos at 1360x860
    const motions = [
      {
        file: 'motion_border_beam_streaming.webm',
        initialState: 'chat-streaming',
        scroll: 'bottom',
        run: async (page) => {
          await page.waitForTimeout(3000)
        },
      },
      {
        file: 'motion_thinking_orb_running.webm',
        initialState: 'chat-running',
        scroll: 'bottom',
        run: async (page) => {
          await page.waitForTimeout(3000)
        },
      },
      {
        file: 'motion_metal_and_gooey.webm',
        initialState: 'chat-settled',
        scroll: 'top',
        run: async (page) => {
          await page.mouse.move(140, 140)
          await page.waitForTimeout(450)
          const sendBox = await page.locator('[data-apsis-metal-send="true"]').boundingBox()
          if (sendBox) {
            await page.mouse.move(sendBox.x + sendBox.width / 2 - 22, sendBox.y + sendBox.height / 2 - 8, { steps: 16 })
          }
          await page.waitForTimeout(1050)
          await page.mouse.move(180, 220, { steps: 10 })
          await page.waitForTimeout(300)
          const attachTrigger = page.locator('[data-apsis-attach-menu="true"] button[aria-haspopup="menu"]').first()
          if (await attachTrigger.isVisible().catch(() => false)) {
            await attachTrigger.click()
            await page.waitForTimeout(950)
            await attachTrigger.click()
            await page.waitForTimeout(550)
          }
        },
      },
    ]

    for (const motion of motions) {
      const subDir = join(videoTmpDir, motion.file.replace(/\.webm$/, ''))
      mkdirSync(subDir, { recursive: true })
      const context = await browser.newContext({
        viewport: { width: 1360, height: 860 },
        deviceScaleFactor: 1,
        locale: 'zh-CN',
        colorScheme: 'dark',
        recordVideo: {
          dir: subDir,
          size: { width: 1360, height: 860 },
        },
      })
      const recordOriginMs = Date.now()
      const page = await context.newPage()
      const video = page.video()
      await page.goto(`${baseUrl}?state=${motion.initialState}&theme=nord&hud=0&animate=1`, {
        waitUntil: 'networkidle',
      })
      await waitForSettle(page, 650)
      if (motion.scroll) {
        await scrollShowcaseTo(page, motion.scroll)
        await waitForSettle(page, 150)
      }
      const trimStartSec = Math.max(0, (Date.now() - recordOriginMs) / 1000)
      await motion.run(page)
      await context.close()

      const rawPath = join(subDir, 'raw.webm')
      const outPath = join(stageDir, motion.file)
      const finalPath = join(OUTPUT_DIR, motion.file)
      await video.saveAs(rawPath)
      if (ffmpegAvailable) {
        execFileSync(
          'ffmpeg',
          [
            '-y',
            '-i',
            rawPath,
            '-ss',
            trimStartSec.toFixed(3),
            '-c:v',
            'libvpx',
            '-crf',
            '12',
            '-b:v',
            '3M',
            '-an',
            outPath,
          ],
          { stdio: 'pipe' },
        )
      } else {
        writeFileSync(outPath, readFileSync(rawPath))
      }
      const size = statSync(outPath).size
      captured.push({
        file: motion.file,
        path: finalPath,
        kind: 'webm',
        size,
        dims: { width: 1360, height: 860 },
        target: 'showcase',
      })
      console.log(
        `[capture-batch1]   WEBM ${motion.file} (1360x860, trimmed ${trimStartSec.toFixed(2)}s, ${(size / 1024).toFixed(1)} KB)`,
      )
    }
  } finally {
    await server.close()
    await removeDirWithRetry(videoTmpDir)
  }
}

function createSampleWorkspace(baseDir) {
  const wsDir = join(baseDir, 'apsis-batch1-workspace')
  mkdirSync(join(wsDir, 'src'), { recursive: true })
  writeFileSync(
    join(wsDir, 'README.md'),
    '# Apsis Phase 4 Batch 1 Verification Workspace\n\nSingle-chat frameless prose, crystal-glass composer, and micro-FX verification.\n',
    'utf8',
  )
  writeFileSync(
    join(wsDir, 'src', 'scroll-anchor.ts'),
    [
      'export function createStickToBottom(thresholdPx = 48) {',
      '  let pinned = true',
      '  return {',
      '    update(scrollHeight: number, scrollTop: number, clientHeight: number) {',
      '      pinned = scrollHeight - scrollTop - clientHeight <= thresholdPx',
      '      return pinned',
      '    },',
      '  }',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )
  return wsDir
}

function resolveTsxCli() {
  const candidates = [
    join(HOST_APP_DIR, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error('Unable to locate tsx CLI under apps/host/node_modules/tsx')
}

async function startIsolatedLiveHost(tmpRoot, sampleWorkspaceDir) {
  const tsxCli = resolveTsxCli()
  const runnerScript = join(tmpRoot, 'live-host-batch1-runner.mts')

  writeFileSync(
    runnerScript,
    `
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const hostIndexUrl = pathToFileURL(process.env.APSIS_HOST_SRC_INDEX!).href
const { bootApsisHost } = await import(hostIndexUrl)
const sampleWorkspaceDir = process.env.APSIS_SAMPLE_WORKSPACE!

// Boot clean isolated DSH_HOME (never touches ~/.dsh); UI starts in native mode so the
// test harness verifies live enable AND teardown via POST /api/apsis/ui-mode.
const host = await bootApsisHost({
  mode: 'clean',
  port: 0,
  openBrowser: false,
})

try {
  const ctx = host.ctx as any
  const workspaceRegistry = ctx.get('workspaceRegistry')
  const sessionController = ctx.get('sessionController')
  const sessions = ctx.get('sessions')
  const sessionTitle = ctx.get('sessionTitle')

  if (!workspaceRegistry || !sessionController || !sessions) {
    throw new Error('Required Host services not ready')
  }

  const workspace = await workspaceRegistry.create(sampleWorkspaceDir, 'Apsis · 第1批验收')

  // 1. Seed realistic active single-chat conversation (user -> tool call -> settled assistant prose + code)
  const active = await sessionController.create({ workspaceId: workspace.id })
  const session = sessions.get(active.sessionId)
  if (!session) throw new Error('Active session missing in SessionStore')

  const targetFilePath = join(sampleWorkspaceDir, 'src', 'scroll-anchor.ts')
  const callId = \`call_\${randomUUID().replace(/-/g, '').slice(0, 12)}\`
  const toolArgs = JSON.stringify({ path: targetFilePath, offset: 1, limit: 20 })
  const toolOutput = [
    \`File: \${targetFilePath}\`,
    '1: export function createStickToBottom(thresholdPx = 48) {',
    '2:   let pinned = true',
    '3:   return {',
    '4:     update(scrollHeight: number, scrollTop: number, clientHeight: number) {',
    '5:       pinned = scrollHeight - scrollTop - clientHeight <= thresholdPx',
    '6:       return pinned',
    '7:     },',
    '8:   }',
    '9: }',
  ].join('\\n')

  const assistantMarkdown = [
    '已核对 \`src/scroll-anchor.ts\` 与单聊消息流布局，确认以下几点：',
    '',
    '- **无外框自然排版**：AI 回复直接铺在 Nord 远景与阅读栏 scrim 上，用户消息右对齐且不加气泡。',
    '- **独立内容容器**：代码块与展开后的工具输出保留深底与 \`1px\` 内描边，不出现卡片套卡片。',
    '',
    '\`\`\`typescript',
    'export function createStickToBottom(thresholdPx = 48) {',
    '  let pinned = true',
    '  return {',
    '    update(scrollHeight: number, scrollTop: number, clientHeight: number) {',
    '      pinned = scrollHeight - scrollTop - clientHeight <= thresholdPx',
    '      return pinned',
    '    },',
    '  }',
    '}',
    '\`\`\`',
  ].join('\\n')

  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append(
    'user/message',
    {
      id: randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [
        {
          type: 'text',
          text: '核对一下单聊对话屏的无外框消息排布、704px 默认阅读栏宽，以及 src/scroll-anchor.ts 的贴底判断逻辑。',
        },
      ],
    },
    { surfaceOp: 'append' },
  )
  session.append(
    'assistant/message',
    {
      turn: 1,
      step: 1,
      message: {
        id: randomUUID(),
        role: 'assistant',
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
        content: [
          { type: 'text', text: '先读取 \`src/scroll-anchor.ts\` 确认贴底阈值实现。' },
          { type: 'tool-call', id: callId, name: 'read_file', arguments: toolArgs },
        ],
      },
      stream: [],
    },
    { surfaceOp: 'append' },
  )
  session.append('tool/call', { turn: 1, step: 1, callId, name: 'read_file', arguments: toolArgs })
  session.append(
    'tool/result',
    {
      turn: 1,
      step: 1,
      message: {
        id: randomUUID(),
        role: 'tool',
        toolCallId: callId,
        source: { kind: 'tool', callId },
        isError: false,
        content: [{ type: 'text', text: toolOutput }],
      },
    },
    { surfaceOp: 'append' },
  )
  session.append('step/end', { turn: 1, step: 1 })

  session.append('step/start', { turn: 1, step: 2 })
  session.append(
    'assistant/message',
    {
      turn: 1,
      step: 2,
      message: {
        id: randomUUID(),
        role: 'assistant',
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
        content: [{ type: 'text', text: assistantMarkdown }],
      },
      stream: [],
    },
    { surfaceOp: 'append' },
  )
  session.append('step/end', { turn: 1, step: 2 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  if (sessionTitle) {
    sessionTitle.rename(session, '第 1 批单聊实机验收')
  }
  await sessions.flush(session)

  // 2. Seed a blank Hero session
  const blank = await sessionController.create({ workspaceId: workspace.id })
  const blankSession = sessions.get(blank.sessionId)
  if (blankSession) {
    if (sessionTitle) {
      sessionTitle.rename(blankSession, '空白新会话 Hero')
    }
    await sessions.flush(blankSession)
  }

  process.stdout.write(
    '__APSIS_LIVE_READY__' +
      JSON.stringify({
        entryUrl: host.entryUrl,
        activeSessionId: active.sessionId,
        blankSessionId: blank.sessionId,
      }) +
      '\\n',
  )

  await new Promise<void>(resolveStop => {
    process.stdin.resume()
    process.stdin.on('end', () => resolveStop())
    process.on('SIGTERM', () => resolveStop())
    process.on('SIGINT', () => resolveStop())
  })
} finally {
  await host.stop()
}
`,
    'utf8',
  )

  const isPosix = process.platform !== 'win32'
  const child = spawn(process.execPath, [tsxCli, runnerScript], {
    cwd: HOST_APP_DIR,
    env: {
      ...process.env,
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY || 'sk-apsis-batch1-offline-dummy',
      APSIS_HOST_SRC_INDEX: join(HOST_APP_DIR, 'src', 'index.ts'),
      APSIS_SAMPLE_WORKSPACE: sampleWorkspaceDir,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: isPosix,
    windowsHide: true,
  })

  const forceKillTree = () => {
    try {
      if (process.platform === 'win32' && child.pid) {
        execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
        return
      }
      if (isPosix && child.pid) {
        process.kill(-child.pid, 'SIGKILL')
        return
      }
    } catch {
      // fall through to direct child.kill
    }
    try {
      child.kill('SIGKILL')
    } catch {
      // ignore
    }
  }

  let cleanupPromise = null
  const cleanupHost = () => {
    if (cleanupPromise) return cleanupPromise
    cleanupPromise = new Promise((resolveExit) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolveExit()
        return
      }
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        resolveExit()
      }
      const killTimer = setTimeout(() => {
        forceKillTree()
        finish()
      }, 10_000)
      killTimer.unref?.()
      child.once('exit', finish)
      child.once('close', finish)
      try {
        child.stdin?.end()
      } catch {
        forceKillTree()
      }
    })
    return cleanupPromise
  }

  let stdoutLog = ''
  let stdoutRemainder = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')

  let readyInfo
  try {
    readyInfo = await new Promise((resolveReady, rejectReady) => {
      let done = false
      const settle = (fn, value) => {
        if (done) return
        done = true
        clearTimeout(timer)
        child.stdout.off('data', onStdout)
        child.off('error', onError)
        child.off('exit', onExit)
        fn(value)
      }

      const timer = setTimeout(() => {
        settle(
          rejectReady,
          new Error(`Timed out waiting for live Host boot.\nSTDOUT:\n${stdoutLog}\nSTDERR:\n${stderr}`),
        )
      }, 60_000)
      timer.unref?.()

      const marker = '__APSIS_LIVE_READY__'
      const onStdout = (chunk) => {
        stdoutLog += chunk
        stdoutRemainder += chunk
        let nlIdx = stdoutRemainder.indexOf('\n')
        while (nlIdx !== -1) {
          const rawLine = stdoutRemainder.slice(0, nlIdx).replace(/\r$/, '')
          stdoutRemainder = stdoutRemainder.slice(nlIdx + 1)
          const markerIdx = rawLine.indexOf(marker)
          if (markerIdx !== -1) {
            const payload = rawLine.slice(markerIdx + marker.length)
            try {
              settle(resolveReady, JSON.parse(payload))
            } catch (err) {
              settle(rejectReady, err)
            }
            return
          }
          nlIdx = stdoutRemainder.indexOf('\n')
        }
      }

      const onError = (err) => settle(rejectReady, err)
      const onExit = (code) => {
        settle(
          rejectReady,
          new Error(`Live Host exited before ready (code=${code}).\nSTDOUT:\n${stdoutLog}\nSTDERR:\n${stderr}`),
        )
      }

      child.stdout.on('data', onStdout)
      child.stderr.on('data', (chunk) => {
        stderr += chunk
      })
      child.on('error', onError)
      child.on('exit', onExit)
    })
  } catch (err) {
    await cleanupHost()
    throw err
  }

  return { ...readyInfo, stop: cleanupHost }
}

async function dismissBlockingModals(page) {
  const modalSelector = '[role="dialog"][aria-modal="true"]:not([data-shortcut-modal="settings"])'
  const dismissLabel = /^(?:继续|Continue|稍后配置|Configure later|跳过|Skip|关闭|Close|知道了|Got it|稍后|Later|取消|Cancel)$/i
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const modal = page.locator(modalSelector).first()
    const visible = await modal.isVisible().catch(() => false)
    if (!visible) break
    const btn = modal.locator('button:not([disabled])', { hasText: dismissLabel }).first()
    if (await btn.isVisible().catch(() => false)) {
      await btn.click({ timeout: 2500 }).catch(() => {})
    } else {
      await page.keyboard.press('Escape')
    }
    await waitForSettle(page, 300)
  }
}

async function captureLiveHost(browser, stageDir, captured, report) {
  console.log('[capture-batch1] Booting isolated Apsis Host (mode: clean, temporary DSH_HOME)...')
  const tmpRoot = mkdtempSync(join(tmpdir(), 'apsis-batch1-live-'))
  let host = null

  try {
    const sampleWorkspaceDir = createSampleWorkspace(tmpRoot)
    host = await startIsolatedLiveHost(tmpRoot, sampleWorkspaceDir)
    console.log(`[capture-batch1] Live Host ready at ${host.entryUrl}`)
    await sleep(400)

    const context = await browser.newContext({
      viewport: { width: 1360, height: 860 },
      deviceScaleFactor: 1,
      locale: 'zh-CN',
      colorScheme: 'dark',
      permissions: ['clipboard-read', 'clipboard-write'],
    })
    const page = await context.newPage()
    const consoleErrors = []
    const pageErrors = []
    page.on('pageerror', err => pageErrors.push(err instanceof Error ? err.message : String(err)))
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })

    await page.goto(host.entryUrl, { waitUntil: 'networkidle' })
    await page.waitForSelector('[data-composer-card]', { timeout: 25_000 })
    await page.locator('[role="dialog"][aria-modal="true"]').first().waitFor({ state: 'visible', timeout: 2500 }).catch(() => {})
    await dismissBlockingModals(page)

    // Hot-enable apsis-ui-shell via POST /api/apsis/ui-mode
    const enableResp = await page.evaluate(async () => {
      const resp = await fetch('/api/apsis/ui-mode', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'setUiMode', mode: 'apsis' }),
      })
      return { status: resp.status, body: await resp.json() }
    })
    console.log('[capture-batch1] POST /api/apsis/ui-mode -> apsis:', JSON.stringify(enableResp))
    await page.waitForSelector('[data-apsis-root-shell="active"]', { timeout: 25_000 })
    await page.waitForSelector('[data-apsis-slot="sidebar"] button, [data-apsis-slot="sidebar"] a', { timeout: 15_000 })
    await waitForSettle(page, 600)
    await dismissBlockingModals(page)

    const takeLiveShot = async (fileName, expectedW, expectedH, delayMs = 300) => {
      await waitForSettle(page, delayMs)
      const outPath = join(stageDir, fileName)
      const finalPath = join(OUTPUT_DIR, fileName)
      await page.screenshot({ path: outPath, type: 'png' })
      const dims = readPngDimensions(outPath)
      const size = statSync(outPath).size
      captured.push({ file: fileName, path: finalPath, kind: 'png', size, dims, target: 'live-host' })
      console.log(`[capture-batch1]   PNG  ${fileName} (${dims?.width}x${dims?.height}, ${(size / 1024).toFixed(1)} KB)`)
      return { dims, ok: Boolean(dims && dims.width === expectedW && dims.height === expectedH) }
    }

    const sidebarSlot = page.locator('[data-apsis-slot="sidebar"]')
    const ensureSessionVisible = async (titleFragment) => {
      const loc = sidebarSlot.getByText(titleFragment, { exact: false }).first()
      if (!(await loc.isVisible().catch(() => false))) {
        const wsHeader = sidebarSlot.getByText('Apsis · 第1批验收', { exact: false }).first()
        if (await wsHeader.isVisible().catch(() => false)) {
          await wsHeader.click()
          await waitForSettle(page, 350)
        }
      }
      await loc.waitFor({ state: 'visible', timeout: 15_000 })
      return loc
    }

    // 1. Open active seeded conversation -> capture b_1360_live_chat.png
    const activeLoc = await ensureSessionVisible('第 1 批单聊实机验收')
    await activeLoc.click()
    await page.locator('[data-apsis-slot="main"]').getByText('无外框自然排版').waitFor({ state: 'visible', timeout: 15_000 })
    await waitForSettle(page, 450)

    // Verify single-chat slots & layout invariants in Live Host
    const liveSlotCheck = await page.evaluate(() => {
      const headerActions = document.querySelector('[data-slot="conversation.session.header.actions"]')
      const agentPills = document.querySelectorAll('[data-apsis-header-agent="true"]')
      const headerButtons = headerActions
        ? Array.from(headerActions.querySelectorAll('button')).map(b => ({
            text: b.innerText.trim(),
            apsisAgent: b.hasAttribute('data-apsis-header-agent'),
            apsisMemory: b.hasAttribute('data-apsis-memory-control'),
          }))
        : []
      const memoryControls = document.querySelectorAll('[data-apsis-memory-control="true"]')
      const metalSend = document.querySelector('[data-apsis-metal-send="true"]')
      const nativeSendHidden = document.querySelector('[data-apsis-native-send-hidden="true"]')
      const attachMenu = document.querySelector('[data-apsis-attach-menu="true"]')
      const composerCard = document.querySelector('[data-composer-card]')
      const composerOverflow = composerCard ? getComputedStyle(composerCard).overflow : null
      const composerAttachActive = composerCard?.getAttribute('data-apsis-attach-active') ?? null
      const composerRect = composerCard?.getBoundingClientRect()
      const convContent = document.querySelector('[data-slot="main.conversation"] [data-conversation-content]')
      const chatFlow = document.querySelector('[data-chat-flow]')
      const convContentWidthVar = convContent ? getComputedStyle(convContent).getPropertyValue('--dsh-chat-content-width').trim() : null
      const chatFlowRect = chatFlow?.getBoundingClientRect()
      const turnProcessNode = document.querySelector('[data-apsis-turn-process]')
      const sidebarBrandMark = document.querySelector('[data-apsis-sidebar-brand-mark="true"]')
      const sidebarBrandName = document.querySelector('[data-apsis-sidebar-brand-name="true"]')
      const proseP = document.querySelector('[data-chat-flow-kind="assistant-step"] p')
      const proseStrong = document.querySelector('[data-chat-flow-kind="assistant-step"] strong')
      const userBubble = document.querySelector('[data-chat-flow-kind="user"] [data-message-bubble]')
      const loaded700Families = Array.from(
        new Set(
          Array.from(document.fonts)
            .filter(f => f.status === 'loaded' && String(f.weight) === '700')
            .map(f => f.family.replace(/^['"]|['"]$/g, '')),
        ),
      )

      return {
        agentPillCount: agentPills.length,
        headerButtons,
        duplicatePresetButtons: headerButtons.filter(b => !b.apsisAgent && !b.apsisMemory && /preset|预设|模式|agent|助手/i.test(b.text)).length,
        memoryControlCount: memoryControls.length,
        memoryControlVisible: memoryControls[0] ? memoryControls[0].getBoundingClientRect().width > 0 : false,
        memoryControlText: memoryControls[0]?.textContent?.trim() ?? null,
        sidebarBrandMarkMounted: Boolean(sidebarBrandMark),
        sidebarBrandNameMounted: Boolean(sidebarBrandName),
        sidebarBrandNameText: sidebarBrandName?.textContent?.trim() ?? null,
        metalSendMounted: Boolean(metalSend),
        nativeSendHidden: Boolean(nativeSendHidden),
        attachMenuMounted: Boolean(attachMenu),
        composerAttachActive,
        composerOverflow,
        composerWidth: composerRect ? Math.round(composerRect.width) : null,
        chatFlowWidth: chatFlowRect ? Math.round(chatFlowRect.width) : null,
        convContentWidthVar,
        turnProcessMounted: Boolean(turnProcessNode),
        turnProcessState: turnProcessNode?.getAttribute('data-apsis-turn-process') ?? null,
        prosePWeight: proseP ? getComputedStyle(proseP).fontWeight : null,
        proseStrongWeight: proseStrong ? getComputedStyle(proseStrong).fontWeight : null,
        userBubbleTextAlign: userBubble ? getComputedStyle(userBubble).textAlign : null,
        userBubbleWeight: userBubble ? getComputedStyle(userBubble).fontWeight : null,
        loaded700Families,
      }
    })

    const slotsOk =
      liveSlotCheck.agentPillCount === 1 &&
      liveSlotCheck.duplicatePresetButtons === 0 &&
      liveSlotCheck.memoryControlCount === 1 &&
      liveSlotCheck.memoryControlVisible &&
      typeof liveSlotCheck.memoryControlText === 'string' &&
      /记忆 · 开启|Memory · On/.test(liveSlotCheck.memoryControlText) &&
      liveSlotCheck.sidebarBrandMarkMounted &&
      liveSlotCheck.sidebarBrandNameMounted &&
      liveSlotCheck.sidebarBrandNameText === 'apsis.' &&
      liveSlotCheck.metalSendMounted &&
      liveSlotCheck.nativeSendHidden &&
      liveSlotCheck.attachMenuMounted &&
      liveSlotCheck.composerAttachActive === 'true' &&
      liveSlotCheck.composerOverflow === 'visible'
    recordCheck(report, 'liveHost.singleChatSlotsMounted', slotsOk, liveSlotCheck)

    const typographyOk =
      liveSlotCheck.prosePWeight === '400' &&
      liveSlotCheck.proseStrongWeight === '700' &&
      liveSlotCheck.userBubbleTextAlign === 'left' &&
      liveSlotCheck.userBubbleWeight === '400' &&
      liveSlotCheck.loaded700Families.includes('Noto Sans SC')
    recordCheck(report, 'liveHost.typographyAndAlignment', typographyOk, {
      prosePWeight: liveSlotCheck.prosePWeight,
      proseStrongWeight: liveSlotCheck.proseStrongWeight,
      userBubbleTextAlign: liveSlotCheck.userBubbleTextAlign,
      userBubbleWeight: liveSlotCheck.userBubbleWeight,
      loaded700Families: liveSlotCheck.loaded700Families,
    })

    const measuredReadWidth = liveSlotCheck.composerWidth ?? liveSlotCheck.chatFlowWidth
    const readWidthOk = measuredReadWidth !== null && Math.abs(measuredReadWidth - 704) <= 2
    recordCheck(report, 'liveHost.readingColumnWidth704', readWidthOk, {
      composerWidth: liveSlotCheck.composerWidth,
      chatFlowWidth: liveSlotCheck.chatFlowWidth,
      convContentWidthVar: liveSlotCheck.convContentWidthVar,
    })

    const shot1360Chat = await takeLiveShot('b_1360_live_chat.png', 1360, 860, 250)

    // 2. Click header memory ghost control -> capture b_1360_live_memory_popover.png
    const memTrigger = page.locator('[data-apsis-memory-control="true"]').first()
    await memTrigger.click()
    await page.locator('[data-apsis-popover="true"]').first().waitFor({ state: 'visible', timeout: 5_000 })
    await waitForSettle(page, 250)
    const popoverCheck = await page.evaluate(() => {
      const pop = document.querySelector('[data-apsis-popover="true"]')
      const header = document.querySelector('header[data-window-drag]')
      const popRect = pop?.getBoundingClientRect()
      const headRect = header?.getBoundingClientRect()
      return {
        exists: Boolean(pop),
        directBodyChild: pop?.parentElement === document.body,
        popRect: popRect
          ? { top: Math.round(popRect.top), left: Math.round(popRect.left), width: Math.round(popRect.width), height: Math.round(popRect.height), bottom: Math.round(popRect.bottom) }
          : null,
        headerBottom: headRect ? Math.round(headRect.bottom) : null,
        notClippedBelowHeader: Boolean(popRect && headRect && popRect.height >= 40 && popRect.bottom > headRect.bottom),
      }
    })
    recordCheck(
      report,
      'liveHost.memoryPopoverBodyPortaledUnclipped',
      popoverCheck.exists && popoverCheck.directBodyChild && popoverCheck.notClippedBelowHeader,
      popoverCheck,
    )
    const shotMemPop = await takeLiveShot('b_1360_live_memory_popover.png', 1360, 860, 150)
    await page.keyboard.press('Escape')
    await waitForSettle(page, 200)

    // 3. 2560x1440 active conversation -> capture b_2560_live_chat.png
    await page.setViewportSize({ width: 2560, height: 1440 })
    await waitForSettle(page, 450)
    const shot2560Chat = await takeLiveShot('b_2560_live_chat.png', 2560, 1440, 250)

    // 4. Switch to blank Hero session at 1360x860 via sidebar "新会话" / "New" button -> capture b_1360_live_empty.png
    await page.setViewportSize({ width: 1360, height: 860 })
    await waitForSettle(page, 300)
    const newChatBtn = sidebarSlot.locator('button', { hasText: /新会话|新对话|New/i }).first()
    await newChatBtn.waitFor({ state: 'visible', timeout: 10_000 })
    await newChatBtn.click()
    // Explicitly assert blank Hero phase + exact Apsis hero brand & memory quick row (never accept DSH fallback SVG)
    await page.waitForFunction(
      () =>
        Boolean(document.querySelector('[data-content-phase="hero"]')) &&
        Boolean(document.querySelector('[data-apsis-hero-brand="true"]')) &&
        Boolean(document.querySelector('[data-apsis-hero-memory="true"]')),
      undefined,
      { timeout: 15_000 },
    )
    await page.locator('[data-apsis-hero-brand="true"]').first().waitFor({ state: 'visible', timeout: 10_000 })
    await page.locator('[data-apsis-hero-memory="true"]').first().waitFor({ state: 'visible', timeout: 10_000 })
    await waitForSettle(page, 450)
    const heroCheck = await page.evaluate(() => ({
      contentPhaseHero: Boolean(document.querySelector('[data-content-phase="hero"]')),
      hasHeroBrand: Boolean(document.querySelector('[data-apsis-hero-brand="true"]')),
      hasHeroMemRow: Boolean(document.querySelector('[data-apsis-hero-memory="true"]')),
      hasComposer: Boolean(document.querySelector('[data-composer-card]')),
      hasStaleSeededMsg: Boolean(document.querySelector('[data-chat-flow]')),
    }))
    recordCheck(
      report,
      'liveHost.emptyHeroReady',
      heroCheck.contentPhaseHero &&
        heroCheck.hasHeroBrand &&
        heroCheck.hasHeroMemRow &&
        heroCheck.hasComposer &&
        !heroCheck.hasStaleSeededMsg,
      heroCheck,
    )
    const shotEmpty = await takeLiveShot('b_1360_live_empty.png', 1360, 860, 250)
    recordCheck(
      report,
      'liveHost.pngDimensions',
      shot1360Chat.ok && shotMemPop.ok && shot2560Chat.ok && shotEmpty.ok,
      {
        b_1360_live_chat: shot1360Chat.dims,
        b_1360_live_memory_popover: shotMemPop.dims,
        b_2560_live_chat: shot2560Chat.dims,
        b_1360_live_empty: shotEmpty.dims,
        heroCheck,
      },
    )

    // 5. Native-mode zero-residue teardown test via POST /api/apsis/ui-mode
    const disableResp = await page.evaluate(async () => {
      const resp = await fetch('/api/apsis/ui-mode', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'setUiMode', mode: 'native' }),
      })
      return { status: resp.status, body: await resp.json() }
    })
    console.log('[capture-batch1] POST /api/apsis/ui-mode -> native:', JSON.stringify(disableResp))
    await page.waitForFunction(
      () =>
        document.querySelector('[data-apsis-root-shell]') === null &&
        document.querySelector('[data-composer-card]') !== null,
      undefined,
      { timeout: 25_000 },
    )
    await waitForSettle(page, 500)

    const teardownCheck = await page.evaluate(() => ({
      apsisStylesCount: document.querySelectorAll('[data-apsis-style]').length,
      metalFxStylesEl: document.getElementById('metal-fx-styles') !== null,
      stampedAttrsCount: document.querySelectorAll(
        '[data-apsis-native-send-hidden], [data-apsis-attach-active], [data-apsis-beam-host], [data-apsis-metal-keeper], [data-apsis-sidebar-brand-mark], [data-apsis-sidebar-brand-name]',
      ).length,
      apsisRootCount: document.querySelectorAll('[data-apsis-root-shell]').length,
      nativeComposerPresent: Boolean(document.querySelector('[data-composer-card]')),
    }))
    const teardownOk =
      disableResp.status === 200 &&
      disableResp.body?.ok === true &&
      teardownCheck.apsisStylesCount === 0 &&
      !teardownCheck.metalFxStylesEl &&
      teardownCheck.stampedAttrsCount === 0 &&
      teardownCheck.apsisRootCount === 0 &&
      teardownCheck.nativeComposerPresent
    recordCheck(report, 'liveHost.nativeZeroResidueTeardown', teardownOk, {
      disableResp,
      teardownCheck,
    })

    const hasSlotOwnershipError = [...consoleErrors, ...pageErrors].some(e => /SlotOwnershipError/i.test(e))
    recordCheck(
      report,
      'liveHost.zeroErrorsAndNoSlotOwnershipError',
      !hasSlotOwnershipError && consoleErrors.length === 0 && pageErrors.length === 0,
      { hasSlotOwnershipError, consoleErrors, pageErrors },
    )

    await context.close()
  } finally {
    if (host) {
      await host.stop()
    }
    await removeDirWithRetry(tmpRoot)
  }
}

const ALLOWED_ONLY_VALUES = new Set(['all', 'showcase', 'live'])

function parseCliArgs(argv) {
  let only = 'all'
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '--only') {
      const next = argv[i + 1]
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --only. Allowed values: showcase, live (or omit for all).')
      }
      only = next
      i += 1
    } else if (arg.startsWith('--only=')) {
      only = arg.slice('--only='.length)
    } else {
      throw new Error(`Unknown CLI argument: ${arg}. Usage: capture-batch1.mjs [--only=showcase|live]`)
    }
  }
  if (!ALLOWED_ONLY_VALUES.has(only)) {
    throw new Error(`Invalid --only value "${only}". Allowed values: showcase, live.`)
  }
  return { only }
}

function buildBrowserLaunchArgs() {
  const launchArgs = [
    '--enable-features=BackdropFilter',
    '--font-render-hinting=none',
    '--enable-gpu',
    '--ignore-gpu-blocklist',
  ]
  if (process.platform === 'win32') {
    launchArgs.push('--use-angle=d3d11')
  }
  return launchArgs
}

async function publishStagedArtifacts(stageDir, only, report) {
  const outputParent = dirname(OUTPUT_DIR)
  mkdirSync(outputParent, { recursive: true })

  if (only === 'all') {
    // Write report.json inside staging FIRST so publication is a single atomic swap with backup/rollback.
    writeFileSync(join(stageDir, 'report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')

    const hadExisting = existsSync(OUTPUT_DIR)
    const backupDir = join(outputParent, `.batch-1-backup-${process.pid}-${Date.now()}`)
    let movedToBackup = false

    try {
      if (hadExisting) {
        renameSync(OUTPUT_DIR, backupDir)
        movedToBackup = true
      }
      renameSync(stageDir, OUTPUT_DIR)
    } catch (err) {
      // Roll back previous OUTPUT_DIR if the atomic swap failed at any step.
      if (movedToBackup && !existsSync(OUTPUT_DIR) && existsSync(backupDir)) {
        try {
          renameSync(backupDir, OUTPUT_DIR)
        } catch {
          // ignore secondary rollback failure
        }
      }
      throw err
    }

    if (movedToBackup && existsSync(backupDir)) {
      await removeDirWithRetry(backupDir)
    }
    return join(OUTPUT_DIR, 'report.json')
  }

  // Partial run (--only=showcase | --only=live): preserve existing artifacts from the other target.
  // Build merged report.json inside staging first, then copy staged files into OUTPUT_DIR.
  const prevReportPath = join(OUTPUT_DIR, 'report.json')
  let mergedReport = report
  if (existsSync(prevReportPath)) {
    try {
      const prev = JSON.parse(readFileSync(prevReportPath, 'utf8'))
      const targetName = only === 'showcase' ? 'showcase' : 'live-host'
      const preservedArtifacts = Array.isArray(prev.artifacts)
        ? prev.artifacts.filter(a => a?.target !== targetName && existsSync(join(OUTPUT_DIR, a.file)))
        : []
      const checkPrefix = only === 'showcase' ? 'showcase.' : 'liveHost.'
      const preservedChecks = {}
      if (prev.checks && typeof prev.checks === 'object') {
        for (const [k, v] of Object.entries(prev.checks)) {
          if (!k.startsWith(checkPrefix)) preservedChecks[k] = v
        }
      }
      const mergedChecks = { ...preservedChecks, ...report.checks }
      mergedReport = {
        ...report,
        checks: mergedChecks,
        failures: Object.entries(mergedChecks)
          .filter(([, v]) => !v?.pass)
          .map(([k]) => k),
        artifacts: [...preservedArtifacts, ...report.artifacts],
      }
    } catch {
      // Fall back to writing the current run's report if prior report.json was unreadable
    }
  }
  writeFileSync(join(stageDir, 'report.json'), JSON.stringify(mergedReport, null, 2) + '\n', 'utf8')

  mkdirSync(OUTPUT_DIR, { recursive: true })
  for (const entry of readdirSync(stageDir)) {
    copyFileSync(join(stageDir, entry), join(OUTPUT_DIR, entry))
  }
  await removeDirWithRetry(stageDir)
  return join(OUTPUT_DIR, 'report.json')
}

async function main() {
  const { only } = parseCliArgs(process.argv.slice(2))

  ensureFontsPrepared()

  const executablePath = resolveChromiumExecutable()
  console.log(`[capture-batch1] Using Chromium: ${executablePath}`)
  console.log(`[capture-batch1] Output dir: ${OUTPUT_DIR}`)

  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: buildBrowserLaunchArgs(),
  })

  const outputParent = dirname(OUTPUT_DIR)
  mkdirSync(outputParent, { recursive: true })
  const stageDir = join(outputParent, `.batch-1-staging-${process.pid}-${Date.now()}`)
  mkdirSync(stageDir, { recursive: true })

  const captured = []
  const report = {
    timestamp: new Date().toISOString(),
    outputDir: OUTPUT_DIR,
    only,
    checks: {},
    failures: [],
    artifacts: captured,
  }

  let published = false
  try {
    try {
      if (only === 'all' || only === 'showcase') {
        await captureShowcase(browser, stageDir, captured, report)
      }
      if (only === 'all' || only === 'live') {
        await captureLiveHost(browser, stageDir, captured, report)
      }
    } finally {
      await browser.close()
    }

    const totalChecks = Object.keys(report.checks).length
    if (totalChecks === 0) {
      throw new Error(`No verification checks executed (only=${only}).`)
    }

    const allPassed = report.failures.length === 0
    if (!allPassed) {
      // Write report inside staging for diagnostics only if needed, then clean staging without touching OUTPUT_DIR.
      writeFileSync(join(stageDir, 'report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
      console.error(`\n[capture-batch1] ${report.failures.length} ASSERTION FAILURE(S) — OUTPUT_DIR preserved untouched:`)
      for (const f of report.failures) {
        console.error(`  FAIL: ${f}`)
      }
      process.exitCode = 1
      return
    }

    const reportPath = await publishStagedArtifacts(stageDir, only, report)
    published = true

    console.log(`\n[capture-batch1] Completed ${captured.length} artifact(s) in ${OUTPUT_DIR}:`)
    for (const item of captured) {
      const dimLabel = item.dims ? `${item.dims.width}x${item.dims.height}` : 'n/a'
      console.log(`  - ${item.file} (${item.kind}, ${dimLabel}, ${(item.size / 1024).toFixed(1)} KB)`)
    }
    console.log(`[capture-batch1] Report saved to ${reportPath}`)
    console.log(`\n[capture-batch1] ALL ${totalChecks} PROGRAMMATIC CHECKS PASSED.`)
  } finally {
    if (!published && existsSync(stageDir)) {
      await removeDirWithRetry(stageDir)
    }
  }
}

main().catch((error) => {
  console.error('[capture-batch1] Fatal error:', error)
  process.exitCode = 1
})
