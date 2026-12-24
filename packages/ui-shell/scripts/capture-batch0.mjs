#!/usr/bin/env node
/**
 * Phase 4 Batch 0 visual verification capture script (brief §6).
 *
 * Captures:
 *   - Target A (Dev-only Showcase, zero backend): 9 dpr-1 PNGs + 3 .webm motion recordings
 *   - Target B (Live isolated Apsis Host with seeded workspace & session): 9 dpr-1 PNGs
 *
 * Output directory: `D:\workspace\agy_workspace\Apsis\collab\design\snaps\batch-0\`
 */

import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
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
const OUTPUT_DIR = resolve(APSIS_ROOT, 'collab', 'design', 'snaps', 'batch-0')
const SHOWCASE_CONFIG = resolve(PACKAGE_ROOT, 'showcase', 'vite.config.ts')
const PREPARE_FONTS_SCRIPT = resolve(PACKAGE_ROOT, 'scripts', 'prepare-fonts.mjs')
const HOST_APP_DIR = resolve(REPO_ROOT, 'apps', 'host')

function resolveChromiumExecutable() {
  const defaultPath = chromium.executablePath()
  if (defaultPath && existsSync(defaultPath)) {
    return defaultPath
  }

  // Fallback 1: scan local Playwright browser cache for any installed Chromium build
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
        join(cacheDir, entry.name, 'chrome-linux', 'chrome'),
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

  // Fallback 2: system Chrome / Edge on Windows
  const systemCandidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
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

async function waitForSettle(page, delayMs = 150) {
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
    console.log('[capture-batch0] Preparing offline fonts...')
    execFileSync(process.execPath, [PREPARE_FONTS_SCRIPT], { stdio: 'inherit' })
  }
}

