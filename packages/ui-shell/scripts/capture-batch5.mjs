#!/usr/bin/env node
/**
 * Phase 4 Batch 5 ("Memory & Agent Profiles Full-Viewport Page") dual-viewport visual capture,
 * automated DOM/theme/contrast verification, and isolated live-host regression harness.
 *
 * Output directory: `D:\workspace\agy_workspace\Apsis\collab\design\snaps\batch-5\`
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
import { deflateSync } from 'node:zlib'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const __filename = fileURLToPath(import.meta.url)
const PACKAGE_ROOT = resolve(__filename, '..', '..')
const REPO_ROOT = resolve(PACKAGE_ROOT, '..', '..')
const APSIS_ROOT = resolve(REPO_ROOT, '..')
const OUTPUT_DIR = resolve(APSIS_ROOT, 'collab', 'design', 'snaps', 'batch-5')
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

// ---------------------------------------------------------------------------
// Minimal valid PNG generator (zero external deps, decodable by Canvas + server)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBuf, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function createSolidPngBuffer(width = 32, height = 32, r = 136, g = 192, b = 208) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type: RGB
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const rowLen = 1 + width * 3
  const raw = Buffer.alloc(rowLen * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowLen
    raw[rowStart] = 0 // filter type None
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3
      const border = x < 3 || y < 3 || x >= width - 3 || y >= height - 3
      raw[px] = border ? 210 : r
      raw[px + 1] = border ? 197 : g
      raw[px + 2] = border ? 172 : b
    }
  }
  const idat = deflateSync(raw)
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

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
  return /(?:status of 404|\/api\/apsis\/(?:agents\/avatars|agents\/snapshot|stream)|EventSource)/i.test(
    text,
  )
}

function isExpectedHotDisableNetworkNoise(status, url) {
  return (
    status === 404 &&
    /\/api\/apsis\/(?:agents\/avatars|agents\/snapshot|stream|ui-shell)/i.test(url)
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
    } else if (!/\/api\/apsis\/(?:stream|agents\/)/i.test(req.url())) {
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

async function measureMemoryPageStyles(page) {
  return page.evaluate(() => {
    const appEl = document.querySelector('[data-apsis-root-shell]')
    const pageEl = document.querySelector('[data-apsis-memory-page="true"]')
    const headingEl =
      pageEl?.querySelector('[data-testid="memory-page-agent-title"]') ??
      pageEl?.querySelector('h1, h2') ??
      null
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

// ---------------------------------------------------------------------------
// Target A: Batch 5 Showcase (`?batch=5&capture=1&...`)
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
        file: 'showcase_memories_nord_1360x860.png',
        w: 1360,
        h: 860,
        query: 'batch=5&capture=1&theme=nord&lang=zh&agent=default&tab=memories',
        waitSel: '[data-testid="memory-browser-tab"]',
        checkMemoriesDefault: true,
      },
      {
        file: 'showcase_memories_nord_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=5&capture=1&theme=nord&lang=zh&agent=default&tab=memories',
        waitSel: '[data-testid="memory-browser-tab"]',
        auditThemeContrast: 'nord',
      },
      {
        file: 'showcase_file_drawer_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=5&capture=1&theme=nord&lang=zh&agent=default&tab=memories',
        waitSel: '[data-testid="memory-browser-tab"]',
        openFileDrawer: true,
      },
      {
        file: 'showcase_growth_1360x860.png',
        w: 1360,
        h: 860,
        query: 'batch=5&capture=1&theme=nord&lang=zh&agent=default&tab=growth',
        waitSel: '[data-testid="growth-proposals-tab"]',
        expandGrowthVersions: true,
      },
      {
        file: 'showcase_growth_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=5&capture=1&theme=nord&lang=zh&agent=default&tab=growth',
        waitSel: '[data-testid="growth-proposals-tab"]',
        expandGrowthVersions: true,
      },
      {
        file: 'showcase_dreaming_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=5&capture=1&theme=nord&lang=zh&scenario=dreaming&agent=default&tab=dreaming',
        waitSel: '[data-testid="dreaming-import-tab"]',
        scanHistoricalSessions: true,
      },
      {
        file: 'showcase_shared_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=5&capture=1&theme=nord&lang=zh&view=shared',
        waitSel: '[data-testid="shared-maintenance-view"]',
        checkSharedView: true,
      },
      {
        file: 'showcase_profile_managed_1360x860.png',
        w: 1360,
        h: 860,
        query: 'batch=5&capture=1&theme=nord&lang=zh&agent=default&tab=profile',
        waitSel: '[data-testid="agent-profile-tab"]',
        expandPersonaHistory: true,
      },
      {
        file: 'showcase_profile_managed_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=5&capture=1&theme=nord&lang=zh&agent=default&tab=profile',
        waitSel: '[data-testid="agent-profile-tab"]',
        expandPersonaHistory: true,
        selectFirstPersonaVersion: true,
      },
      {
        file: 'showcase_profile_external_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=5&capture=1&theme=nord&lang=zh&agent=atlas&tab=profile',
        waitSel: '[data-testid="agent-profile-tab"]',
        checkExternalProfile: true,
      },
      {
        file: 'showcase_create_agent_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=5&capture=1&theme=nord&lang=zh&view=create',
        waitSel: '[data-testid="agent-create-view"]',
        checkCreateView: true,
      },
      {
        file: 'showcase_disabled_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=5&capture=1&theme=nord&lang=zh&scenario=disabled&agent=default&tab=memories',
        waitSel: '[data-testid="memory-browser-tab"]',
        checkDisabledScenario: true,
      },
      {
        file: 'showcase_midnight_en_2560x1440.png',
        w: 2560,
        h: 1440,
        query: 'batch=5&capture=1&theme=midnight&lang=en&agent=default&tab=memories',
        waitSel: '[data-testid="memory-browser-tab"]',
        auditThemeContrast: 'midnight',
        checkEnglishMidnight: true,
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
        await page.waitForSelector('[data-apsis-memory-page="true"]', { timeout: 15_000 })
        await page.waitForSelector(shot.waitSel, { timeout: 15_000 })
        await waitStable(page, 320)

        if (shot.checkMemoriesDefault) {
          report.assertions.memoriesDefault = await page.evaluate(() => {
            const searchRect = document
              .querySelector('[data-testid="memory-search-input"]')
              ?.getBoundingClientRect()
            const railRect = document
              .querySelector('[data-apsis-left-rail="true"]')
              ?.getBoundingClientRect()
            const shellRect = document
              .querySelector('[data-apsis-page-shell="true"]')
              ?.getBoundingClientRect()
            return {
              devBarCount: document.querySelectorAll('[data-apsis-showcase-devbar="true"]').length,
              agentNavCount: document.querySelectorAll('[data-testid^="memory-nav-agent-"]').length,
              itemCount: document.querySelectorAll('[data-testid="memory-items-card"] article')
                .length,
              posture:
                document
                  .querySelector('[data-apsis-root-shell]')
                  ?.getAttribute('data-apsis-posture') ?? null,
              searchInputWidth: searchRect ? Number(searchRect.width.toFixed(1)) : 0,
              railRight: railRect ? Number(railRect.right.toFixed(1)) : null,
              pageShellLeft: shellRect ? Number(shellRect.left.toFixed(1)) : null,
              railClearanceOk: Boolean(railRect && shellRect && shellRect.left >= railRect.right),
            }
          })
        }

        if (shot.openFileDrawer) {
          await page.locator('[data-testid="memory-inspect-files-btn"]').click()
          await page.waitForSelector('[data-testid="memory-files-drawer"]', { timeout: 10_000 })
          await page.waitForFunction(
            () => {
              const drawer = document.querySelector('[data-testid="memory-files-drawer"]')
              return Boolean(drawer && /CORE/i.test(drawer.textContent ?? ''))
            },
            undefined,
            { timeout: 10_000 },
          )
          await waitStable(page, 240)
          report.assertions.fileDrawer = await page.evaluate(() => {
            const drawer = document.querySelector('[data-testid="memory-files-drawer"]')
            const pre = drawer?.querySelector('pre')
            return {
              open: Boolean(drawer),
              hasCoreContent: Boolean(pre && /CORE Memory/i.test(pre.textContent ?? '')),
            }
          })
        }

        if (shot.expandGrowthVersions) {
          const trigger = page
            .locator('[data-testid="growth-versions-card"] button[aria-expanded]')
            .first()
          if (await trigger.isVisible().catch(() => false)) {
            await trigger.click()
            await waitStable(page, 200)
          }
          report.assertions.growthProposals = await page.evaluate(() => ({
            proposalCount: document.querySelectorAll('[data-testid^="growth-proposal-"]').length,
            rollbackCount: document.querySelectorAll('[data-testid^="growth-rollback-"]').length,
          }))
        }

        if (shot.scanHistoricalSessions) {
          await page.locator('[data-testid="historical-scan-btn"]').click()
          await page.waitForSelector('[data-testid="historical-sessions-list"]', { timeout: 10_000 })
          await waitStable(page, 240)
          report.assertions.dreamingScenario = await page.evaluate(() => ({
            hasProgressBar: Boolean(
              document.querySelector('[data-testid="dreaming-status-card"] [role="progressbar"]'),
            ),
            historicalSessionRows: document.querySelectorAll(
              '[data-testid="historical-sessions-list"] label',
            ).length,
            hasTracesCard: Boolean(document.querySelector('[data-testid="diagnostic-traces-card"]')),
          }))
        }

        if (shot.checkSharedView) {
          report.assertions.sharedView = await page.evaluate(() => ({
            sharedFactCount: document.querySelectorAll('[data-testid^="shared-fact-m_"]').length,
            conflictFileCount: document.querySelectorAll('[data-testid^="shared-conflict-file-"]')
              .length,
            hasTombstonesCard: Boolean(
              document.querySelector('[data-testid="shared-tombstones-card"]'),
            ),
          }))
        }

        if (shot.expandPersonaHistory) {
          const histBtn = page.locator('[data-testid="agent-persona-history-toggle"]')
          await histBtn.waitFor({ state: 'visible', timeout: 10_000 })
          await histBtn.scrollIntoViewIfNeeded()
          await histBtn.click()
          await page.waitForSelector('[data-testid="agent-persona-history-panel"]', {
            timeout: 10_000,
          })
          await waitStable(page, 200)
          if (shot.selectFirstPersonaVersion) {
            const firstVer = page.locator('[data-testid^="agent-persona-version-"]').first()
            if (await firstVer.isVisible().catch(() => false)) {
              await firstVer.click()
              await page.waitForSelector('[data-testid="agent-persona-version-detail"]', {
                timeout: 10_000,
              })
              await waitStable(page, 200)
            }
          }
          report.assertions.profileManaged = await page.evaluate(() => ({
            hasEditor: Boolean(document.querySelector('[data-testid="agent-persona-managed-editor"]')),
            historyExpanded: Boolean(
              document.querySelector('[data-testid="agent-persona-history-panel"]'),
            ),
            versionCount: document.querySelectorAll('[data-testid^="agent-persona-version-v-"]')
              .length,
            hasVersionDetail: Boolean(
              document.querySelector('[data-testid="agent-persona-version-detail"]'),
            ),
          }))
        }

        if (shot.checkExternalProfile) {
          const personaCard = page.locator('[data-testid="agent-profile-persona-card"]')
          await personaCard.scrollIntoViewIfNeeded()
          await waitStable(page, 200)
          report.assertions.profileExternal = await page.evaluate(() => ({
            hasOverlapWarning: Boolean(
              document.querySelector('[data-testid="agent-persona-overlap-warning"]'),
            ),
            hasRefreshBtn: Boolean(
              document.querySelector('[data-testid="agent-persona-refresh-external"]'),
            ),
            hasUnlinkBtn: Boolean(
              document.querySelector('[data-testid="agent-persona-unlink-external"]'),
            ),
            externalPathValue:
              document.querySelector('[data-testid="agent-persona-external-path"]')?.value ?? '',
          }))
        }

        if (shot.checkCreateView) {
          report.assertions.createAgentView = await page.evaluate(() => ({
            hasDisplayNameInput: Boolean(
              document.querySelector('[data-testid="agent-create-display-name"]'),
            ),
            hasSlugInput: Boolean(document.querySelector('[data-testid="agent-create-slug"]')),
            swatchCount: document.querySelectorAll('[data-testid^="agent-create-swatch-"]').length,
            hasSubmitBtn: Boolean(document.querySelector('[data-testid="agent-create-submit"]')),
          }))
        }

        if (shot.checkDisabledScenario) {
          report.assertions.disabledScenario = await page.evaluate(() => ({
            hasDisabledBanner: Boolean(
              document.querySelector(
                '[data-testid="memory-page-disabled-banner"], [data-testid="memory-page-reenable-btn"]',
              ),
            ),
            hasAlertRole: Boolean(
              document.querySelector('[data-apsis-memory-page="true"] [role="alert"]'),
            ),
            addBtnDisabled: Boolean(
              document.querySelector('[data-testid="memory-add-toggle-btn"]')?.disabled,
            ),
          }))
        }

        if (shot.auditThemeContrast) {
          const metrics = await measureMemoryPageStyles(page)
          const ratio = contrastRatio(parseRgb(metrics.textColor), parseRgb(metrics.canvasBg))
          report.assertions.themeContrasts[shot.auditThemeContrast] = {
            ...metrics,
            contrastRatio: ratio,
          }
        }

        if (shot.checkEnglishMidnight) {
          report.assertions.englishMidnight = await page.evaluate(() => {
            const tabText =
              document.querySelector('[data-testid="memory-tab-memories"]')?.textContent?.trim() ??
              ''
            return {
              themeAttr: document.documentElement.getAttribute('data-apsis-theme'),
              memoriesTabLabel: tabText,
            }
          })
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
  const runnerDir = mkdtempSync(join(tmpdir(), 'apsis-b5-live-runner-'))
  const runnerScript = join(runnerDir, 'boot.ts')
  const avatarPngPath = join(runnerDir, 'avatar-test.png')
  let child = null
  let browser = null

  const report = {
    target: 'live-host',
    screenshots: [],
    assertions: {},
    errors: [],
  }

  try {
    writeFileSync(avatarPngPath, createSolidPngBuffer(32, 32, 136, 192, 208))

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
      if (cmd === 'DISABLE_AGENT_PROFILE') {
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
            p => p.moduleName === '@apsis-ai/agent-profile' || p.patchId === 'apsis-agent-profile',
          );
          if (!target?.entryId) {
            throw new Error('Could not find @apsis-ai/agent-profile entryId');
          }
          await pm.setPluginEnabled(target.entryId, false);
          process.stdout.write('__AGENT_PROFILE_DISABLED__' + JSON.stringify({ ok: true, entryId: target.entryId }) + '\\n');
        } catch (err) {
          process.stdout.write('__AGENT_PROFILE_DISABLED__' + JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) + '\\n');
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

    // [P2-14] Launch single Node process with `--import <tsx>` (no tsx CLI wrapper grandchild).
    child = spawn(process.execPath, ['--import', tsxLoaderUrl, runnerScript], {
      cwd: HOST_APP_DIR,
      env: {
        ...process.env,
        DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY || 'sk-apsis-b5-offline',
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

      // 11. Click left-rail Memory button -> opens 'apsis-memory' in posture="page" (defaults to Profile & Identity tab)
      await page.locator('[data-apsis-rail-id="memory"]').first().click()
      await page.waitForSelector('[data-apsis-memory-page="true"]', { timeout: 15_000 })
      await page.waitForSelector('[data-testid="agent-profile-tab"]', { timeout: 15_000 })
      // Switch explicitly to the Memory Browser tab before seeding & capturing Memories states
      await page.locator('[data-testid="memory-tab-memories"]').click()
      await page.waitForSelector('[data-testid="memory-browser-tab"]', { timeout: 15_000 })
      await waitStable(page, 300)

      // Seed a real memory item via UI
      const seededMemoryText = 'Batch 5 live host verification: prefers calm Nord surfaces and 1px hairlines.'
      await page.locator('[data-testid="memory-add-toggle-btn"]').click()
      await page.locator('[data-testid="memory-add-textarea"]').fill(seededMemoryText)
      await page.locator('[data-testid="memory-add-submit-btn"]').click()
      await page.waitForFunction(
        expected => {
          const card = document.querySelector('[data-testid="memory-items-card"]')
          return Boolean(card && (card.textContent ?? '').includes(expected))
        },
        seededMemoryText,
        { timeout: 15_000 },
      )
      await waitStable(page, 300)

      const liveMemLayout = await page.evaluate(() => {
        const searchRect = document
          .querySelector('[data-testid="memory-search-input"]')
          ?.getBoundingClientRect()
        const railRect = document
          .querySelector('[data-apsis-left-rail="true"]')
          ?.getBoundingClientRect()
        const shellRect = document
          .querySelector('[data-apsis-page-shell="true"]')
          ?.getBoundingClientRect()
        return {
          posture:
            document
              .querySelector('[data-apsis-root-shell="active"]')
              ?.getAttribute('data-apsis-posture') ?? null,
          searchInputWidth: searchRect ? Number(searchRect.width.toFixed(1)) : 0,
          railRight: railRect ? Number(railRect.right.toFixed(1)) : null,
          pageShellLeft: shellRect ? Number(shellRect.left.toFixed(1)) : null,
          railClearanceOk: Boolean(railRect && shellRect && shellRect.left >= railRect.right),
        }
      })
      report.assertions.liveMemories = {
        ...liveMemLayout,
        defaultProfileTabVisible: true,
        seededMemoryVisible: true,
      }

      // Capture live_host_memories_1360x860.png
      const mem1360Path = join(OUTPUT_DIR, 'live_host_memories_1360x860.png')
      await page.screenshot({ path: mem1360Path })
      const dims1360 = readPngDimensions(mem1360Path)
      report.screenshots.push({
        file: 'live_host_memories_1360x860.png',
        width: dims1360?.width,
        height: dims1360?.height,
        errors: collector.allErrors().length,
      })

      // Resize to 2560x1440 and capture live_host_memories_2560x1440.png
      await page.setViewportSize({ width: 2560, height: 1440 })
      await waitStable(page, 320)
      const liveContrastMetrics = await measureMemoryPageStyles(page)
      const liveContrastRatio = contrastRatio(
        parseRgb(liveContrastMetrics.textColor),
        parseRgb(liveContrastMetrics.canvasBg),
      )
      report.assertions.liveContrast = {
        ...liveContrastMetrics,
        contrastRatio: liveContrastRatio,
      }

      const mem2560Path = join(OUTPUT_DIR, 'live_host_memories_2560x1440.png')
      await page.screenshot({ path: mem2560Path })
      const dims2560 = readPngDimensions(mem2560Path)
      report.screenshots.push({
        file: 'live_host_memories_2560x1440.png',
        width: dims2560?.width,
        height: dims2560?.height,
        errors: collector.allErrors().length,
      })

      // 12. Switch to Profile tab -> upload real PNG avatar, set homeGreeting, save SOUL.md twice
      await page.locator('[data-testid="memory-tab-profile"]').click()
      await page.waitForSelector('[data-testid="agent-profile-tab"]', { timeout: 15_000 })
      await waitStable(page, 300)

      await page.locator('[data-testid="agent-profile-avatar-input"]').setInputFiles(avatarPngPath)
      await page.waitForFunction(
        () => {
          const img = document.querySelector('[data-testid="agent-profile-avatar-preview"] img')
          return Boolean(img && img.complete && img.naturalWidth > 0)
        },
        undefined,
        { timeout: 15_000 },
      )
      const avatarInfo = await page.evaluate(() => {
        const img = document.querySelector('[data-testid="agent-profile-avatar-preview"] img')
        return {
          src: img?.getAttribute('src') ?? null,
          naturalWidth: img?.naturalWidth ?? 0,
          naturalHeight: img?.naturalHeight ?? 0,
        }
      })

      const customGreeting = '星回已就绪，愿今夜思绪清朗。'
      await page.locator('[data-testid="agent-profile-home-greeting"]').fill(customGreeting)
      await page.locator('[data-testid="agent-profile-save"]').click()
      await page.waitForSelector('[data-testid="agent-profile-saved-badge"]', { timeout: 15_000 })

      // Save SOUL.md twice to generate .soul-history
      const personaEditor = page.locator('[data-testid="agent-persona-managed-editor"]')
      const personaSaveBtn = page.locator('[data-testid="agent-persona-save"]')
      await personaEditor.fill('# Live Persona v1\n\n- Keep technical answers concise and grounded.')
      await personaSaveBtn.click()
      await page.waitForFunction(
        () => Boolean(document.querySelector('[data-testid="agent-persona-save"]')?.disabled),
        undefined,
        { timeout: 15_000 },
      )
      await personaEditor.fill(
        '# Live Persona v2\n\n- Keep technical answers concise and grounded.\n- Verify changes with tests.',
      )
      await personaSaveBtn.click()
      await page.waitForFunction(
        () => Boolean(document.querySelector('[data-testid="agent-persona-save"]')?.disabled),
        undefined,
        { timeout: 15_000 },
      )

      await page.locator('[data-testid="agent-persona-history-toggle"]').click()
      await page.waitForSelector('[data-testid="agent-persona-history-panel"]', { timeout: 10_000 })
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid^="agent-persona-version-"]').length >= 1,
        undefined,
        { timeout: 10_000 },
      )
      await waitStable(page, 280)

      const profileAudit = await page.evaluate(() => ({
        versionCount: document.querySelectorAll('[data-testid^="agent-persona-version-"]').length,
        hasHistoryPanel: Boolean(
          document.querySelector('[data-testid="agent-persona-history-panel"]'),
        ),
      }))
      report.assertions.liveProfile = {
        avatar: avatarInfo,
        customGreeting,
        ...profileAudit,
      }

      // Scroll identity card to top so avatar + homeGreeting + SOUL.md show cleanly at 2560x1440
      await page.locator('[data-testid="agent-profile-identity-card"]').scrollIntoViewIfNeeded()
      await waitStable(page, 220)

      const profile2560Path = join(OUTPUT_DIR, 'live_host_profile_2560x1440.png')
      await page.screenshot({ path: profile2560Path })
      const dimsProfile = readPngDimensions(profile2560Path)
      report.screenshots.push({
        file: 'live_host_profile_2560x1440.png',
        width: dimsProfile?.width,
        height: dimsProfile?.height,
        errors: collector.allErrors().length,
      })

      // 13. Navigate back to Rain Window Home -> hard-assert custom homeGreeting rendered as headline
      await page.locator('[data-apsis-rail-id="home"]').first().click()
      await page.waitForSelector('[data-apsis-home-greeting="true"]', { timeout: 15_000 })
      await page.waitForFunction(
        expected => {
          const el = document.querySelector('[data-apsis-home-greeting="true"]')
          return (el?.textContent ?? '').trim() === expected
        },
        customGreeting,
        { timeout: 15_000 },
      )
      await waitStable(page, 320)

      const renderedHomeGreeting = await page.evaluate(
        () => document.querySelector('[data-apsis-home-greeting="true"]')?.textContent?.trim() ?? '',
      )
      report.assertions.liveHomeGreeting = {
        expected: customGreeting,
        rendered: renderedHomeGreeting,
        matched: renderedHomeGreeting === customGreeting,
      }

      const home2560Path = join(OUTPUT_DIR, 'live_host_home_greeting_2560x1440.png')
      await page.screenshot({ path: home2560Path })
      const dimsHome = readPngDimensions(home2560Path)
      report.screenshots.push({
        file: 'live_host_home_greeting_2560x1440.png',
        width: dimsHome?.width,
        height: dimsHome?.height,
        errors: collector.allErrors().length,
      })

      // Check avatar HTTP 200 + security headers before hot-disable
      const avatarAbsUrl = avatarInfo.src ? new URL(avatarInfo.src, hostInfo.url).toString() : null
      if (!avatarAbsUrl) {
        throw new Error('Uploaded avatar URL was not captured from rendered <img>')
      }
      const avatarBeforeResp = await ctx.request.get(avatarAbsUrl)
      const avatarBeforeStatus = avatarBeforeResp.status()
      const avatarBeforeHeaders = {
        contentType: avatarBeforeResp.headers()['content-type'] ?? null,
        nosniff: avatarBeforeResp.headers()['x-content-type-options'] ?? null,
        csp: avatarBeforeResp.headers()['content-security-policy'] ?? null,
      }

      // Record any normal-flow browser errors before intentional plugin hot-disable
      const normalFlowErrors = collector.allErrors()
      if (normalFlowErrors.length > 0) {
        report.errors.push({ phase: 'live-host-normal-flow', errs: normalFlowErrors })
      }

      // 14. Hot-disable checks: disable @apsis-ai/ui-shell & @apsis-ai/agent-profile
      // [P2-13] Keep collecting `pageerror` & unexpected `console.error` throughout teardown!
      collector.enterTeardownMode()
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
      const residue = await page.evaluate(() => ({
        rootShellCount: document.querySelectorAll('[data-apsis-root-shell]').length,
        apsisStyleCount: document.querySelectorAll('style[data-apsis-style]').length,
        apsisThemeAttr: document.documentElement.getAttribute('data-apsis-theme'),
      }))

      const disablePromise = waitForMarker('__AGENT_PROFILE_DISABLED__', 20_000)
      child.stdin.write('DISABLE_AGENT_PROFILE\n')
      const agentDisableResult = await disablePromise
      if (!agentDisableResult.ok) {
        throw new Error(`Failed to hot-disable @apsis-ai/agent-profile: ${JSON.stringify(agentDisableResult)}`)
      }

      const avatarAfterResp = await ctx.request.get(avatarAbsUrl)
      const avatarAfterStatus = avatarAfterResp.status()

      // Allow any delayed React unmount/cleanup errors to surface before evaluating teardown health
      await page.waitForTimeout(300)
      const teardownErrors = collector.teardownErrors()
      const totalPageErrors = collector.pageErrors()
      if (teardownErrors.length > 0) {
        report.errors.push({ phase: 'live-host-hot-disable', errs: teardownErrors })
      }

      report.assertions.hotDisable = {
        uiDisableApi: uiDisableRes,
        residue,
        agentProfileDisabled: agentDisableResult,
        avatarBeforeStatus,
        avatarBeforeHeaders,
        avatarAfterStatus,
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
  console.log(`[capture-batch5] Browser: ${executablePath}`)
  console.log(`[capture-batch5] Token lint: ${tokenLint.output}`)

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

  const memDef = targetA.assertions.memoriesDefault
  if (
    !memDef ||
    memDef.devBarCount !== 0 ||
    memDef.agentNavCount < 3 ||
    memDef.itemCount < 3 ||
    memDef.posture !== 'page' ||
    (memDef.searchInputWidth ?? 0) <= 120 ||
    !memDef.railClearanceOk
  ) {
    failures.push(`Showcase memories default audit failed: ${JSON.stringify(memDef)}`)
  }

  if (!targetA.assertions.fileDrawer?.open || !targetA.assertions.fileDrawer?.hasCoreContent) {
    failures.push(`Showcase file drawer audit failed: ${JSON.stringify(targetA.assertions.fileDrawer)}`)
  }

  if (
    (targetA.assertions.growthProposals?.proposalCount ?? 0) < 2 ||
    (targetA.assertions.growthProposals?.rollbackCount ?? 0) < 1
  ) {
    failures.push(`Showcase growth proposals audit failed: ${JSON.stringify(targetA.assertions.growthProposals)}`)
  }

  const drm = targetA.assertions.dreamingScenario
  if (!drm?.hasProgressBar || (drm?.historicalSessionRows ?? 0) < 1 || !drm?.hasTracesCard) {
    failures.push(`Showcase dreaming scenario audit failed: ${JSON.stringify(drm)}`)
  }

  const shv = targetA.assertions.sharedView
  if (!shv || shv.sharedFactCount < 1 || shv.conflictFileCount < 1 || !shv.hasTombstonesCard) {
    failures.push(`Showcase shared view audit failed: ${JSON.stringify(shv)}`)
  }

  const pm = targetA.assertions.profileManaged
  if (!pm?.hasEditor || !pm?.historyExpanded || (pm?.versionCount ?? 0) < 1 || !pm?.hasVersionDetail) {
    failures.push(`Showcase managed profile audit failed: ${JSON.stringify(pm)}`)
  }

  const pe = targetA.assertions.profileExternal
  if (!pe?.hasOverlapWarning || !pe?.hasRefreshBtn || !pe?.hasUnlinkBtn) {
    failures.push(`Showcase external profile audit failed: ${JSON.stringify(pe)}`)
  }

  const cv = targetA.assertions.createAgentView
  if (!cv?.hasDisplayNameInput || !cv?.hasSlugInput || cv?.swatchCount !== 8 || !cv?.hasSubmitBtn) {
    failures.push(`Showcase create agent audit failed: ${JSON.stringify(cv)}`)
  }

  const ds = targetA.assertions.disabledScenario
  if (!ds?.hasDisabledBanner || !ds?.addBtnDisabled) {
    failures.push(`Showcase disabled scenario audit failed: ${JSON.stringify(ds)}`)
  }

  const em = targetA.assertions.englishMidnight
  if (em?.themeAttr !== 'night' || em?.memoriesTabLabel !== 'Memory') {
    failures.push(`Showcase midnight EN audit failed: ${JSON.stringify(em)}`)
  }

  for (const [themeId, entry] of Object.entries(targetA.assertions.themeContrasts ?? {})) {
    if (!entry.fontFamily || (entry.contrastRatio ?? 0) < 4.5) {
      failures.push(`Low contrast or missing font on theme "${themeId}": ${JSON.stringify(entry)}`)
    }
  }
  if ((targetB.assertions.liveContrast?.contrastRatio ?? 0) < 4.5) {
    failures.push(`Low contrast on live host memory page: ${JSON.stringify(targetB.assertions.liveContrast)}`)
  }

  if (
    targetB.assertions.liveMemories?.posture !== 'page' ||
    !targetB.assertions.liveMemories?.seededMemoryVisible ||
    (targetB.assertions.liveMemories?.searchInputWidth ?? 0) <= 120 ||
    !targetB.assertions.liveMemories?.railClearanceOk
  ) {
    failures.push(`Live host memories audit failed: ${JSON.stringify(targetB.assertions.liveMemories)}`)
  }

  const lp = targetB.assertions.liveProfile
  if (
    !lp?.avatar?.src ||
    (lp?.avatar?.naturalWidth ?? 0) <= 0 ||
    (lp?.versionCount ?? 0) < 1
  ) {
    failures.push(`Live host profile/avatar/history audit failed: ${JSON.stringify(lp)}`)
  }

  if (!targetB.assertions.liveHomeGreeting?.matched) {
    failures.push(
      `Live host custom homeGreeting headline check failed: ${JSON.stringify(targetB.assertions.liveHomeGreeting)}`,
    )
  }

  const hd = targetB.assertions.hotDisable
  if (
    !hd ||
    hd.residue?.rootShellCount !== 0 ||
    hd.residue?.apsisStyleCount !== 0 ||
    hd.residue?.apsisThemeAttr !== null ||
    hd.avatarBeforeStatus !== 200 ||
    hd.avatarBeforeHeaders?.nosniff !== 'nosniff' ||
    hd.avatarBeforeHeaders?.csp !== "default-src 'none'" ||
    hd.avatarAfterStatus !== 404 ||
    (hd.pageErrorsCount ?? 1) !== 0 ||
    (hd.teardownErrorsCount ?? 1) !== 0
  ) {
    failures.push(`Live host hot-disable audit failed: ${JSON.stringify(hd)}`)
  }

  if (failures.length > 0) {
    console.error('[capture-batch5] FAILED assertions:', failures)
    process.exit(1)
  }
  const totalShots = targetA.screenshots.length + targetB.screenshots.length
  console.log(`[capture-batch5] ALL ${totalShots} SCREENSHOTS AND ASSERTIONS PASSED!`)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
