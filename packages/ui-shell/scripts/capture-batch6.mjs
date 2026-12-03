#!/usr/bin/env node
/**
 * Phase 4 Batch 6 ("Lounge Multi-Agent Group Chat Full-Viewport Page") dual-viewport visual capture,
 * automated DOM/geometry/FX-mutex/contrast verification, and isolated live-host regression harness.
 *
 * Supports `--showcase-only` to run Target A (Showcase) without booting Live Host Target B.
 *
 * Output directory: `D:\workspace\agy_workspace\Apsis\collab\design\snaps\batch-6\`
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
const OUTPUT_DIR = resolve(APSIS_ROOT, 'collab', 'design', 'snaps', 'batch-6')
const SHOWCASE_CONFIG = resolve(PACKAGE_ROOT, 'showcase', 'vite.config.ts')
const PREPARE_FONTS_SCRIPT = resolve(PACKAGE_ROOT, 'scripts', 'prepare-fonts.mjs')
const PREPARE_BACKDROPS_SCRIPT = resolve(PACKAGE_ROOT, 'scripts', 'prepare-backdrops.mjs')
const CHECK_TOKENS_SCRIPT = resolve(PACKAGE_ROOT, 'scripts', 'check-tokens.mjs')
const HOST_APP_DIR = resolve(REPO_ROOT, 'apps', 'host')

const SHOWCASE_ONLY = process.argv.includes('--showcase-only')

const CHROMIUM_ARGS = [
  '--no-sandbox',
  '--disable-gpu-sandbox',
  '--ignore-gpu-blocklist',
]

// ---------------------------------------------------------------------------
// Browser, tsx & contrast utilities
// ---------------------------------------------------------------------------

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

function parseRgb(str) {
  const raw = str || ''
  const rgbMatch = /rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/i.exec(raw)
  if (rgbMatch) {
    return [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])]
  }
  const srgbMatch = /color\(\s*srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)/i.exec(raw)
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

async function waitStable(page, ms = 320) {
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

function isExpectedHotDisableConsoleNoise(text) {
  return /(?:status of 404|status of 503|\/api\/apsis\/(?:groups\/|agents\/|stream)|EventSource)/i.test(
    text,
  )
}

function isExpectedHotDisableNetworkNoise(status, url) {
  return (
    (status === 404 || status === 503) &&
    /\/api\/apsis\/(?:groups\/|agents\/|stream|ui-shell)/i.test(url)
  )
}

function attachErrorCollectors(page) {
  let teardownMode = false
  const consoleErrors = []
  const pageErrors = []
  const failedRequests = []
  const teardownErrors = []

  page.on('console', msg => {
    if (msg.type() !== 'error') return
    const text = msg.text()
    if (!teardownMode) {
      consoleErrors.push(text)
    } else if (!isExpectedHotDisableConsoleNoise(text)) {
      teardownErrors.push(`console.error (teardown): ${text}`)
    }
  })
  page.on('pageerror', err => {
    const text = err instanceof Error ? err.message : String(err)
    pageErrors.push(text)
    if (teardownMode) {
      teardownErrors.push(`pageerror (teardown): ${text}`)
    }
  })
  page.on('requestfailed', req => {
    const errText = req.failure()?.errorText ?? 'failed'
    if (errText === 'net::ERR_ABORTED') return
    const entry = `${req.method()} ${req.url()} (${errText})`
    if (!teardownMode) {
      failedRequests.push(entry)
    } else if (!/\/api\/apsis\/(?:stream|groups\/|agents\/)/i.test(req.url())) {
      teardownErrors.push(`network (teardown): ${entry}`)
    }
  })
  page.on('response', res => {
    if (res.status() < 400) return
    const entry = `${res.status()} ${res.url()}`
    if (!teardownMode) {
      failedRequests.push(entry)
    } else if (!isExpectedHotDisableNetworkNoise(res.status(), res.url())) {
      teardownErrors.push(`network (teardown): ${entry}`)
    }
  })

  return {
    enterTeardownMode() {
      teardownMode = true
    },
    pageErrors: () => [...pageErrors],
    teardownErrors: () => [...teardownErrors],
    allErrors: () => [
      ...consoleErrors.map(e => `console.error: ${e}`),
      ...pageErrors.map(e => `pageerror: ${e}`),
      ...failedRequests.map(e => `network: ${e}`),
    ],
  }
}

async function measureLoungeShotAudit(page) {
  const raw = await page.evaluate(() => {
    const rootShell = document.querySelector('[data-apsis-root-shell]')
    const pageEl = document.querySelector('[data-apsis-lounge-page="true"]')
    const railRect = document
      .querySelector('[data-apsis-left-rail="true"]')
      ?.getBoundingClientRect()
    const shellRect = document
      .querySelector('[data-apsis-page-shell="true"]')
      ?.getBoundingClientRect()
    const filterEl = document.querySelector('[data-testid="lounge-room-filter"]')
    const filterRect = filterEl?.getBoundingClientRect()

    const titleEl =
      pageEl?.querySelector('[data-testid="lounge-header-title"]') ??
      pageEl?.querySelector('h1, h2') ??
      null
    const bodyEl =
      pageEl?.querySelector('[data-apsis-lounge-markdown="true"] p') ??
      pageEl?.querySelector('[data-testid="lounge-unavailable-view"] p') ??
      pageEl?.querySelector('[data-testid="lounge-empty-view"] p') ??
      pageEl?.querySelector('h1') ??
      null

    const appStyle = rootShell ? getComputedStyle(rootShell) : null
    const titleStyle = titleEl ? getComputedStyle(titleEl) : null
    const bodyStyle = bodyEl ? getComputedStyle(bodyEl) : null
    const rootStyle = getComputedStyle(document.documentElement)

    const relayBar = document.querySelector('[data-testid="lounge-relay-bar"]')
    const composer = document.querySelector('[data-apsis-lounge-composer="true"]')
    const beam = document.querySelector('[data-apsis-beam="true"]')
    const liveDraft = document.querySelector('[data-apsis-lounge-draft]')

    return {
      themeAttr: document.documentElement.getAttribute('data-apsis-theme'),
      posture: rootShell?.getAttribute('data-apsis-posture') ?? null,
      availableAttr: pageEl?.getAttribute('data-lounge-available') ?? null,
      viewAttr: pageEl?.getAttribute('data-lounge-view') ?? null,
      devBarCount: document.querySelectorAll('[data-apsis-showcase-devbar="true"]').length,
      batchPillCount: document.querySelectorAll('[data-apsis-batch-pill="true"]').length,
      railRight: railRect ? Number(railRect.right.toFixed(1)) : null,
      pageShellLeft: shellRect ? Number(shellRect.left.toFixed(1)) : null,
      railClearanceOk: Boolean(railRect && shellRect && shellRect.left >= railRect.right),
      filterInputWidth: filterRect ? Number(filterRect.width.toFixed(1)) : 0,
      canvasBg: appStyle?.backgroundColor ?? null,
      titleColor: titleStyle?.color ?? appStyle?.color ?? null,
      bodyColor: bodyStyle?.color ?? appStyle?.color ?? null,
      fontFamily: appStyle?.fontFamily ?? null,
      apsisCanvasToken: rootStyle.getPropertyValue('--apsis-canvas').trim(),
      headerTitleText:
        document.querySelector('[data-testid="lounge-header-title"]')?.textContent?.trim() ?? null,
      roomCount: document.querySelectorAll('[data-testid^="lounge-room-item-"]').length,
      agentMessageCount: document.querySelectorAll('article[data-role="assistant"]').length,
      relayBarCount: relayBar ? 1 : 0,
      relayPhase: relayBar?.getAttribute('data-relay-phase') ?? null,
      orbCount: document.querySelectorAll('[data-apsis-orb="true"]').length,
      composerBeamActive: composer?.getAttribute('data-beam-active') === 'true',
      beamActiveAttr: beam?.getAttribute('data-apsis-beam-active') === 'true',
      liveDraftCount: document.querySelectorAll('[data-apsis-lounge-draft]').length,
      liveDraftSpeaker: liveDraft?.getAttribute('data-speaker-agent-id') ?? null,
      mentionPopoverOpen: Boolean(document.querySelector('[data-testid="lounge-mention-popover"]')),
      mentionAllClippedVisible: Boolean(
        document.querySelector('[data-testid="lounge-mention-all-clipped"]'),
      ),
      drawerOpen: Boolean(document.querySelector('[data-testid="lounge-room-drawer"]')),
      drawerRosterCount: document.querySelectorAll('[data-testid^="lounge-drawer-member-"]').length,
      createViewVisible: Boolean(document.querySelector('[data-testid="lounge-create-view"]')),
      createMemberCardCount: document.querySelectorAll('[data-testid^="lounge-create-member-"]')
        .length,
      hideHumanModalOpen: Boolean(
        document.querySelector('[data-testid="lounge-drawer-hide-human-modal"]'),
      ),
      emptyViewVisible: Boolean(document.querySelector('[data-testid="lounge-empty-view"]')),
      unavailableViewVisible: Boolean(
        document.querySelector('[data-testid="lounge-unavailable-view"]'),
      ),
    }
  })

  const canvasRgb = parseRgb(raw.canvasBg)
  const titleContrast = contrastRatio(parseRgb(raw.titleColor), canvasRgb)
  const bodyContrast = contrastRatio(parseRgb(raw.bodyColor), canvasRgb)
  const minContrast =
    titleContrast !== null && bodyContrast !== null
      ? Math.min(titleContrast, bodyContrast)
      : (titleContrast ?? bodyContrast)

  return {
    ...raw,
    titleContrast,
    bodyContrast,
    contrastRatio: minContrast,
  }
}

// ---------------------------------------------------------------------------
// Target A: Batch 6 Showcase (`?batch=6&capture=1&...`)
// ---------------------------------------------------------------------------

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
      shots: {},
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
        id: 'active-chat-nord-zh-1360',
        file: 'showcase_active_chat_nord_zh_1360x860.png',
        w: 1360,
        h: 860,
        query: 'batch=6&capture=1&theme=nord&lang=zh&scenario=active-chat',
        waitSel: '[data-testid="lounge-header-title"]',
        scenario: 'active-chat',
        auditThemeContrast: 'nord',
      },
      {
        id: 'active-chat-nord-zh-2560',
        file: 'showcase_active_chat_nord_zh_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=6&capture=1&theme=nord&lang=zh&scenario=active-chat',
        waitSel: '[data-testid="lounge-header-title"]',
        scenario: 'active-chat',
      },
      {
        id: 'active-chat-midnight-en-1360',
        file: 'showcase_active_chat_midnight_en_1360x860.png',
        w: 1360,
        h: 860,
        query: 'batch=6&capture=1&theme=midnight&lang=en&scenario=active-chat',
        waitSel: '[data-testid="lounge-header-title"]',
        scenario: 'active-chat-en-midnight',
        auditThemeContrast: 'midnight',
      },
      {
        id: 'active-chat-midnight-en-2560',
        file: 'showcase_active_chat_midnight_en_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=6&capture=1&theme=midnight&lang=en&scenario=active-chat',
        waitSel: '[data-testid="lounge-header-title"]',
        scenario: 'active-chat-en-midnight',
      },
      {
        id: 'relay-streaming-1360',
        file: 'showcase_relay_streaming_nord_zh_1360x860.png',
        w: 1360,
        h: 860,
        query: 'batch=6&capture=1&theme=nord&lang=zh&scenario=relay-streaming',
        waitSel: '[data-testid="lounge-relay-bar"]',
        scenario: 'relay-streaming',
      },
      {
        id: 'relay-streaming-2560',
        file: 'showcase_relay_streaming_nord_zh_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=6&capture=1&theme=nord&lang=zh&scenario=relay-streaming',
        waitSel: '[data-testid="lounge-relay-bar"]',
        scenario: 'relay-streaming',
      },
      {
        id: 'mention-picker-1360',
        file: 'showcase_mention_picker_nord_zh_1360x860.png',
        w: 1360,
        h: 860,
        query: 'batch=6&capture=1&theme=nord&lang=zh&scenario=mention-picker',
        waitSel: '[data-testid="lounge-mention-popover"]',
        scenario: 'mention-picker',
      },
      {
        id: 'room-drawer-1360',
        file: 'showcase_room_drawer_nord_zh_1360x860.png',
        w: 1360,
        h: 860,
        query: 'batch=6&capture=1&theme=nord&lang=zh&scenario=room-drawer',
        waitSel: '[data-testid="lounge-room-drawer"]',
        scenario: 'room-drawer',
      },
      {
        id: 'room-drawer-2560',
        file: 'showcase_room_drawer_nord_zh_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=6&capture=1&theme=nord&lang=zh&scenario=room-drawer',
        waitSel: '[data-testid="lounge-room-drawer"]',
        scenario: 'room-drawer',
      },
      {
        id: 'create-room-1360',
        file: 'showcase_create_room_nord_zh_1360x860.png',
        w: 1360,
        h: 860,
        query: 'batch=6&capture=1&theme=nord&lang=zh&scenario=create-room',
        waitSel: '[data-testid="lounge-create-view"]',
        scenario: 'create-room',
      },
      {
        id: 'hide-identity-modal-1360',
        file: 'showcase_hide_identity_modal_nord_zh_1360x860.png',
        w: 1360,
        h: 860,
        query: 'batch=6&capture=1&theme=nord&lang=zh&scenario=hide-identity-modal',
        waitSel: '[data-testid="lounge-drawer-hide-human-modal"]',
        scenario: 'hide-identity-modal',
      },
      {
        id: 'empty-1360',
        file: 'showcase_empty_nord_zh_1360x860.png',
        w: 1360,
        h: 860,
        query: 'batch=6&capture=1&theme=nord&lang=zh&scenario=empty',
        waitSel: '[data-testid="lounge-empty-view"]',
        scenario: 'empty',
      },
      {
        id: 'unavailable-1360',
        file: 'showcase_unavailable_nord_zh_1360x860.png',
        w: 1360,
        h: 860,
        query: 'batch=6&capture=1&theme=nord&lang=zh&scenario=unavailable',
        waitSel: '[data-testid="lounge-unavailable-view"]',
        scenario: 'unavailable',
      },
    ]

    for (const shot of shots) {
      const ctx = await browser.newContext({
        viewport: { width: shot.w, height: shot.h },
        deviceScaleFactor: 1,
      })
      try {
        const page = await ctx.newPage()
        const collector = attachErrorCollectors(page)

        await page.goto(`${baseUrl}/?${shot.query}`, { waitUntil: 'networkidle' })
        await page.waitForSelector('[data-apsis-lounge-page="true"]', { timeout: 15_000 })
        await page.waitForSelector(shot.waitSel, { timeout: 15_000 })
        await waitStable(page, 320)

        const audit = await measureLoungeShotAudit(page)
        report.assertions.shots[shot.id] = {
          scenario: shot.scenario,
          viewport: `${shot.w}x${shot.h}`,
          ...audit,
        }
        if (shot.auditThemeContrast) {
          report.assertions.themeContrasts[shot.auditThemeContrast] = {
            themeAttr: audit.themeAttr,
            canvasBg: audit.canvasBg,
            titleColor: audit.titleColor,
            bodyColor: audit.bodyColor,
            fontFamily: audit.fontFamily,
            titleContrast: audit.titleContrast,
            bodyContrast: audit.bodyContrast,
            contrastRatio: audit.contrastRatio,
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
// Target B: Isolated Live Host (`apps/host` clean ephemeral DSH_HOME)
// ---------------------------------------------------------------------------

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

async function runTargetBLiveHost(executablePath) {
  const tsxLoaderUrl = resolveTsxLoaderUrl()
  const runnerDir = mkdtempSync(join(tmpdir(), 'apsis-b6-live-runner-'))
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
      const cmd = rawLine.trim();
      if (!cmd) continue;
      if (cmd === 'DISABLE_GROUP_CHAT') {
        try {
          const pm = (host.ctx as unknown as {
            get(name: 'pluginManager'): {
              listPlugins(): Promise<Array<{ entryId?: string; patchId?: string; moduleName?: string }>>
              setPluginEnabled(id: string, enabled: boolean): Promise<unknown>
            } | undefined
          }).get('pluginManager');
          if (!pm) throw new Error('pluginManager service unavailable');
          const plugins = await pm.listPlugins();
          const target = plugins.find(
            p => p.moduleName === '@apsis-ai/group-chat' || p.patchId === 'apsis-group-chat',
          );
          if (!target?.entryId) {
            throw new Error('Could not find @apsis-ai/group-chat entryId');
          }
          await pm.setPluginEnabled(target.entryId, false);
          process.stdout.write('__GROUP_CHAT_DISABLED__' + JSON.stringify({ ok: true, entryId: target.entryId }) + '\\n');
        } catch (err) {
          process.stdout.write('__GROUP_CHAT_DISABLED__' + JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) + '\\n');
        }
      } else if (cmd === 'STOP') {
        await shutdown(0);
      }
    }
  });
}
main().catch((err) => { console.error(err); process.exit(1); });
`,
      'utf8',
    )

    // Launch single Node process with `--import <tsx>` (no tsx CLI wrapper grandchild).
    child = spawn(process.execPath, ['--import', tsxLoaderUrl, runnerScript], {
      cwd: HOST_APP_DIR,
      env: {
        ...process.env,
        DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY || 'sk-apsis-b6-offline',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let stdoutAccum = ''
    let stderrAccum = ''
    const markerWaiters = []

    const waitForMarker = (marker, timeoutMs = 30_000) =>
      new Promise((resolveMarker, rejectMarker) => {
        const tryMatch = () => {
          const idx = stdoutAccum.indexOf(marker)
          if (idx === -1) return false
          const after = stdoutAccum.slice(idx + marker.length)
          const nlIdx = after.indexOf('\n')
          if (nlIdx === -1) return false
          const rawJson = after.slice(0, nlIdx).replace(/\r$/, '')
          try {
            resolveMarker(JSON.parse(rawJson))
          } catch (err) {
            rejectMarker(new Error(`Malformed ${marker}: ${rawJson} (${err})`))
          }
          return true
        }
        if (tryMatch()) return
        const timer = setTimeout(() => {
          rejectMarker(new Error(`Timeout waiting for ${marker}. stderr=${stderrAccum}`))
        }, timeoutMs)
        markerWaiters.push({
          check: () => {
            if (tryMatch()) {
              clearTimeout(timer)
              return true
            }
            return false
          },
          fail: err => {
            clearTimeout(timer)
            rejectMarker(err)
          },
        })
      })

    child.stdout.on('data', chunk => {
      stdoutAccum += String(chunk)
      for (let i = markerWaiters.length - 1; i >= 0; i -= 1) {
        if (markerWaiters[i].check()) {
          markerWaiters.splice(i, 1)
        }
      }
    })
    child.stderr.on('data', chunk => {
      stderrAccum += String(chunk)
    })
    child.on('error', err => {
      for (const w of markerWaiters.splice(0)) {
        w.fail(new Error(`Host spawn error: ${err instanceof Error ? err.message : String(err)}`))
      }
    })
    child.on('exit', code => {
      for (const w of markerWaiters.splice(0)) {
        w.fail(new Error(`Host exited early (${code}): ${stderrAccum}`))
      }
    })

    const hostInfo = await waitForMarker('__LIVE_READY__', 35_000)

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

      await page.goto(hostInfo.entryUrl, { waitUntil: 'domcontentloaded' })
      await page.waitForSelector('textarea, [contenteditable="true"]', { timeout: 25_000 })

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
          return { status: r.status, ok: r.ok, body: await r.json().catch(() => null) }
        })
        if (!enableRes.ok) {
          throw new Error(`Failed to enable apsis mode: ${JSON.stringify(enableRes)}`)
        }
      }

      await page.waitForSelector('[data-apsis-root-shell="active"]', { timeout: 25_000 })
      await page.waitForSelector('[data-apsis-left-rail="true"]', { timeout: 25_000 })
      await dismissOnboardingModals(page)

      // Seed 2 neutral agent profiles via Live Host API
      const apiUrl = p => new URL(p, hostInfo.url).toString()
      for (const profile of [
        {
          agentId: 'b6-architect',
          displayName: 'Architect',
          bio: 'Systems architecture and interface review',
          accentColor: '#88C0D0',
        },
        {
          agentId: 'b6-researcher',
          displayName: 'Researcher',
          bio: 'Benchmarks and technical evidence synthesis',
          accentColor: '#97B38B',
        },
      ]) {
        const res = await ctx.request.post(apiUrl('/api/apsis/agents/actions'), {
          headers: { 'content-type': 'application/json' },
          data: { action: 'create_profile', input: profile },
        })
        if (!res.ok()) {
          throw new Error(`Failed to seed profile ${profile.agentId}: ${res.status()} ${await res.text()}`)
        }
      }

      // Create a Lounge room via Live Host API
      const createRoomRes = await ctx.request.post(apiUrl('/api/apsis/groups/actions'), {
        headers: { 'content-type': 'application/json' },
        data: {
          action: 'create_group',
          title: 'Architecture Review',
          topic: 'Live host multi-agent Lounge verification',
          memberAgentIds: ['b6-architect', 'b6-researcher'],
          routingMode: 'mention_and_judge',
          maxRelayHops: 3,
          memoryMode: 'readonly',
        },
      })
      if (!createRoomRes.ok()) {
        throw new Error(`Failed to create live group room: ${createRoomRes.status()} ${await createRoomRes.text()}`)
      }
      const createRoomJson = await createRoomRes.json()
      const createdSessionId = createRoomJson?.result?.sessionId
      if (!createdSessionId) {
        throw new Error(`Missing sessionId in create_group response: ${JSON.stringify(createRoomJson)}`)
      }

      // Navigate via left rail 'lounge' button (`data-apsis-rail-id="lounge"`)
      await page.locator('[data-apsis-rail-id="lounge"]').first().click()
      await page.waitForSelector('[data-apsis-lounge-page="true"]', { timeout: 15_000 })
      await page.waitForSelector(`[data-testid="lounge-room-item-${createdSessionId}"]`, {
        timeout: 15_000,
      })
      await waitStable(page, 340)

      const live1360 = await measureLoungeShotAudit(page)
      report.assertions.liveLounge1360 = {
        createdSessionId,
        ...live1360,
      }

      const shot1360Path = join(OUTPUT_DIR, 'live_host_lounge_1360x860.png')
      await page.screenshot({ path: shot1360Path })
      const dims1360 = readPngDimensions(shot1360Path)
      report.screenshots.push({
        file: 'live_host_lounge_1360x860.png',
        width: dims1360?.width,
        height: dims1360?.height,
        errors: collector.allErrors().length,
      })

      // Resize to 2560x1440 and verify clearance, filter width & contrast
      await page.setViewportSize({ width: 2560, height: 1440 })
      await waitStable(page, 340)
      const live2560 = await measureLoungeShotAudit(page)
      report.assertions.liveLounge2560 = live2560

      const shot2560Path = join(OUTPUT_DIR, 'live_host_lounge_2560x1440.png')
      await page.screenshot({ path: shot2560Path })
      const dims2560 = readPngDimensions(shot2560Path)
      report.screenshots.push({
        file: 'live_host_lounge_2560x1440.png',
        width: dims2560?.width,
        height: dims2560?.height,
        errors: collector.allErrors().length,
      })

      // Record any normal-flow errors prior to intentional hot-disable
      const normalFlowErrors = collector.allErrors()
      if (normalFlowErrors.length > 0) {
        report.errors.push({ phase: 'live-host-normal-flow', errs: normalFlowErrors })
      }

      // Hot-disable checks: keep collecting pageerror & unexpected console.error through teardown!
      collector.enterTeardownMode()

      // 1. Hot-disable `@apsis-ai/group-chat` -> verify graceful unavailable view
      const disableGroupPromise = waitForMarker('__GROUP_CHAT_DISABLED__', 20_000)
      child.stdin.write('DISABLE_GROUP_CHAT\n')
      const groupDisableResult = await disableGroupPromise
      if (!groupDisableResult.ok) {
        throw new Error(`Failed to hot-disable @apsis-ai/group-chat: ${JSON.stringify(groupDisableResult)}`)
      }

      await page.setViewportSize({ width: 1360, height: 860 })
      await page.waitForSelector('[data-testid="lounge-unavailable-view"]', { timeout: 15_000 })
      await waitStable(page, 260)

      const unavailableAudit = await measureLoungeShotAudit(page)
      const unavailablePath = join(OUTPUT_DIR, 'live_host_lounge_unavailable_1360x860.png')
      await page.screenshot({ path: unavailablePath })
      const dimsUnavailable = readPngDimensions(unavailablePath)
      report.screenshots.push({
        file: 'live_host_lounge_unavailable_1360x860.png',
        width: dimsUnavailable?.width,
        height: dimsUnavailable?.height,
        errors: collector.teardownErrors().length,
      })

      // 2. Hot-disable `@apsis-ai/ui-shell` -> zero DOM/style/theme residue
      const uiDisableRes = await page.evaluate(async () => {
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
        undefined,
        { timeout: 15_000 },
      )
      await page.waitForTimeout(300)

      const residue = await page.evaluate(() => ({
        rootShellCount: document.querySelectorAll('[data-apsis-root-shell]').length,
        apsisStyleCount: document.querySelectorAll('style[data-apsis-style]').length,
        apsisThemeAttr: document.documentElement.getAttribute('data-apsis-theme'),
      }))

      const teardownErrors = collector.teardownErrors()
      const totalPageErrors = collector.pageErrors()
      if (teardownErrors.length > 0) {
        report.errors.push({ phase: 'live-host-hot-disable', errs: teardownErrors })
      }

      report.assertions.hotDisable = {
        groupChatDisabled: groupDisableResult,
        gracefulUnavailableVisible: unavailableAudit.unavailableViewVisible,
        unavailableAttr: unavailableAudit.availableAttr,
        uiDisableApi: uiDisableRes,
        residue,
        pageErrorsCount: totalPageErrors.length,
        teardownErrorsCount: teardownErrors.length,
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
          const killTimer = setTimeout(resolveExit, ms)
          child.once('exit', () => {
            clearTimeout(killTimer)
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
            child.kill('SIGTERM')
          } catch {}
          await waitForExit(1_500)
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL')
            } catch {}
          }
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
// Entrypoint & Hard Assertions
// ---------------------------------------------------------------------------

async function main() {
  mkdirSync(OUTPUT_DIR, { recursive: true })
  const tokenLint = runTokenLint()
  const executablePath = resolveChromiumExecutable()
  console.log(`[capture-batch6] Browser: ${executablePath}`)
  console.log(`[capture-batch6] Token lint: ${tokenLint.output}`)
  console.log(`[capture-batch6] Mode: ${SHOWCASE_ONLY ? 'showcase-only' : 'full (showcase + live-host)'}`)

  const targetA = await runTargetAShowcase(executablePath)
  const targetB = SHOWCASE_ONLY ? null : await runTargetBLiveHost(executablePath)

  const summary = {
    generatedAt: new Date().toISOString(),
    outputDir: OUTPUT_DIR,
    showcaseOnly: SHOWCASE_ONLY,
    tokenLint,
    targetA,
    ...(targetB ? { targetB } : {}),
  }
  writeFileSync(join(OUTPUT_DIR, 'report.json'), JSON.stringify(summary, null, 2), 'utf8')
  console.log(JSON.stringify(summary, null, 2))

  const failures = []
  if (!tokenLint.passed) failures.push('tokenLint failed')
  if (targetA.errors.length > 0) failures.push(`targetA errors: ${targetA.errors.length}`)

  // Universal geometry, hygiene & WCAG contrast assertions across EVERY Showcase shot
  for (const [shotId, audit] of Object.entries(targetA.assertions.shots ?? {})) {
    if (audit.devBarCount !== 0 || audit.batchPillCount !== 0) {
      failures.push(`[${shotId}] devBar/batchPill leaked in capture mode`)
    }
    if (audit.posture !== 'page') {
      failures.push(`[${shotId}] expected posture="page", got ${String(audit.posture)}`)
    }
    if (!audit.railClearanceOk) {
      failures.push(
        `[${shotId}] railClearanceOk=false (railRight=${audit.railRight}, pageShellLeft=${audit.pageShellLeft})`,
      )
    }
    if ((audit.filterInputWidth ?? 0) <= 120) {
      failures.push(
        `[${shotId}] room filter input width <= 120 (${String(audit.filterInputWidth)})`,
      )
    }
    if (!audit.fontFamily || (audit.contrastRatio ?? 0) < 4.5) {
      failures.push(
        `[${shotId}] WCAG contrast < 4.5 or missing font (ratio=${String(audit.contrastRatio)})`,
      )
    }

    // Scenario-specific invariants
    if (audit.scenario === 'active-chat' || audit.scenario === 'active-chat-en-midnight') {
      if (
        audit.roomCount < 3 ||
        audit.agentMessageCount < 3 ||
        audit.relayBarCount !== 0 ||
        audit.orbCount !== 0 ||
        audit.beamActiveAttr
      ) {
        failures.push(`[${shotId}] active-chat invariant failed: ${JSON.stringify(audit)}`)
      }
      if (
        audit.scenario === 'active-chat-en-midnight' &&
        (audit.themeAttr !== 'night' || audit.headerTitleText !== 'Architecture Review')
      ) {
        failures.push(`[${shotId}] midnight EN check failed: ${JSON.stringify(audit)}`)
      }
    }
    if (audit.scenario === 'relay-streaming') {
      if (
        audit.relayBarCount !== 1 ||
        audit.relayPhase !== 'speaking' ||
        audit.orbCount !== 0 ||
        !audit.composerBeamActive ||
        !audit.beamActiveAttr ||
        audit.liveDraftCount !== 1 ||
        audit.liveDraftSpeaker !== 'researcher'
      ) {
        failures.push(`[${shotId}] relay-streaming FX mutex / draft check failed: ${JSON.stringify(audit)}`)
      }
    }
    if (audit.scenario === 'mention-picker') {
      if (!audit.mentionPopoverOpen || !audit.mentionAllClippedVisible) {
        failures.push(`[${shotId}] mention-picker check failed: ${JSON.stringify(audit)}`)
      }
    }
    if (audit.scenario === 'room-drawer') {
      if (!audit.drawerOpen || audit.drawerRosterCount < 2) {
        failures.push(`[${shotId}] room-drawer check failed: ${JSON.stringify(audit)}`)
      }
    }
    if (audit.scenario === 'create-room') {
      if (!audit.createViewVisible || audit.createMemberCardCount < 2) {
        failures.push(`[${shotId}] create-room check failed: ${JSON.stringify(audit)}`)
      }
    }
    if (audit.scenario === 'hide-identity-modal') {
      if (!audit.hideHumanModalOpen) {
        failures.push(`[${shotId}] hide-identity-modal check failed: ${JSON.stringify(audit)}`)
      }
    }
    if (audit.scenario === 'empty') {
      if (!audit.emptyViewVisible) {
        failures.push(`[${shotId}] empty check failed: ${JSON.stringify(audit)}`)
      }
    }
    if (audit.scenario === 'unavailable') {
      if (!audit.unavailableViewVisible || audit.availableAttr !== 'false') {
        failures.push(`[${shotId}] unavailable check failed: ${JSON.stringify(audit)}`)
      }
    }
  }

  if (targetB) {
    if (targetB.errors.length > 0) failures.push(`targetB errors: ${targetB.errors.length}`)

    for (const [label, audit] of [
      ['liveLounge1360', targetB.assertions.liveLounge1360],
      ['liveLounge2560', targetB.assertions.liveLounge2560],
    ]) {
      if (
        !audit ||
        audit.posture !== 'page' ||
        audit.roomCount < 1 ||
        !audit.railClearanceOk ||
        (audit.filterInputWidth ?? 0) <= 120 ||
        (audit.contrastRatio ?? 0) < 4.5
      ) {
        failures.push(`Live host ${label} audit failed: ${JSON.stringify(audit)}`)
      }
    }

    const hd = targetB.assertions.hotDisable
    if (
      !hd ||
      !hd.gracefulUnavailableVisible ||
      hd.unavailableAttr !== 'false' ||
      hd.residue?.rootShellCount !== 0 ||
      hd.residue?.apsisStyleCount !== 0 ||
      hd.residue?.apsisThemeAttr !== null ||
      (hd.pageErrorsCount ?? 1) !== 0 ||
      (hd.teardownErrorsCount ?? 1) !== 0
    ) {
      failures.push(`Live host hot-disable audit failed: ${JSON.stringify(hd)}`)
    }
  }

  if (failures.length > 0) {
    console.error('[capture-batch6] FAILED assertions:', failures)
    process.exit(1)
  }
  const totalShots = targetA.screenshots.length + (targetB?.screenshots.length ?? 0)
  console.log(`[capture-batch6] ALL ${totalShots} SCREENSHOTS AND ASSERTIONS PASSED!`)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