async function captureShowcase(browser, captured) {
  console.log('[capture-batch0] Starting dev-only Showcase Vite server...')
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
  console.log(`[capture-batch0] Showcase serving at ${baseUrl}`)

  const showcaseShots = [
    { file: 'rightbar-docked-2560x1440.png', state: 'rightbar-docked', width: 2560, height: 1440 },
    { file: 'rightbar-collapsed-1360x828.png', state: 'rightbar-collapsed', width: 1360, height: 828 },
    { file: 'rightbar-collapsed-2560x1440.png', state: 'rightbar-collapsed', width: 2560, height: 1440 },
    { file: 'rightbar-float-1360x828.png', state: 'rightbar-float', width: 1360, height: 828 },
    { file: 'sidebar-collapsed-1360x828.png', state: 'sidebar-collapsed', width: 1360, height: 828 },
    { file: 'sidebar-collapsed-2560x1440.png', state: 'sidebar-collapsed', width: 2560, height: 1440 },
    { file: 'sidebar-drawer-720x800.png', state: 'sidebar-drawer', width: 720, height: 800 },
    { file: 'slot-error-1360x828.png', state: 'slot-error', width: 1360, height: 828 },
    { file: 'shell-error-1360x828.png', state: 'shell-error', width: 1360, height: 828 },
  ]

  const videoTmpDir = mkdtempSync(join(tmpdir(), 'apsis-batch0-video-'))
  try {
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
        if (res.status() >= 400) {
          errors.push(`HTTP ${res.status()} ${res.url()}`)
        }
      })
      page.on('console', msg => {
        if (msg.type() === 'error') errors.push(msg.text())
      })

      const url = `${baseUrl}?state=${shot.state}&theme=nord&hud=0&animate=0`
      await page.goto(url, { waitUntil: 'networkidle' })
      await waitForSettle(page, 220)

      const outPath = join(OUTPUT_DIR, shot.file)
      await page.screenshot({ path: outPath, type: 'png' })
      await context.close()

      if (errors.length > 0) {
        throw new Error(`Showcase shot ${shot.file} emitted console/page errors: ${errors.join(' | ')}`)
      }
      const dims = readPngDimensions(outPath)
      const size = statSync(outPath).size
      captured.push({ file: shot.file, kind: 'png', size, dims, target: 'showcase' })
      console.log(`[capture-batch0]   PNG  ${shot.file} (${dims?.width}x${dims?.height}, ${(size / 1024).toFixed(1)} KB)`)
    }

    // 3 motion recordings (.webm): wait for settled first paint and trim pre-paint white frames (V10)
    const motions = [
      {
        file: 'motion-rightbar-docked-2560x1440.webm',
        width: 2560,
        height: 1440,
        initialState: 'rightbar-collapsed',
        run: async (page) => {
          await page.waitForTimeout(350)
          await page.evaluate(() => window.__showcaseControls?.setRightbarShown(true))
          await page.waitForTimeout(900)
          await page.evaluate(() => window.__showcaseControls?.setRightbarShown(false))
          await page.waitForTimeout(900)
        },
      },
      {
        file: 'motion-rightbar-float-1360x828.webm',
        width: 1360,
        height: 828,
        initialState: 'rightbar-collapsed',
        run: async (page) => {
          await page.waitForTimeout(350)
          await page.evaluate(() => window.__showcaseControls?.setRightbarShown(true))
          await page.waitForTimeout(900)
          await page.evaluate(() => window.__showcaseControls?.setRightbarShown(false))
          await page.waitForTimeout(750)
        },
      },
      {
        file: 'motion-sidebar-toggle-1360x828.webm',
        width: 1360,
        height: 828,
        initialState: 'rightbar-collapsed',
        run: async (page) => {
          await page.waitForTimeout(350)
          await page.evaluate(() => window.__showcaseControls?.setSidebarCollapsed(true))
          await page.waitForTimeout(900)
          await page.evaluate(() => window.__showcaseControls?.setSidebarCollapsed(false))
          await page.waitForTimeout(900)
        },
      },
    ]

    for (const motion of motions) {
      const subDir = join(videoTmpDir, motion.file.replace(/\.webm$/, ''))
      mkdirSync(subDir, { recursive: true })
      const context = await browser.newContext({
        viewport: { width: motion.width, height: motion.height },
        deviceScaleFactor: 1,
        locale: 'zh-CN',
        colorScheme: 'dark',
        recordVideo: {
          dir: subDir,
          size: { width: motion.width, height: motion.height },
        },
      })
      const recordOriginMs = Date.now()
      const page = await context.newPage()
      const video = page.video()
      const url = `${baseUrl}?state=${motion.initialState}&theme=nord&hud=0&animate=1`
      await page.goto(url, { waitUntil: 'networkidle' })
      // Wait for fonts + 2 rAFs + initial VP8 stabilization so frame 0 after trim is a clean dark paint.
      await waitForSettle(page, 700)
      const trimStartSec = Math.max(0, (Date.now() - recordOriginMs) / 1000)
      await motion.run(page)
      await context.close()

      const rawPath = join(subDir, 'raw.webm')
      const outPath = join(OUTPUT_DIR, motion.file)
      await video.saveAs(rawPath)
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
          '10',
          '-b:v',
          '4M',
          '-an',
          outPath,
        ],
        { stdio: 'pipe' },
      )
      const size = statSync(outPath).size
      captured.push({
        file: motion.file,
        kind: 'webm',
        size,
        dims: { width: motion.width, height: motion.height },
        target: 'showcase',
      })
      console.log(
        `[capture-batch0]   WEBM ${motion.file} (${motion.width}x${motion.height}, trimmed ${trimStartSec.toFixed(2)}s, ${(size / 1024).toFixed(1)} KB)`,
      )
    }
  } finally {
    await server.close()
    await removeDirWithRetry(videoTmpDir)
  }
}

