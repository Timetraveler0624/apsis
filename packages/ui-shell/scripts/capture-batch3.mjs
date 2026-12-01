#!/usr/bin/env node
/**
 * Phase 4 Batch 3 ("Rain Window Home Complete") dual-viewport visual capture,
 * motion recording, automated DOM/geometry verification, and isolated live-host regression harness.
 *
 * Output directory: `D:\workspace\agy_workspace\Apsis\collab\design\snaps\batch-3\`
 *
 * Target A (Dev-only Vite Showcase, zero backend):
 *   - Full-window dpr-1 PNGs across BOTH 2560x1440 and 1360x860 covering all key states:
 *     Night/Day Rain City, Night Rain Harbor, Night Clear, Rain OFF (City & Procedural),
 *     Empty Away hidden, Custom Mode popover, Who's Home multi-session popover,
 *     Away detail popover, Environment & Quality popover + §0.4 disabled Real Weather hint,
 *     Warm Charcoal & Misty Rain alternate themes, Airy density, and Reduced-Motion static frame.
 *   - 2 smooth .webm motion captures (`rain-window-live-night.webm`, `rain-window-env-switch.webm`).
 *   - Hard automated assertions: 0 console/page/network errors, <=0.5px zero-shift Mode & Memory row,
 *     empty Away hidden (`count === 0`), §5 posture unmount (`home -> focus` removes rain canvas),
 *     `LXGW WenKai Screen` loaded in `document.fonts`, `/apsis-backdrops/*.webp` `naturalWidth > 0`,
 *     and 0 token-lint violations.
 *
 * Target B (Isolated temporary DSH_HOME Live Apsis Host — NEVER touches ~/.dsh):
 *   - Captures `live-host-home-1360x860.png` and `live-host-home-2560x1440.png`.
 *   - Verifies HTTP 200 `/apsis-backdrops/city-night.webp`, `LXGW WenKai Screen` loaded via `document.fonts`,
 *     rain canvas + env popover mounted, 0 console/page errors, and zero-residue hot-disable back to native.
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
const OUTPUT_DIR = resolve(APSIS_ROOT, 'collab', 'design', 'snaps', 'batch-3')
const SHOWCASE_CONFIG = resolve(PACKAGE_ROOT, 'showcase', 'vite.config.ts')
const PREPARE_FONTS_SCRIPT = resolve(PACKAGE_ROOT, 'scripts', 'prepare-fonts.mjs')
const PREPARE_BACKDROPS_SCRIPT = resolve(PACKAGE_ROOT, 'scripts', 'prepare-backdrops.mjs')
const CHECK_TOKENS_SCRIPT = resolve(PACKAGE_ROOT, 'scripts', 'check-tokens.mjs')
const HOST_APP_DIR = resolve(REPO_ROOT, 'apps', 'host')

function buildChromiumArgs(platform = process.platform) {
  const args = [
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    '--disable-gpu-sandbox',
    '--no-sandbox',
  ]
  if (platform === 'win32') {
    args.unshift('--use-gl=angle', '--use-angle=d3d11')
  } else if (platform === 'darwin') {
    args.unshift('--use-gl=angle', '--use-angle=metal')
  }
  return args
}

const CHROMIUM_ARGS = buildChromiumArgs()

function resolveChromiumExecutable() {
  const envPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  if (envPath && existsSync(envPath)) return envPath

  try {
    const defaultPath = chromium.executablePath()
    if (defaultPath && existsSync(defaultPath)) return defaultPath
  } catch {
    // Fallback to cache scanning below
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

async function waitStable(page, ms = 550) {
  await page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) {
      await document.fonts.ready
    }
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))
  })
  await page.waitForTimeout(ms)
}

async function inspectRainCanvas(page) {
  return page.evaluate(() => {
    const host = document.querySelector('[data-apsis-rain-canvas="true"]')
    const canvas = host?.querySelector('canvas') ?? null
    return {
      hasHost: Boolean(host),
      webglAvailable: host?.getAttribute('data-webgl-available') === 'true',
      hasCanvasElement: Boolean(canvas),
      canvasWidth: canvas?.width ?? 0,
      canvasHeight: canvas?.height ?? 0,
      backdropSource: host?.getAttribute('data-backdrop-source') ?? null,
      qualityTier: host?.getAttribute('data-quality-tier') ?? null,
    }
  })
}

async function waitForRainBackdropSettled(page, options = {}) {
  const {
    expectedBackdrop = 'image',
    expectedQuality = null,
    label = 'page',
    settleMs = 1100,
    timeoutMs = 10_000,
  } = typeof options === 'boolean' ? { expectedBackdrop: options ? 'image' : 'procedural' } : options

  try {
    await page.waitForFunction(
      ({ targetBackdrop, targetQuality }) => {
        const host = document.querySelector('[data-apsis-rain-canvas="true"]')
        if (!host) return false
        if (host.getAttribute('data-webgl-available') !== 'true') return false
        const canvas = host.querySelector('canvas')
        if (!canvas || canvas.width <= 0 || canvas.height <= 0) return false
        if (host.getAttribute('data-backdrop-source') !== targetBackdrop) return false
        const tier = host.getAttribute('data-quality-tier')
        if (targetQuality) {
          return tier === targetQuality
        }
        return tier === 'high' || tier === 'low' || tier === 'static'
      },
      { targetBackdrop: expectedBackdrop, targetQuality: expectedQuality },
      { timeout: timeoutMs },
    )
  } catch (err) {
    const actual = await inspectRainCanvas(page).catch(() => null)
    throw new Error(
      `Rain WebGL canvas failed readiness check for ${label} (expected backdrop=${expectedBackdrop}, quality=${expectedQuality ?? 'high|low|static'}): actual=${JSON.stringify(actual)} (${err instanceof Error ? err.message : String(err)})`,
    )
  }
  await waitStable(page, settleMs)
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
    consoleErrors,
    pageErrors,
    failedRequests,
  }
}

async function measureZeroShiftControlRow(page) {
  const readRects = async () =>
    page.evaluate(() => {
      const modeEl = document.querySelector('[data-apsis-home-mode-picker="true"]')
      const memEl = document.querySelector('[data-apsis-hero-memory="true"]')
      const modeRect = modeEl?.getBoundingClientRect()
      const memRect = memEl?.getBoundingClientRect()
      return {
        mode: modeRect ? { x: modeRect.x, y: modeRect.y, w: modeRect.width, h: modeRect.height } : null,
        memory: memRect ? { x: memRect.x, y: memRect.y, w: memRect.width, h: memRect.height } : null,
      }
    })

  // Ensure starting from chat
  await page.locator('[data-apsis-home-mode-picker="true"] [data-mode="chat"]').click()
  await waitStable(page, 180)
  const base = await readRects()
  if (!base.mode || !base.memory) {
    return { ok: false, reason: 'missing mode or memory control', maxDeltaX: 999, maxDeltaY: 999, steps: [] }
  }

  const steps = [{ mode: 'chat', ...base, dxMode: 0, dyMode: 0, dxMem: 0, dyMem: 0 }]
  let maxDeltaX = 0
  let maxDeltaY = 0

  const recordStep = async label => {
    await waitStable(page, 180)
    const cur = await readRects()
    const dxMode = Math.abs((cur.mode?.x ?? 999) - base.mode.x)
    const dyMode = Math.abs((cur.mode?.y ?? 999) - base.mode.y)
    const dxMem = Math.abs((cur.memory?.x ?? 999) - base.memory.x)
    const dyMem = Math.abs((cur.memory?.y ?? 999) - base.memory.y)
    maxDeltaX = Math.max(maxDeltaX, dxMode, dxMem)
    maxDeltaY = Math.max(maxDeltaY, dyMode, dyMem)
    steps.push({
      mode: label,
      ...cur,
      dxMode: Number(dxMode.toFixed(3)),
      dyMode: Number(dyMode.toFixed(3)),
      dxMem: Number(dxMem.toFixed(3)),
      dyMem: Number(dyMem.toFixed(3)),
    })
  }

  await page.locator('[data-apsis-home-mode-picker="true"] [data-mode="task"]').click()
  await recordStep('task')

  await page.locator('[data-apsis-home-mode-picker="true"] [data-mode="creator"]').click()
  await recordStep('creator')

  await page.locator('[data-apsis-custom-mode-trigger="true"]').click()
  await waitStable(page, 180)
  await page.locator('[data-apsis-custom-preset="preset-deep-reading"]').click()
  await recordStep('custom')

  await page.locator('[data-apsis-home-mode-picker="true"] [data-mode="chat"]').click()
  await recordStep('chat-return')

  return {
    ok: maxDeltaX <= 0.5 && maxDeltaY <= 0.5,
    maxDeltaX: Number(maxDeltaX.toFixed(3)),
    maxDeltaY: Number(maxDeltaY.toFixed(3)),
    steps,
  }
}

async function verifyFontAndBackdrops(page) {
  return page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) {
      await document.fonts.ready
    }
    const greetingEl = document.querySelector('[data-apsis-home-greeting="true"]')
    const greetingFontFamily = greetingEl ? getComputedStyle(greetingEl).fontFamily : ''
    const lxgwFaces = []
    if (document.fonts) {
      for (const face of document.fonts) {
        if (/LXGW WenKai Screen/i.test(face.family)) {
          lxgwFaces.push({ family: face.family, status: face.status, weight: face.weight })
        }
      }
    }
    const lxgwLoadedCount = lxgwFaces.filter(f => f.status === 'loaded').length

    const loadImg = url =>
      new Promise(resolveImg => {
        const img = new Image()
        img.onload = () => resolveImg({ url, ok: true, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight })
        img.onerror = () => resolveImg({ url, ok: false, naturalWidth: 0, naturalHeight: 0 })
        img.src = url
      })

    const cityNight = await loadImg('/apsis-backdrops/city-night.webp')
    const harborNight = await loadImg('/apsis-backdrops/harbor-night.webp')

    return {
      greetingFontFamily,
      lxgwTotalFaces: lxgwFaces.length,
      lxgwLoadedCount,
      cityNight,
      harborNight,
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
  const baseUrl = `http://127.0.0.1:${addr.port}/`

  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: CHROMIUM_ARGS,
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
      { file: '01_night_rain_city_2560x1440.png', state: 'b3-night-rain-city', w: 2560, h: 1440, expectImage: true },
      { file: '02_night_rain_city_1360x860.png', state: 'b3-night-rain-city', w: 1360, h: 860, expectImage: true },
      { file: '03_day_rain_city_2560x1440.png', state: 'b3-day-rain-city', w: 2560, h: 1440, expectImage: true },
      { file: '04_day_rain_city_1360x860.png', state: 'b3-day-rain-city', w: 1360, h: 860, expectImage: true },
      { file: '05_night_rain_harbor_2560x1440.png', state: 'b3-night-rain-harbor', w: 2560, h: 1440, expectImage: true },
      { file: '06_night_rain_harbor_1360x860.png', state: 'b3-night-rain-harbor', w: 1360, h: 860, expectImage: true },
      { file: '07_night_clear_city_1360x860.png', state: 'b3-night-clear-city', w: 1360, h: 860, expectImage: true },
      { file: '08_rain_off_city_1360x860.png', state: 'b3-rain-off-city', w: 1360, h: 860, expectImage: true },
      { file: '09_rain_off_procedural_1360x860.png', state: 'b3-rain-off-procedural', w: 1360, h: 860, expectImage: false },
      { file: '10_empty_away_hidden_1360x860.png', state: 'b3-empty-away', w: 1360, h: 860, expectImage: true },
      {
        file: '11_custom_mode_popover_1360x860.png',
        state: 'b3-custom-mode',
        w: 1360,
        h: 860,
        expectImage: true,
        afterLoad: async page => {
          await page.locator('[data-apsis-custom-mode-trigger="true"]').click()
          await waitStable(page, 260)
        },
      },
      {
        file: '12_presence_popover_1360x860.png',
        state: 'b3-presence-popover',
        w: 1360,
        h: 860,
        expectImage: true,
        afterLoad: async page => {
          await page.locator('[data-apsis-home-char-sessions="assistant-a"]').click()
          await waitStable(page, 260)
        },
      },
      {
        file: '13_away_detail_popover_1360x860.png',
        state: 'b3-away-detail',
        w: 1360,
        h: 860,
        expectImage: true,
        afterLoad: async page => {
          await page.locator('[data-apsis-away-item]').first().click()
          await waitStable(page, 260)
        },
      },
      {
        file: '14_env_popover_2560x1440.png',
        state: 'b3-env-popover',
        w: 2560,
        h: 1440,
        expectImage: true,
        afterLoad: async page => {
          await page.locator('[data-apsis-env-trigger="true"]').click()
          await waitStable(page, 260)
        },
      },
      {
        file: '15_env_popover_1360x860.png',
        state: 'b3-env-popover',
        w: 1360,
        h: 860,
        expectImage: true,
        afterLoad: async page => {
          await page.locator('[data-apsis-env-trigger="true"]').click()
          await waitStable(page, 260)
        },
      },
      { file: '16_theme_warm_charcoal_1360x860.png', state: 'b3-theme-warm-charcoal', w: 1360, h: 860, expectImage: true },
      { file: '17_theme_misty_rain_2560x1440.png', state: 'b3-theme-misty-rain', w: 2560, h: 1440, expectImage: true },
      { file: '18_airy_density_1360x860.png', state: 'b3-airy-density', w: 1360, h: 860, expectImage: true },
      {
        file: '19_reduced_motion_static_1360x860.png',
        state: 'b3-reduced-motion',
        w: 1360,
        h: 860,
        expectImage: true,
        reducedMotion: 'reduce',
      },
    ]

    for (const shot of shots) {
      const ctx = await browser.newContext({
        viewport: { width: shot.w, height: shot.h },
        deviceScaleFactor: 1,
        reducedMotion: shot.reducedMotion ?? 'no-preference',
      })
      const page = await ctx.newPage()
      const errs = attachErrorCollectors(page)

      await page.goto(`${baseUrl}?view=batch3&state=${shot.state}&hud=0`, {
        waitUntil: 'networkidle',
      })
      const expectedBackdrop = shot.expectImage ? 'image' : 'procedural'
      const expectedQuality = shot.reducedMotion === 'reduce' ? 'static' : null
      await waitForRainBackdropSettled(page, {
        expectedBackdrop,
        expectedQuality,
        label: shot.file,
      })
      if (shot.afterLoad) {
        await shot.afterLoad(page)
      }

      const outPath = join(OUTPUT_DIR, shot.file)
      await page.screenshot({ path: outPath })
      const dims = readPngDimensions(outPath)
      const canvasInfo = await inspectRainCanvas(page)
      const snap = await page.evaluate(() => window.__batch3Controls?.getSnapshot?.() ?? null)
      const allErrs = errs.allErrors()
      report.screenshots.push({
        file: shot.file,
        width: dims?.width,
        height: dims?.height,
        quality: snap?.rainStatus?.quality ?? canvasInfo.qualityTier,
        resolvedBackdrop: snap?.rainStatus?.resolvedBackdrop ?? canvasInfo.backdropSource,
        expectedBackdrop,
        expectedQuality,
        webglAvailable: canvasInfo.webglAvailable,
        hasCanvasElement: canvasInfo.hasCanvasElement,
        canvasWidth: canvasInfo.canvasWidth,
        canvasHeight: canvasInfo.canvasHeight,
        errors: allErrs.length,
      })
      if (allErrs.length > 0) {
        report.errors.push({ file: shot.file, errors: allErrs })
      }
      await ctx.close()
    }

    // Hard automated DOM & geometry assertions (both 1360x860 and 2560x1440)
    for (const vp of [
      { label: '1360x860', w: 1360, h: 860 },
      { label: '2560x1440', w: 2560, h: 1440 },
    ]) {
      const ctx = await browser.newContext({
        viewport: { width: vp.w, height: vp.h },
        deviceScaleFactor: 1,
      })
      const page = await ctx.newPage()
      const errs = attachErrorCollectors(page)

      await page.goto(`${baseUrl}?view=batch3&state=b3-night-rain-city&hud=0`, {
        waitUntil: 'networkidle',
      })
      await waitForRainBackdropSettled(page, {
        expectedBackdrop: 'image',
        label: `assertions_${vp.label}`,
      })

      const zeroShift = await measureZeroShiftControlRow(page)
      report.assertions[`zeroShift_${vp.label}`] = zeroShift

      if (vp.w === 1360) {
        // Font & WebP loading check
        report.assertions.fontsAndBackdrops = await verifyFontAndBackdrops(page)

        // Empty Away hide assertion
        await page.evaluate(() => {
          window.__batch3Controls?.setEmptyAway?.(true)
          window.__batch3Controls?.setHideAwayWhenEmpty?.(true)
        })
        await waitStable(page, 220)
        const emptyAwayCount = await page.locator('[data-apsis-away-strip="true"]').count()
        report.assertions.emptyAwayStripCount = emptyAwayCount

        // §5 Single-protagonist posture unmount assertion (home -> focus)
        const rainCanvasCountHome = await page.locator('[data-apsis-rain-canvas="true"]').count()
        await page.evaluate(() => window.__batch3Controls?.setPosture?.('focus'))
        await waitStable(page, 260)
        const rainCanvasCountFocus = await page.locator('[data-apsis-rain-canvas="true"]').count()
        const envTriggerCountFocus = await page.locator('[data-apsis-env-trigger="true"]').count()
        report.assertions.postureUnmount = {
          rainCanvasCountHome,
          rainCanvasCountFocus,
          envTriggerCountFocus,
        }

        // Capture runtime GPU / renderer info for telemetry
        await page.evaluate(() => window.__batch3Controls?.setPosture?.('home'))
        await waitForRainBackdropSettled(page, {
          expectedBackdrop: 'image',
          label: 'posture_return_home',
        })
        const snap = await page.evaluate(() => window.__batch3Controls?.getSnapshot?.() ?? null)
        report.assertions.rainRuntime = {
          quality: snap?.rainStatus?.quality ?? null,
          qualityReason: snap?.rainStatus?.qualityReason ?? null,
          resolvedBackdrop: snap?.rainStatus?.resolvedBackdrop ?? null,
          rendererName: snap?.rainPerf?.rendererName ?? null,
          fps: snap?.rainPerf?.fps ? Number(snap.rainPerf.fps.toFixed(1)) : null,
        }
      }

      const allErrs = errs.allErrors()
      if (allErrs.length > 0) {
        report.errors.push({ file: `assertions_${vp.label}`, errors: allErrs })
      }
      await ctx.close()
    }

    // 2 smooth .webm motion captures at 1360x860
    const tmpVidDir = mkdtempSync(join(tmpdir(), 'apsis-b3-vid-'))
    try {
      // Motion 1: Live Night Rain over Curated City + subtle parallax + presence popover preview
      const ctx1 = await browser.newContext({
        viewport: { width: 1360, height: 860 },
        deviceScaleFactor: 1,
        recordVideo: { dir: tmpVidDir, size: { width: 1360, height: 860 } },
      })
      const p1 = await ctx1.newPage()
      await p1.goto(`${baseUrl}?view=batch3&state=b3-night-rain-city&hud=0`, { waitUntil: 'networkidle' })
      await waitForRainBackdropSettled(p1, true)
      await p1.mouse.move(420, 320, { steps: 14 })
      await p1.waitForTimeout(1100)
      await p1.mouse.move(940, 480, { steps: 18 })
      await p1.waitForTimeout(1100)
      await p1.locator('[data-apsis-home-char-sessions="assistant-a"]').click()
      await p1.waitForTimeout(1000)
      await p1.keyboard.press('Escape')
      await p1.waitForTimeout(900)
      const vid1 = p1.video()
      await ctx1.close()
      if (vid1) {
        const src1 = await vid1.path()
        const dst1 = join(OUTPUT_DIR, 'rain-window-live-night.webm')
        if (existsSync(dst1)) rmSync(dst1)
        copyFileSync(src1, dst1)
        report.videos.push('rain-window-live-night.webm')
      }

      // Motion 2: Smooth Night -> Day -> Clear -> Rain OFF -> Harbor transitions
      const ctx2 = await browser.newContext({
        viewport: { width: 1360, height: 860 },
        deviceScaleFactor: 1,
        recordVideo: { dir: tmpVidDir, size: { width: 1360, height: 860 } },
      })
      const p2 = await ctx2.newPage()
      await p2.goto(`${baseUrl}?view=batch3&state=b3-night-rain-city&hud=0`, { waitUntil: 'networkidle' })
      await waitForRainBackdropSettled(p2, true)
      await p2.waitForTimeout(900)
      await p2.evaluate(() => window.__batch3Controls?.setTimeMode?.('day'))
      await p2.waitForTimeout(1500)
      await p2.evaluate(() => {
        window.__batch3Controls?.setTimeMode?.('night')
        window.__batch3Controls?.setWeatherMode?.('clear')
      })
      await p2.waitForTimeout(1500)
      await p2.evaluate(() => window.__batch3Controls?.setRainEnabled?.(false))
      await p2.waitForTimeout(1100)
      await p2.evaluate(() => {
        window.__batch3Controls?.setBackdropPresetId?.('harbor')
        window.__batch3Controls?.setWeatherMode?.('rain')
        window.__batch3Controls?.setRainEnabled?.(true)
      })
      await p2.waitForTimeout(1400)
      const vid2 = p2.video()
      await ctx2.close()
      if (vid2) {
        const src2 = await vid2.path()
        const dst2 = join(OUTPUT_DIR, 'rain-window-env-switch.webm')
        if (existsSync(dst2)) rmSync(dst2)
        copyFileSync(src2, dst2)
        report.videos.push('rain-window-env-switch.webm')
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
  const runnerDir = mkdtempSync(join(tmpdir(), 'apsis-b3-host-'))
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
      env: { ...process.env, DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY || 'sk-apsis-b3-offline' },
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
      { file: 'live-host-home-1360x860.png', w: 1360, h: 860 },
      { file: 'live-host-home-2560x1440.png', w: 2560, h: 1440 },
    ]) {
      const ctx = await browser.newContext({ viewport: { width: vp.w, height: vp.h }, deviceScaleFactor: 1 })
      const page = await ctx.newPage()
      const errs = []
      page.on('console', m => {
        if (m.type() === 'error') errs.push(`console.error: ${m.text()}`)
      })
      page.on('pageerror', e => errs.push(`pageerror: ${e.message}`))

      await page.goto(hostInfo.entryUrl, { waitUntil: 'domcontentloaded' })
      await page.waitForSelector('textarea, [contenteditable="true"]', { timeout: 25_000 })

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

      await page.waitForSelector('[data-apsis-root-shell="active"]', { timeout: 25_000 })
      await page.waitForSelector('[data-composer-card]', { timeout: 25_000 })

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
        await page.waitForTimeout(220)
      }

      await waitForRainBackdropSettled(page, {
        expectedBackdrop: 'image',
        label: vp.file,
      })

      // Verify /apsis-backdrops/city-night.webp HTTP 200 + ETag/must-revalidate + 304 on live host
      const backdropHttp = await fetch(new URL('/apsis-backdrops/city-night.webp', hostInfo.url))
      const backdropEtag = backdropHttp.headers.get('etag')
      const backdropCacheControl = backdropHttp.headers.get('cache-control')
      const backdropBuf = Buffer.from(await backdropHttp.arrayBuffer())
      const backdropValidWebp =
        backdropHttp.status === 200 &&
        backdropHttp.headers.get('content-type') === 'image/webp' &&
        backdropCacheControl === 'public, max-age=0, must-revalidate' &&
        Boolean(backdropEtag && /^"[0-9a-f]{32}"$/.test(backdropEtag)) &&
        backdropBuf.subarray(0, 4).toString('ascii') === 'RIFF' &&
        backdropBuf.subarray(8, 12).toString('ascii') === 'WEBP'
      const backdrop304Http = backdropEtag
        ? await fetch(new URL('/apsis-backdrops/city-night.webp', hostInfo.url), {
            headers: { 'if-none-match': backdropEtag },
          })
        : null

      const canvasInfo = await inspectRainCanvas(page)
      const audit = await page.evaluate(async () => {
        if (document.fonts && document.fonts.ready) {
          await document.fonts.ready
        }
        const rainCanvas = document.querySelector('[data-apsis-rain-canvas="true"]')
        const envTrigger = document.querySelector('[data-apsis-env-trigger="true"]')
        const greeting = document.querySelector('[data-apsis-home-greeting="true"]')
        let lxgwLoadedCount = 0
        if (document.fonts) {
          for (const face of document.fonts) {
            if (/LXGW WenKai Screen/i.test(face.family) && face.status === 'loaded') {
              lxgwLoadedCount++
            }
          }
        }
        return {
          hasRootShell: Boolean(document.querySelector('[data-apsis-root-shell="active"]')),
          hasLeftRail: Boolean(document.querySelector('[data-apsis-left-rail="true"]')),
          hasHeroWelcome: Boolean(document.querySelector('[data-apsis-hero-welcome="true"]')),
          hasRainCanvas: Boolean(rainCanvas),
          rainBackdropSource: rainCanvas?.getAttribute('data-backdrop-source') ?? null,
          rainQualityTier: rainCanvas?.getAttribute('data-quality-tier') ?? null,
          hasEnvTrigger: Boolean(envTrigger),
          greetingText: greeting?.textContent?.trim() ?? null,
          greetingFontFamily: greeting ? getComputedStyle(greeting).fontFamily : '',
          lxgwLoadedCount,
        }
      })

      const outPath = join(OUTPUT_DIR, vp.file)
      await page.screenshot({ path: outPath })
      const dims = readPngDimensions(outPath)
      report.screenshots.push({ file: vp.file, width: dims?.width, height: dims?.height, errors: errs.length })
      report.assertions[vp.file] = {
        ...audit,
        webglAvailable: canvasInfo.webglAvailable,
        hasCanvasElement: canvasInfo.hasCanvasElement,
        canvasWidth: canvasInfo.canvasWidth,
        canvasHeight: canvasInfo.canvasHeight,
        backdropHttpStatus: backdropHttp.status,
        backdropCacheControl,
        backdropEtag,
        backdropRevalidateStatus: backdrop304Http?.status ?? null,
        backdropValidWebp,
      }
      if (errs.length > 0) report.errors.push({ file: vp.file, errs })

      // Verify clean hot-disable back to native on 1360 run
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
        const backdropAfterDisable = await fetch(new URL('/apsis-backdrops/city-night.webp', hostInfo.url))
        const residue = await page.evaluate(() => ({
          rootShellCount: document.querySelectorAll('[data-apsis-root-shell]').length,
          apsisStyleCount: document.querySelectorAll('style[data-apsis-style]').length,
          rainCanvasCount: document.querySelectorAll('[data-apsis-rain-canvas]').length,
        }))
        report.assertions.hotDisableToNative = {
          api: res,
          residue,
          backdropStatusAfterDisable: backdropAfterDisable.status,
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

      await ctx.close()
    }
  } finally {
    if (browser) {
      await browser.close().catch(() => {})
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.stdin?.write('STOP\n')
      } catch {}
      await new Promise(resolveExit => {
        const killTimer = setTimeout(resolveExit, 2_000)
        child.once('exit', () => {
          clearTimeout(killTimer)
          resolveExit()
        })
      })
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill()
        } catch {}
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
  console.log(`[capture-batch3] Browser: ${executablePath}`)
  console.log(`[capture-batch3] Token lint: ${tokenLint.output}`)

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

  const live1360 = targetB.assertions['live-host-home-1360x860.png']
  const live2560 = targetB.assertions['live-host-home-2560x1440.png']
  const fb = targetA.assertions.fontsAndBackdrops

  const failures = []
  if (!tokenLint.passed) failures.push('tokenLint failed')
  if (targetA.errors.length > 0) failures.push(`targetA errors: ${targetA.errors.length}`)
  if (targetB.errors.length > 0) failures.push(`targetB errors: ${targetB.errors.length}`)
  if (!targetA.assertions.zeroShift_1360x860?.ok) failures.push('zeroShift_1360x860 > 0.5px')
  if (!targetA.assertions.zeroShift_2560x1440?.ok) failures.push('zeroShift_2560x1440 > 0.5px')
  if (targetA.assertions.emptyAwayStripCount !== 0) failures.push('emptyAwayStripCount !== 0')
  if (
    targetA.assertions.postureUnmount?.rainCanvasCountHome !== 1 ||
    targetA.assertions.postureUnmount?.rainCanvasCountFocus !== 0 ||
    targetA.assertions.postureUnmount?.envTriggerCountFocus !== 0
  ) {
    failures.push('postureUnmount failed')
  }
  if (!fb || fb.lxgwLoadedCount < 1) failures.push('Showcase LXGW WenKai Screen not loaded')
  if (!fb?.cityNight?.ok || (fb?.cityNight?.naturalWidth ?? 0) <= 0) failures.push('city-night.webp failed')
  if (!fb?.harborNight?.ok || (fb?.harborNight?.naturalWidth ?? 0) <= 0) failures.push('harbor-night.webp failed')
  for (const shot of targetA.screenshots) {
    if (
      !shot.webglAvailable ||
      !shot.hasCanvasElement ||
      (shot.canvasWidth ?? 0) <= 0 ||
      (shot.canvasHeight ?? 0) <= 0
    ) {
      failures.push(`Showcase ${shot.file} missing active WebGL <canvas>`)
    }
    if (shot.expectedBackdrop && shot.resolvedBackdrop !== shot.expectedBackdrop) {
      failures.push(
        `Showcase ${shot.file} resolvedBackdrop=${shot.resolvedBackdrop} (expected ${shot.expectedBackdrop})`,
      )
    }
    if (shot.expectedQuality && shot.quality !== shot.expectedQuality) {
      failures.push(`Showcase ${shot.file} quality=${shot.quality} (expected ${shot.expectedQuality})`)
    }
  }
  if (
    !live1360?.hasRainCanvas ||
    !live1360?.webglAvailable ||
    !live1360?.hasCanvasElement ||
    (live1360?.canvasWidth ?? 0) <= 0 ||
    (live1360?.canvasHeight ?? 0) <= 0 ||
    live1360?.rainBackdropSource !== 'image' ||
    !live1360?.backdropValidWebp ||
    live1360?.backdropRevalidateStatus !== 304 ||
    (live1360?.lxgwLoadedCount ?? 0) < 1
  ) {
    failures.push('live-host 1360 assertions failed')
  }
  if (
    !live2560?.hasRainCanvas ||
    !live2560?.webglAvailable ||
    !live2560?.hasCanvasElement ||
    (live2560?.canvasWidth ?? 0) <= 0 ||
    (live2560?.canvasHeight ?? 0) <= 0 ||
    live2560?.rainBackdropSource !== 'image' ||
    !live2560?.backdropValidWebp ||
    live2560?.backdropRevalidateStatus !== 304 ||
    (live2560?.lxgwLoadedCount ?? 0) < 1
  ) {
    failures.push('live-host 2560 assertions failed')
  }
  if (
    targetB.assertions.hotDisableToNative?.residue?.rootShellCount !== 0 ||
    targetB.assertions.hotDisableToNative?.residue?.apsisStyleCount !== 0 ||
    targetB.assertions.hotDisableToNative?.residue?.rainCanvasCount !== 0 ||
    targetB.assertions.hotDisableToNative?.backdropStatusAfterDisable !== 404
  ) {
    failures.push('live-host hot-disable cleanup failed')
  }

  if (failures.length > 0) {
    console.error('[capture-batch3] FAILED assertions:', failures)
    process.exit(1)
  }
  console.log('[capture-batch3] ALL SCREENSHOTS, VIDEOS, AND ASSERTIONS PASSED!')
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