function createSampleWorkspace(baseDir) {
  const wsDir = join(baseDir, 'apsis-demo-workspace')
  mkdirSync(join(wsDir, 'src'), { recursive: true })

  writeFileSync(
    join(wsDir, 'README.md'),
    [
      '# Apsis · 星回 — Phase 4 Batch 0',
      '',
      '窗外远景 + 晶面玻璃外壳 + 完整 `--dsw-*` 主题接管。',
      '',
      '- 默认主题：`Nord (#2E3440)`，支持无刷新切换到 `Graphite` 等十套主题',
      '- 离线字体：`Inter` + `Noto Sans SC` + `JetBrains Mono`（SIL OFL 1.1）',
      '- 原子热切：`/api/apsis/ui-mode` 单次切换 `ui-layout` 与 `apsis-ui-shell`，零残留停用',
      '',
    ].join('\n'),
    'utf8',
  )

  writeFileSync(
    join(wsDir, 'src', 'theme-tokens.ts'),
    [
      '/**',
      ' * Apsis Phase 4 Batch 0 — Theme override bridge preview.',
      ' */',
      'export interface ApsisThemeBridge {',
      '  readonly themeId: "nord" | "graphite" | "blue-hour"',
      '  readonly canvasToken: "--apsis-canvas"',
      '  readonly warmAccentToken: "--apsis-warm"',
      '}',
      '',
      'export const DEFAULT_BRIDGE: ApsisThemeBridge = {',
      '  themeId: "nord",',
      '  canvasToken: "--apsis-canvas",',
      '  warmAccentToken: "--apsis-warm",',
      '}',
      '',
      'export function resolveSurfaceLayer(mode: "docked" | "float" | "fullscreen"): number {',
      '  if (mode === "docked") return 10',
      '  return 21 // sits cleanly above --apsis-z-panel-float (20)',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )

  writeFileSync(
    join(wsDir, 'src', 'shell-layout.ts'),
    [
      'export const PANEL_BREAKPOINT = 1600',
      'export const DRAWER_BREAKPOINT = 768',
      '',
      'export function resolveRightbarMode(appWidth: number, open: boolean, fullscreen: boolean) {',
      '  if (!open) return "collapsed"',
      '  if (fullscreen || appWidth < DRAWER_BREAKPOINT) return "fullscreen"',
      '  return appWidth >= PANEL_BREAKPOINT ? "docked" : "float"',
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

async function startSeededLiveHost(tmpRoot, takeoverPatchPath, sampleWorkspaceDir) {
  const tsxCli = resolveTsxCli()
  const runnerScript = join(tmpRoot, 'live-host-runner.mts')

  writeFileSync(
    runnerScript,
    `
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const hostIndexUrl = pathToFileURL(process.env.APSIS_HOST_SRC_INDEX!).href
const { bootApsisHost } = await import(hostIndexUrl)

const patchPath = process.env.APSIS_TAKEOVER_PATCH!
const sampleWorkspaceDir = process.env.APSIS_SAMPLE_WORKSPACE!

const host = await bootApsisHost({
  mode: 'clean',
  port: 0,
  openBrowser: false,
  patchFiles: [patchPath],
})

try {
  const ctx = host.ctx as any
  const workspaceRegistry = ctx.get('workspaceRegistry')
  const sessionController = ctx.get('sessionController')
  const sessions = ctx.get('sessions')
  const sessionTitle = ctx.get('sessionTitle')

  if (!workspaceRegistry || !sessionController || !sessions) {
    throw new Error('Required Host services (workspaceRegistry/sessionController/sessions) not ready')
  }

  const workspace = await workspaceRegistry.create(sampleWorkspaceDir, 'Apsis · 视觉验收')

  const primary = await sessionController.create({ workspaceId: workspace.id })
  const session = sessions.get(primary.sessionId)
  if (!session) {
    throw new Error(\`Created session \${primary.sessionId} not found in live SessionStore\`)
  }

  const targetFilePath = join(sampleWorkspaceDir, 'src', 'theme-tokens.ts')
  const callId = \`call_\${randomUUID().replace(/-/g, '').slice(0, 12)}\`
  const toolArgs = JSON.stringify({ path: targetFilePath, offset: 1, limit: 24 })
  const toolOutput = [
    \`File: \${targetFilePath}\`,
    '1: export interface ApsisThemeBridge {',
    '2:   readonly themeId: "nord" | "graphite" | "blue-hour"',
    '3:   readonly canvasToken: "--apsis-canvas"',
    '4:   readonly warmAccentToken: "--apsis-warm"',
    '5: }',
    '6: export function resolveSurfaceLayer(mode: "docked" | "float" | "fullscreen"): number {',
    '7:   return mode === "docked" ? 10 : 21',
    '8: }',
  ].join('\\n')

  const assistantMarkdown = [
    '## 第 0 批主题与外壳自检结论',
    '',
    '已核对 \`src/theme-tokens.ts\` 与 \`--dsw-*\` 接管映射，核心视觉约束就位：',
    '',
    '- **远景与晶面玻璃**：\`.far\` 六层静态光斑正常透出，\`.side.glass\` / \`.panel.glass\` 启用 \`backdrop-filter\`。',
    '- **主题零残留**：\`overrideTokens(\\'apsis-ui-shell\\')\` 接管 450 项 \`--dsw-*\`，热停用后原生浅色与字号原样恢复。',
    '',
    '\`\`\`typescript',
    'export function applyApsisTheme(theme: "nord" | "graphite"): void {',
    '  document.documentElement.setAttribute("data-apsis-theme", theme)',
    '  const canvas = getComputedStyle(document.documentElement)',
    '    .getPropertyValue("--apsis-canvas").trim()',
    '  console.info("[apsis-ui-shell] active canvas:", canvas)',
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
          text: '请帮我核对一下 Apsis Phase 4 Batch 0 的 theme-tokens.ts 与 --dsw-* 主题接管映射，确认晶面玻璃、暖点对比度和浮出右栏层级没有问题。',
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
          {
            type: 'text',
            text: '我先读一下工作区里的 \`src/theme-tokens.ts\`，确认层级常量和令牌命名。',
          },
          {
            type: 'tool-call',
            id: callId,
            name: 'read_file',
            arguments: toolArgs,
          },
        ],
      },
      stream: [],
    },
    { surfaceOp: 'append' },
  )
  session.append('tool/call', {
    turn: 1,
    step: 1,
    callId,
    name: 'read_file',
    arguments: toolArgs,
  })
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
    sessionTitle.rename(session, '第 0 批外壳与令牌映射验证')
  }
  await sessions.flush(session)

  const secondary = await sessionController.create({ workspaceId: workspace.id })
  const session2 = sessions.get(secondary.sessionId)
  if (session2) {
    session2.append('turn/start', { turn: 1 })
    session2.append('step/start', { turn: 1, step: 1 })
    session2.append(
      'user/message',
      {
        id: randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '整理离线字体 Inter / Noto Sans SC / JetBrains Mono 的 OFL 许可清单。' }],
      },
      { surfaceOp: 'append' },
    )
    session2.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: {
          id: randomUUID(),
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
          content: [{ type: 'text', text: '已完成三套字体的 400/500/600 字重切片打包与 \`THIRD_PARTY_NOTICES.md\` 第 4 节归档。' }],
        },
        stream: [],
      },
      { surfaceOp: 'append' },
    )
    session2.append('step/end', { turn: 1, step: 1 })
    session2.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    if (sessionTitle) {
      sessionTitle.rename(session2, '离线字体打包与 OFL 许可核对')
    }
    await sessions.flush(session2)
  }

  process.stdout.write(
    '__APSIS_LIVE_READY__' +
      JSON.stringify({
        entryUrl: host.entryUrl,
        primarySessionId: primary.sessionId,
        secondarySessionId: secondary.sessionId,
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

  const child = spawn(process.execPath, [tsxCli, runnerScript], {
    cwd: HOST_APP_DIR,
    env: {
      ...process.env,
      // Satisfies first-run model readiness in isolated clean DSH_HOME without making any LLM requests.
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY || 'sk-apsis-showcase-offline-dummy',
      APSIS_HOST_SRC_INDEX: join(HOST_APP_DIR, 'src', 'index.ts'),
      APSIS_TAKEOVER_PATCH: takeoverPatchPath,
      APSIS_SAMPLE_WORKSPACE: sampleWorkspaceDir,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')

  const readyInfo = await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      rejectReady(new Error(`Timed out waiting for live Host boot.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`))
    }, 60_000)

    child.stdout.on('data', (chunk) => {
      stdout += chunk
      const marker = '__APSIS_LIVE_READY__'
      const idx = stdout.indexOf(marker)
      if (idx !== -1) {
        const line = stdout.slice(idx + marker.length).split(/\r?\n/)[0]
        if (line) {
          clearTimeout(timer)
          try {
            resolveReady(JSON.parse(line))
          } catch (err) {
            rejectReady(err)
          }
        }
      }
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      rejectReady(err)
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      rejectReady(
        new Error(`Live Host exited before ready (code=${code}).\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`),
      )
    })
  })

  const stop = async () => {
    await new Promise((resolveExit) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
        resolveExit()
      }, 10_000)
      child.once('exit', () => {
        clearTimeout(killTimer)
        resolveExit()
      })
      try {
        child.stdin.end()
      } catch {
        child.kill()
      }
    })
  }

  return { ...readyInfo, stop }
}

async function captureLiveHost(browser, captured) {
  console.log('[capture-batch0] Booting isolated Apsis Host (mode: clean, Apsis UI enabled)...')
  const tmpRoot = mkdtempSync(join(tmpdir(), 'apsis-batch0-live-'))
  const takeoverPatchPath = join(tmpRoot, 'enable-ui-shell.patch.yml')
  writeFileSync(
    takeoverPatchPath,
    [
      '- id: ui-layout',
      '  disabled: true',
      '- id: apsis-ui-shell',
      '  disabled: false',
      '',
    ].join('\n'),
    'utf8',
  )

  const sampleWorkspaceDir = createSampleWorkspace(tmpRoot)
  const host = await startSeededLiveHost(tmpRoot, takeoverPatchPath, sampleWorkspaceDir)

  try {
    const { primarySessionId, secondarySessionId } = host
    console.log(`[capture-batch0] Seeded sessions: primary=${primarySessionId}, secondary=${secondarySessionId}`)
    // Give SQLite session-query index a brief moment to ingest flushed events
    await sleep(400)

    const context = await browser.newContext({
      viewport: { width: 1360, height: 828 },
      deviceScaleFactor: 1,
      locale: 'zh-CN',
      colorScheme: 'dark',
      permissions: ['clipboard-read', 'clipboard-write'],
    })
    const page = await context.newPage()
    const consoleErrors = []
    page.on('pageerror', err => consoleErrors.push(String(err)))
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })

    await page.goto(host.entryUrl, { waitUntil: 'networkidle' })
    await page.waitForSelector('[data-apsis-root-shell="active"]', { timeout: 20_000 })
    await page.waitForSelector('[data-apsis-slot="sidebar"] button, [data-apsis-slot="sidebar"] a', { timeout: 15_000 })
    await waitForSettle(page, 600)

    // Dismiss any async first-run welcome / sign-in modal in a clean DSH_HOME before clicking sidebar
    const dismissBlockingModals = async () => {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const openDialog = page.locator('[role="dialog"], [aria-modal="true"]').first()
        const pres = page.locator('div[role="presentation"]').first()
        const hasDialog = await openDialog.isVisible().catch(() => false)
        const hasPres = await pres.isVisible().catch(() => false)
        if (!hasDialog && !hasPres) {
          break
        }
        const container = hasDialog ? openDialog : pres
        const closeBtn = container
          .locator(
            'button:not([disabled])[aria-label*="关闭" i], button:not([disabled])[aria-label*="Close" i], button:not([disabled]):has-text("跳过"), button:not([disabled]):has-text("稍后"), button:not([disabled]):has-text("取消"), button:not([disabled]):has-text("知道了"), button:not([disabled]):has-text("同意"), button:not([disabled]):has-text("继续"), button:not([disabled]):has-text("Skip"), button:not([disabled]):has-text("Later"), button:not([disabled]):has-text("Cancel"), button:not([disabled]):has-text("Got it"), button:not([disabled]):has-text("Continue")',
          )
          .first()
        if (await closeBtn.isVisible().catch(() => false)) {
          await closeBtn.click({ timeout: 2500 }).catch(() => {})
          await waitForSettle(page, 500)
        } else {
          await page.keyboard.press('Escape')
          await waitForSettle(page, 350)
        }
      }
    }

    // Give async account/onboarding streams a short window to mount their first-run modal, then dismiss it
    await page.locator('div[role="presentation"], [role="dialog"], [aria-modal="true"]').first().waitFor({ state: 'visible', timeout: 2500 }).catch(() => {})
    await dismissBlockingModals()

    // Expand workspace group if collapsed, then open our primary seeded session in the sidebar
    const sidebarSlot = page.locator('[data-apsis-slot="sidebar"]')
    const primarySessionLocator = sidebarSlot
      .getByText('第 0 批外壳与令牌映射验证', { exact: false })
      .first()
    if (!(await primarySessionLocator.isVisible().catch(() => false))) {
      const wsHeader = sidebarSlot.getByText('Apsis · 视觉验收', { exact: false }).first()
      if (await wsHeader.isVisible().catch(() => false)) {
        await dismissBlockingModals()
        await wsHeader.click()
        await waitForSettle(page, 300)
      }
    }
    try {
      await primarySessionLocator.waitFor({ state: 'visible', timeout: 15_000 })
    } catch (err) {
      const sidebarText = await sidebarSlot.innerText().catch(() => '(unreadable)')
      const bodyText = await page.locator('body').innerText().catch(() => '(unreadable)')
      console.error('[capture-batch0] Sidebar innerText:\n' + sidebarText)
      console.error('[capture-batch0] Body innerText:\n' + bodyText.slice(0, 1200))
      console.error('[capture-batch0] Console errors:', consoleErrors)
      throw err
    }
    await dismissBlockingModals()
    await primarySessionLocator.click()

    // Wait for our Markdown heading & fenced code block to render in main
    await page.locator('[data-apsis-slot="main"]').getByText('第 0 批主题与外壳自检结论').waitFor({ state: 'visible', timeout: 15_000 })
    await page.locator('[data-apsis-slot="main"] pre code').first().waitFor({ state: 'visible', timeout: 10_000 })
    await waitForSettle(page, 450)

    // Verify live visual invariants: transparent conversation root, top scroll fade mask, and active glass backdrop-filter
    const liveVisualCheck = await page.evaluate(() => {
      const convRoot = document.querySelector('[data-apsis-slot="main"] [data-phase]')
      const convScroll = document.querySelector('[data-apsis-slot="main"] [data-conversation-scroll]')
      const sideGlass = document.querySelector('[data-apsis-slot="sidebar"]')
      const scrollStyle = convScroll ? getComputedStyle(convScroll) : null
      return {
        convRootBg: convRoot ? getComputedStyle(convRoot).backgroundColor : null,
        convScrollMaskImage: scrollStyle ? (scrollStyle.maskImage || scrollStyle.webkitMaskImage || null) : null,
        sideBackdropFilter: sideGlass ? getComputedStyle(sideGlass).backdropFilter : null,
      }
    })
    console.log('[capture-batch0] Live visual invariants:', JSON.stringify(liveVisualCheck))

    const takeLiveShot = async (fileName, extraDelayMs = 200) => {
      await waitForSettle(page, extraDelayMs)
      const outPath = join(OUTPUT_DIR, fileName)
      await page.screenshot({ path: outPath, type: 'png' })
      const dims = readPngDimensions(outPath)
      const size = statSync(outPath).size
      captured.push({ file: fileName, kind: 'png', size, dims, target: 'live-host' })
      console.log(`[capture-batch0]   PNG  ${fileName} (${dims?.width}x${dims?.height}, ${(size / 1024).toFixed(1)} KB)`)
    }

    // 1. Live conversation with User prompt, tool-call row, Markdown, and code block
    await takeLiveShot('native-conversation-1360x828.png', 250)

    // 2. Graphite theme propagation on the live conversation
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-apsis-theme', 'graphite')
    })
    await takeLiveShot('theme-graphite-1360x828.png', 350)
    // Restore default Nord theme
    await page.evaluate(() => {
      document.documentElement.removeAttribute('data-apsis-theme')
    })
    await waitForSettle(page, 250)

    // 3. Rightbar fullscreen (open rightbar -> open Files -> open theme-tokens.ts -> toggle fullscreen)
    const expandRightbarBtn = page.locator('button[data-sidebar-right-expand]').first()
    await expandRightbarBtn.waitFor({ state: 'visible', timeout: 10_000 })
    await expandRightbarBtn.click()
    await page.waitForSelector('[data-sidebar-right-open]', { timeout: 10_000 })
    await waitForSettle(page, 500)

    // Click Files guide card inside rightbar (zh: 文件 / en: Files) if guide tab is shown
    const rightbarArea = page.locator('[data-apsis-slot="rightbar"]')
    const filesCard = rightbarArea.locator('button', { hasText: /文件|Files/i }).first()
    if (await filesCard.isVisible().catch(() => false)) {
      await filesCard.click()
      await waitForSettle(page, 500)
    }

    // Open `src` -> `theme-tokens.ts` or `README.md` in the Files tree
    const srcFolder = rightbarArea.getByText('src', { exact: true }).first()
    if (await srcFolder.isVisible().catch(() => false)) {
      await srcFolder.click()
      await waitForSettle(page, 350)
    }
    const tokenFileRow = rightbarArea.getByText('theme-tokens.ts', { exact: false }).first()
    const readmeRow = rightbarArea.getByText('README.md', { exact: false }).first()
    if (await tokenFileRow.isVisible().catch(() => false)) {
      await tokenFileRow.click()
      await waitForSettle(page, 500)
    } else if (await readmeRow.isVisible().catch(() => false)) {
      await readmeRow.click()
      await waitForSettle(page, 500)
    }

    // Toggle fullscreen mode in rightbar chrome
    const fullscreenBtn = rightbarArea.locator('button[data-sidebar-right-mode="fullscreen"]').first()
    await fullscreenBtn.waitFor({ state: 'visible', timeout: 10_000 })
    await fullscreenBtn.click()
    await page.waitForSelector('[data-apsis-rightbar-mode="fullscreen"]', { timeout: 10_000 })
    await waitForSettle(page, 350)
    const fsCheck = await page.evaluate(() => {
      const backdrop = document.querySelector('[data-apsis-rightbar-backdrop]')
      const main = document.querySelector('[data-apsis-slot="main"]')
      return {
        backdropFilter: backdrop ? getComputedStyle(backdrop).backdropFilter : null,
        mainVisibility: main ? getComputedStyle(main).visibility : null,
      }
    })
    console.log('[capture-batch0] Fullscreen visual invariants:', JSON.stringify(fsCheck))
    await takeLiveShot('rightbar-fullscreen-1360x828.png', 200)

    // 4. Rightbar fullscreen at 2560x1440
    await page.setViewportSize({ width: 2560, height: 1440 })
    await takeLiveShot('rightbar-fullscreen-2560x1440.png', 450)

    // Exit fullscreen and collapse rightbar, restore 1360x828
    await page.setViewportSize({ width: 1360, height: 828 })
    await waitForSettle(page, 250)
    const exitFsBtn = rightbarArea.locator('button[data-sidebar-right-mode="push"]').first()
    if (await exitFsBtn.isVisible().catch(() => false)) {
      await exitFsBtn.click()
      await waitForSettle(page, 300)
    }
    const collapseRightbarBtn = rightbarArea.locator('button[data-sidebar-right-toggle]').first()
    if (await collapseRightbarBtn.isVisible().catch(() => false)) {
      await collapseRightbarBtn.click()
      await waitForSettle(page, 400)
    }

    // 5. Native popup menu (right-click our primary session row in sidebar)
    await primarySessionLocator.click({ button: 'right' })
    const popupMenu = page.locator('[role="menu"]').first()
    await popupMenu.waitFor({ state: 'visible', timeout: 8_000 })
    await takeLiveShot('native-menu-1360x828.png', 200)

    // 6. Native Dialog (click "重命名" / "Rename" from the open session menu!)
    const renameMenuItem = popupMenu.locator('[role="menuitem"]', { hasText: /重命名|Rename/i }).first()
    if (await renameMenuItem.isVisible().catch(() => false)) {
      await renameMenuItem.click()
    } else {
      await page.keyboard.press('Escape')
      await page.keyboard.press('Control+/')
    }
    const dialog = page.locator('[role="dialog"][aria-modal="true"], [role="dialog"]').first()
    await dialog.waitFor({ state: 'visible', timeout: 8_000 })
    await takeLiveShot('native-dialog-1360x828.png', 250)
    await page.keyboard.press('Escape')
    await waitForSettle(page, 250)

    // 7. Native Settings page (open via sidebar footer "更多" menu -> "设置", or fallback Ctrl+,)
    const directSettingsBtn = page
      .locator('[data-apsis-slot="sidebar"] button', { hasText: /设置|Settings/i })
      .last()
    if (await directSettingsBtn.isVisible().catch(() => false)) {
      await directSettingsBtn.click()
    } else {
      const footerMoreBtn = page
        .locator('[data-apsis-slot="sidebar"] button', { hasText: /更多|More/i })
        .last()
      if (await footerMoreBtn.isVisible().catch(() => false)) {
        await footerMoreBtn.click()
        const footerMenu = page.locator('[role="menu"]').first()
        await footerMenu.waitFor({ state: 'visible', timeout: 5_000 })
        const settingsMenuItem = footerMenu
          .locator('[role="menuitem"]', { hasText: /设置|Settings/i })
          .first()
        if (await settingsMenuItem.isVisible().catch(() => false)) {
          await settingsMenuItem.click()
        } else {
          await page.keyboard.press('Escape')
          await page.keyboard.press('Control+,')
        }
      } else {
        await page.keyboard.press('Control+,')
      }
    }
    await page.locator('[data-shortcut-modal="settings"], [role="dialog"][aria-modal="true"]').first().waitFor({ state: 'visible', timeout: 10_000 })
    await takeLiveShot('native-settings-1360x828.png', 350)
    await page.keyboard.press('Escape')
    await waitForSettle(page, 300)

    // Ensure primary session is visible so Spotlight sits over the conversation screen
    if (!(await page.locator('[data-apsis-slot="main"]').getByText('第 0 批主题与外壳自检结论').isVisible().catch(() => false))) {
      await primarySessionLocator.click()
      await waitForSettle(page, 300)
    }

    // 8. Optional dsh-spotlight dialog capture (skipped when dsh-spotlight is not installed)
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('dsh:spotlight:open'))
    })
    const spotlightDialog = page.locator('.dsh-spotlight-dialog, .dsh-spotlight-overlay').first()
    if (await spotlightDialog.waitFor({ state: 'visible', timeout: 1_500 }).then(() => true).catch(() => false)) {
      const spotlightInput = page.locator('.dsh-spotlight-dialog input, .dsh-spotlight-overlay input').first()
      if (await spotlightInput.isVisible().catch(() => false)) {
        await spotlightInput.fill('令牌')
        await waitForSettle(page, 450)
      }
      await takeLiveShot('native-spotlight-1360x828.png', 250)
      await page.keyboard.press('Escape')
      await waitForSettle(page, 250)
    }

    // 9. Native Toast (right-click secondary session -> Archive -> native Toast!)
    const secondarySessionLocator = page.locator('[data-apsis-slot="sidebar"]')
      .getByText('离线字体打包与 OFL 许可核对', { exact: false })
      .first()
    await secondarySessionLocator.click({ button: 'right' })
    const toastMenu = page.locator('[role="menu"]').first()
    await toastMenu.waitFor({ state: 'visible', timeout: 8_000 })
    const archiveItem = toastMenu.locator('[role="menuitem"]', { hasText: /归档|Archive/i }).first()
    const copyIdItem = toastMenu.locator('[role="menuitem"]', { hasText: /复制|Copy/i }).first()
    if (await archiveItem.isVisible().catch(() => false)) {
      await archiveItem.click()
    } else if (await copyIdItem.isVisible().catch(() => false)) {
      await copyIdItem.click()
    } else {
      await page.keyboard.press('Escape')
    }
    const toastEl = page.locator('[role="status"], [data-toast], [class*="toast" i]').first()
    await toastEl.waitFor({ state: 'visible', timeout: 8_000 }).catch(() => {})
    await takeLiveShot('native-toast-1360x828.png', 200)

    await context.close()

    if (consoleErrors.length > 0) {
      console.warn(`[capture-batch0] Live host reported ${consoleErrors.length} console/page error(s):`)
      for (const err of consoleErrors) {
        console.warn(`  - ${err}`)
      }
    }
  } finally {
    await host.stop()
    await removeDirWithRetry(tmpRoot)
  }
}

async function main() {
  const args = process.argv.slice(2)
  let only = 'all'
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--only' && args[i + 1]) {
      only = args[i + 1]
      i += 1
    } else if (args[i].startsWith('--only=')) {
      only = args[i].slice('--only='.length)
    }
  }

  ensureFontsPrepared()
  mkdirSync(OUTPUT_DIR, { recursive: true })

  const executablePath = resolveChromiumExecutable()
  console.log(`[capture-batch0] Using Chromium: ${executablePath}`)
  console.log(`[capture-batch0] Output dir: ${OUTPUT_DIR}`)

  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: [
      '--enable-features=BackdropFilter',
      '--font-render-hinting=none',
    ],
  })

  const captured = []
  try {
    if (only === 'all' || only === 'showcase') {
      await captureShowcase(browser, captured)
    }
    if (only === 'all' || only === 'live') {
      await captureLiveHost(browser, captured)
    }
  } finally {
    await browser.close()
  }

  console.log(`\n[capture-batch0] Completed ${captured.length} artifact(s) in ${OUTPUT_DIR}:`)
  for (const item of captured) {
    const dimLabel = item.dims ? `${item.dims.width}x${item.dims.height}` : 'n/a'
    console.log(`  - ${item.file} (${item.kind}, ${dimLabel}, ${(item.size / 1024).toFixed(1)} KB)`)
  }
}

main().catch((error) => {
  console.error('[capture-batch0] Failed:', error)
  process.exitCode = 1
})
