/// <reference lib="dom" />
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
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

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBuf, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function createSolidPngBuffer(width = 32, height = 32, r = 136, g = 192, b = 208): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const rowLen = 1 + width * 3
  const raw = Buffer.alloc(rowLen * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowLen
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3
      raw[px] = r
      raw[px + 1] = g
      raw[px + 2] = b
    }
  }
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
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

interface PluginManagerLike {
  listPlugins(): Promise<Array<{ entryId?: string; patchId?: string; moduleName?: string }>>
  setPluginEnabled(entryId: string, enabled: boolean): Promise<unknown>
}

describe('Phase 4 Batch 5 — Live Memory & Agent Profiles Page, Avatar Security & Hot-Disable', () => {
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
    'exercises Memory CRUD/CAS/traversal/tombstones/import/traces, Agent Profile avatars & .soul-history rollback, live UI homeGreeting, and clean hot-disable',
    async () => {
      const host = await bootApsisHost({
        mode: 'clean',
        port: 0,
        openBrowser: false,
      })

      const exportDir = mkdtempSync(join(tmpdir(), 'apsis-b5-bundle-export-'))
      try {
        const context = await browser.newContext({
          viewport: { width: 1360, height: 860 },
          deviceScaleFactor: 1,
          locale: 'zh-CN',
        })
        try {
          const page = await context.newPage()
          let inHotDisableTeardown = false
          const consoleErrors: string[] = []
          const unexpectedTeardownConsoleErrors: string[] = []
          const pageErrors: string[] = []
          page.on('console', msg => {
            if (msg.type() !== 'error') return
            const text = msg.text()
            if (!inHotDisableTeardown) {
              consoleErrors.push(text)
            } else if (
              !/(?:status of 404|\/api\/apsis\/(?:agents\/avatars|agents\/snapshot|stream)|EventSource)/i.test(
                text,
              )
            ) {
              unexpectedTeardownConsoleErrors.push(text)
            }
          })
          page.on('pageerror', err => {
            pageErrors.push(err instanceof Error ? err.message : String(err))
          })

          // Authenticate browser context against ephemeral host
          await page.goto(host.entryUrl, { waitUntil: 'domcontentloaded' })
          await page.waitForSelector(COMPOSER_SELECTOR, { timeout: 25_000 })

          const hasApsis = await page.evaluate(() =>
            Boolean(document.querySelector('[data-apsis-root-shell="active"]')),
          )
          if (!hasApsis) {
            const uiModeRes = await context.request.post(
              new URL('/api/apsis/ui-mode', host.url).toString(),
              {
                headers: { 'content-type': 'application/json' },
                data: { action: 'setUiMode', mode: 'apsis' },
              },
            )
            expect(uiModeRes.ok()).toBe(true)
          }
          await waitForApsisReady(page)

          const apiUrl = (path: string) => new URL(path, host.url).toString()
          const postMemoryAction = (payload: Record<string, unknown>) =>
            context.request.post(apiUrl('/api/apsis/memory/actions'), {
              headers: { 'content-type': 'application/json' },
              data: payload,
            })
          const postAgentAction = (payload: Record<string, unknown>) =>
            context.request.post(apiUrl('/api/apsis/agents/actions'), {
              headers: { 'content-type': 'application/json' },
              data: payload,
            })

          // -------------------------------------------------------------------
          // 1. GET /api/apsis/memory/snapshot
          // -------------------------------------------------------------------
          const snapRes = await context.request.get(apiUrl('/api/apsis/memory/snapshot'))
          expect(snapRes.status()).toBe(200)
          const snapBody = (await snapRes.json()) as {
            enabled?: unknown
            autoDreamOnIdle?: unknown
            sessionAgents?: unknown
          }
          expect(typeof snapBody.enabled).toBe('boolean')
          expect(typeof snapBody.autoDreamOnIdle).toBe('boolean')
          expect(snapBody.sessionAgents && typeof snapBody.sessionAgents === 'object').toBe(true)

          // -------------------------------------------------------------------
          // 2. POST /api/apsis/memory/actions full round-trip
          // -------------------------------------------------------------------
          const uniqueToken = 'apsis-b5-e2e-quasar-731'
          const rememberRes = await postMemoryAction({
            action: 'remember_item',
            agentId: 'default',
            category: 'facts_and_prefs',
            text: `User prefers calm nord palettes (${uniqueToken}).`,
            pinned: false,
          })
          expect(rememberRes.status()).toBe(200)
          const rememberJson = (await rememberRes.json()) as {
            ok: boolean
            result: { saved: boolean; itemId: string }
          }
          expect(rememberJson.ok).toBe(true)
          expect(rememberJson.result.saved).toBe(true)
          const createdItemId = rememberJson.result.itemId
          expect(typeof createdItemId).toBe('string')
          expect(createdItemId.length).toBeGreaterThan(0)

          const listRes = await postMemoryAction({
            action: 'list_memory_items',
            agentId: 'default',
            scope: 'agent',
            limit: 50,
          })
          expect(listRes.status()).toBe(200)
          const listJson = (await listRes.json()) as {
            ok: boolean
            result: {
              items: Array<{ itemId: string; text: string; fileMtimeMs: number }>
              total: number
            }
          }
          expect(listJson.ok).toBe(true)
          const createdItem = listJson.result.items.find(item => item.itemId === createdItemId)
          expect(createdItem).toBeDefined()
          expect(createdItem?.text).toContain(uniqueToken)
          expect(typeof createdItem?.fileMtimeMs).toBe('number')

          const searchRes = await postMemoryAction({
            action: 'search_memory',
            agentId: 'default',
            query: uniqueToken,
            bypassGreetingShortCircuit: true,
            limit: 10,
          })
          expect(searchRes.status()).toBe(200)
          const searchJson = (await searchRes.json()) as {
            ok: boolean
            result: { hits: Array<{ itemId?: string; text?: string }> }
          }
          expect(searchJson.ok).toBe(true)
          expect(
            searchJson.result.hits.some(
              hit => hit.itemId === createdItemId || (hit.text ?? '').includes(uniqueToken),
            ),
          ).toBe(true)

          // Valid CAS update succeeds
          const updateOkRes = await postMemoryAction({
            action: 'update_memory_item',
            agentId: 'default',
            scope: 'agent',
            itemId: createdItemId,
            text: `Updated calm nord palette preference (${uniqueToken}).`,
            expectedFileMtimeMs: createdItem!.fileMtimeMs,
            pinned: true,
          })
          expect(updateOkRes.status()).toBe(200)
          const updateOkJson = (await updateOkRes.json()) as { ok: boolean }
          expect(updateOkJson.ok).toBe(true)

          // Stale expectedFileMtimeMs MUST return 409 APSIS_MEMORY_CAS_CONFLICT
          const updateConflictRes = await postMemoryAction({
            action: 'update_memory_item',
            agentId: 'default',
            scope: 'agent',
            itemId: createdItemId,
            text: 'Conflicting stale update',
            expectedFileMtimeMs: 1,
          })
          expect(updateConflictRes.status()).toBe(409)
          const updateConflictJson = (await updateConflictRes.json()) as {
            ok: boolean
            code?: string
          }
          expect(updateConflictJson.ok).toBe(false)
          expect(updateConflictJson.code).toBe('APSIS_MEMORY_CAS_CONFLICT')

          // list_memory_files & read_memory_file (normal + path traversal rejection)
          const filesRes = await postMemoryAction({
            action: 'list_memory_files',
            agentId: 'default',
          })
          expect(filesRes.status()).toBe(200)
          const filesJson = (await filesRes.json()) as {
            ok: boolean
            result: { files: Array<{ relPath: string; exists: boolean }> }
          }
          expect(filesJson.ok).toBe(true)
          const existingFile = filesJson.result.files.find(f => f.exists)
          expect(existingFile).toBeDefined()

          const readOkRes = await postMemoryAction({
            action: 'read_memory_file',
            agentId: 'default',
            relPath: existingFile!.relPath,
          })
          expect(readOkRes.status()).toBe(200)
          const readOkJson = (await readOkRes.json()) as {
            ok: boolean
            result: { relPath: string; content: string }
          }
          expect(readOkJson.ok).toBe(true)
          expect(typeof readOkJson.result.content).toBe('string')

          for (const badPath of ['../../etc/passwd', '../profiles.json']) {
            const badReadRes = await postMemoryAction({
              action: 'read_memory_file',
              agentId: 'default',
              relPath: badPath,
            })
            expect([400, 403]).toContain(badReadRes.status())
          }

          // forget_item + list_tombstones
          const forgetRes = await postMemoryAction({
            action: 'forget_item',
            agentId: 'default',
            itemId: createdItemId,
            reason: 'Batch 5 E2E cleanup',
          })
          expect(forgetRes.status()).toBe(200)
          const forgetJson = (await forgetRes.json()) as {
            ok: boolean
            result: { found?: boolean; forgotten?: boolean; itemId?: string }
          }
          expect(forgetJson.ok).toBe(true)

          const tombstonesRes = await postMemoryAction({
            action: 'list_tombstones',
            agentId: 'default',
            scope: 'agent',
            limit: 20,
          })
          expect(tombstonesRes.status()).toBe(200)
          const tombstonesJson = (await tombstonesRes.json()) as {
            ok: boolean
            result: {
              entries: Array<{ itemId?: string; reason?: string; originalText?: string }>
              total: number
            }
          }
          expect(tombstonesJson.ok).toBe(true)
          expect(tombstonesJson.result.total).toBeGreaterThanOrEqual(1)
          expect(
            tombstonesJson.result.entries.some(
              entry =>
                entry.itemId === createdItemId ||
                entry.reason === 'Batch 5 E2E cleanup' ||
                (entry.originalText ?? '').includes(uniqueToken),
            ),
          ).toBe(true)

          // preview_historical_sessions + read_diagnostic_traces
          const previewRes = await postMemoryAction({
            action: 'preview_historical_sessions',
            agentId: 'default',
            limit: 5,
          })
          expect(previewRes.status()).toBe(200)
          const previewJson = (await previewRes.json()) as {
            ok: boolean
            result: {
              items: unknown[]
              hasMore: boolean
              nextCursor: string | null
            }
          }
          expect(previewJson.ok).toBe(true)
          expect(Array.isArray(previewJson.result.items)).toBe(true)
          expect(typeof previewJson.result.hasMore).toBe('boolean')

          const tracesRes = await postMemoryAction({
            action: 'read_diagnostic_traces',
            agentId: 'default',
            limit: 20,
          })
          expect(tracesRes.status()).toBe(200)
          const tracesJson = (await tracesRes.json()) as {
            ok: boolean
            result: unknown[]
          }
          expect(tracesJson.ok).toBe(true)
          expect(Array.isArray(tracesJson.result)).toBe(true)

          // -------------------------------------------------------------------
          // 3. Agent Profile CRUD, Avatar Upload Security & .soul-history Rollback
          // -------------------------------------------------------------------
          const customGreeting = 'Rainy evening greeting from E2E Nova'
          const createRes = await postAgentAction({
            action: 'create_profile',
            input: {
              agentId: 'e2e-nova',
              displayName: 'E2E Nova',
              homeGreeting: customGreeting,
              bio: 'Isolated host Batch 5 test persona.',
              defaultMode: 'chat',
            },
          })
          expect(createRes.status()).toBe(200)
          const createJson = (await createRes.json()) as {
            ok: boolean
            result: { agentId: string; homeGreeting?: string }
          }
          expect(createJson.ok).toBe(true)
          expect(createJson.result.agentId).toBe('e2e-nova')
          expect(createJson.result.homeGreeting).toBe(customGreeting)

          // Valid PNG avatar upload succeeds -> 200
          const pngBuf = createSolidPngBuffer(32, 32, 136, 192, 208)
          const pngUploadRes = await context.request.post(apiUrl('/api/apsis/agents/avatars'), {
            headers: { 'content-type': 'application/json' },
            data: {
              agentId: 'e2e-nova',
              mimeType: 'image/png',
              dataBase64: pngBuf.toString('base64'),
            },
          })
          expect(pngUploadRes.status()).toBe(200)
          const pngUploadJson = (await pngUploadRes.json()) as {
            ok: boolean
            result: { avatar: string }
          }
          expect(pngUploadJson.ok).toBe(true)
          const avatarUrl = pngUploadJson.result.avatar
          expect(avatarUrl).toMatch(/^\/api\/apsis\/agents\/avatars\/e2e-nova\//)

          // SVG avatar upload MUST be rejected -> 400
          const svgUploadRes = await context.request.post(apiUrl('/api/apsis/agents/avatars'), {
            headers: { 'content-type': 'application/json' },
            data: {
              agentId: 'e2e-nova',
              mimeType: 'image/svg+xml',
              dataBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString(
                'base64',
              ),
            },
          })
          expect(svgUploadRes.status()).toBe(400)

          // GET uploaded avatar -> 200 with strict nosniff + sandbox CSP headers
          const avatarGetBefore = await context.request.get(apiUrl(avatarUrl))
          expect(avatarGetBefore.status()).toBe(200)
          const headersBefore = avatarGetBefore.headers()
          expect(headersBefore['x-content-type-options']).toBe('nosniff')
          expect(headersBefore['content-security-policy']).toBe("default-src 'none'")
          const avatarBytes = await avatarGetBefore.body()
          expect(avatarBytes.subarray(0, 8).equals(pngBuf.subarray(0, 8))).toBe(true)

          // Write managed SOUL.md twice -> inspect .soul-history -> rollback to v1
          const soulV1 = '# E2E Nova Persona v1\n\nCalm, concise, exact.'
          const soulV2 = '# E2E Nova Persona v2\n\nUpdated revision for rollback verification.'

          const writeV1Res = await postAgentAction({
            action: 'write_managed_persona',
            agentId: 'e2e-nova',
            content: soulV1,
          })
          expect(writeV1Res.status()).toBe(200)

          const writeV2Res = await postAgentAction({
            action: 'write_managed_persona',
            agentId: 'e2e-nova',
            content: soulV2,
          })
          expect(writeV2Res.status()).toBe(200)

          const versionsRes = await postAgentAction({
            action: 'list_persona_versions',
            agentId: 'e2e-nova',
          })
          expect(versionsRes.status()).toBe(200)
          const versionsJson = (await versionsRes.json()) as {
            ok: boolean
            result: Array<{ versionId: string; charCount: number; preview: string }>
          }
          expect(versionsJson.ok).toBe(true)
          expect(versionsJson.result.length).toBeGreaterThanOrEqual(1)

          const targetVersionId = versionsJson.result[0]!.versionId
          const getVerRes = await postAgentAction({
            action: 'get_persona_version',
            agentId: 'e2e-nova',
            versionId: targetVersionId,
          })
          expect(getVerRes.status()).toBe(200)
          const getVerJson = (await getVerRes.json()) as {
            ok: boolean
            result: { content: string }
          }
          expect(getVerJson.ok).toBe(true)
          expect(getVerJson.result.content).toBe(soulV1)

          const rollbackRes = await postAgentAction({
            action: 'rollback_persona_version',
            agentId: 'e2e-nova',
            versionId: targetVersionId,
          })
          expect(rollbackRes.status()).toBe(200)

          const profileAfterRollbackRes = await postAgentAction({
            action: 'get_profile',
            agentId: 'e2e-nova',
            includePersonaContent: true,
          })
          expect(profileAfterRollbackRes.status()).toBe(200)
          const profileAfterRollbackJson = (await profileAfterRollbackRes.json()) as {
            ok: boolean
            result: { personaContent?: string }
          }
          expect(profileAfterRollbackJson.ok).toBe(true)
          expect(profileAfterRollbackJson.result.personaContent).toBe(soulV1)

          // -------------------------------------------------------------------
          // 4. Live UI: reload to hydrate out-of-band mutations, open Memory Page
          //    via left rail, verify e2e-nova avatar & Rain Window Home `homeGreeting`
          // -------------------------------------------------------------------
          const setActiveRes = await postAgentAction({
            action: 'set_active_agent',
            agentId: 'e2e-nova',
          })
          expect(setActiveRes.status()).toBe(200)

          // Seed one stored memory for `e2e-nova` so the Memories tab is non-empty and renders its search toolbar
          const seedNovaMemRes = await postMemoryAction({
            action: 'remember_item',
            agentId: 'e2e-nova',
            category: 'facts_and_prefs',
            text: 'E2E Nova prefers calm Nordic contrast and crisp typography.',
            pinned: false,
          })
          expect(seedNovaMemRes.status()).toBe(200)

          await page.reload({ waitUntil: 'domcontentloaded' })
          await waitForApsisReady(page)

          await page.locator('[data-apsis-rail-id="memory"]').first().click()
          await page.waitForFunction(
            () =>
              document.querySelector('[data-apsis-root-shell="active"]')?.getAttribute(
                'data-apsis-posture',
              ) === 'page' && document.querySelector('[data-apsis-memory-page="true"]') !== null,
            undefined,
            { timeout: 12_000 },
          )

          // Default entry tab is Profile & Identity (`agent-profile-tab`)
          await page.locator('[data-testid="agent-profile-tab"]').waitFor({
            state: 'visible',
            timeout: 12_000,
          })

          // Switch to Memories tab and verify search input (>120px) & page shell clears left rail at 1360x860
          await page.locator('[data-testid="memory-tab-memories"]').click()
          await page.locator('[data-testid="memory-search-input"]').waitFor({
            state: 'visible',
            timeout: 12_000,
          })
          const liveLayout = await page.evaluate(() => {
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
              searchWidth: searchRect?.width ?? 0,
              railRight: railRect?.right ?? null,
              shellLeft: shellRect?.left ?? null,
            }
          })
          expect(liveLayout.searchWidth).toBeGreaterThan(120)
          expect(liveLayout.railRight).not.toBeNull()
          expect(liveLayout.shellLeft).not.toBeNull()
          expect(liveLayout.shellLeft!).toBeGreaterThanOrEqual(liveLayout.railRight!)

          // Switch to another partner (`default`), confirm default tab resets to Profile,
          // then select `e2e-nova` again -> defaults to Profile & renders uploaded avatar
          await page.locator('[data-testid="memory-nav-agent-default"]').click()
          await page.locator('[data-testid="agent-profile-tab"]').waitFor({
            state: 'visible',
            timeout: 12_000,
          })
          await page.locator('[data-testid="memory-nav-agent-e2e-nova"]').waitFor({
            state: 'visible',
            timeout: 12_000,
          })
          await page.locator('[data-testid="memory-nav-agent-e2e-nova"]').click()
          await page.locator('[data-testid="agent-profile-tab"]').waitFor({
            state: 'visible',
            timeout: 12_000,
          })
          await page.waitForFunction(
            () => {
              const img = document.querySelector(
                'img[data-testid="agent-profile-avatar-preview"], [data-testid="agent-profile-avatar-preview"] img',
              ) as HTMLImageElement | null
              return Boolean(img && img.complete && img.naturalWidth > 0)
            },
            undefined,
            { timeout: 12_000 },
          )

          // -------------------------------------------------------------------
          // 4b. Live UI: My Identities (User Personas CRUD + Default + Reload + Delete)
          // -------------------------------------------------------------------
          await page.locator('[data-testid="memory-nav-user-personas"]').click()
          await page.locator('[data-testid="user-personas-view"]').waitFor({
            state: 'visible',
            timeout: 12_000,
          })
          await page
            .locator('[data-testid="user-persona-empty-create-btn"], [data-testid="user-persona-create-btn"]')
            .first()
            .click()
          await page.locator('[data-testid="user-persona-name-input"]').fill('E2E Reviewer')
          await page.locator('[data-testid="user-persona-slug-input"]').fill('e2e-reviewer')
          await page
            .locator('[data-testid="user-persona-bio-input"]')
            .fill('Concise systems reviewer for E2E verification.')
          await page.locator('[data-testid="user-persona-form-submit"]').click()

          const reviewerCard = page.locator('[data-testid="user-persona-card-e2e-reviewer"]')
          await reviewerCard.waitFor({ state: 'visible', timeout: 12_000 })
          // First created identity defaults to active (`setDefaultOnCreate`); wait for it to settle,
          // then exercise clear-default -> set-default round-trip cleanly without racing the submit handler.
          await page.waitForFunction(
            () =>
              document
                .querySelector('[data-testid="user-persona-card-e2e-reviewer"]')
                ?.getAttribute('data-active') === 'true',
            undefined,
            { timeout: 12_000 },
          )
          await page.locator('[data-testid="user-persona-clear-default-btn"]').click()
          await page.waitForFunction(
            () =>
              document
                .querySelector('[data-testid="user-persona-card-e2e-reviewer"]')
                ?.getAttribute('data-active') === 'false',
            undefined,
            { timeout: 12_000 },
          )
          await page.locator('[data-testid="user-persona-set-default-e2e-reviewer"]').click()
          await page.waitForFunction(
            () =>
              document
                .querySelector('[data-testid="user-persona-card-e2e-reviewer"]')
                ?.getAttribute('data-active') === 'true',
            undefined,
            { timeout: 12_000 },
          )

          // Verify persistence across snapshot API and full browser reload
          const agentsSnapRes = await context.request.get(apiUrl('/api/apsis/agents/snapshot'))
          expect(agentsSnapRes.status()).toBe(200)
          const agentsSnapJson = (await agentsSnapRes.json()) as {
            activeUserPersonaId?: string | null
            userPersonas?: Array<{ personaId: string; displayName: string }>
          }
          expect(agentsSnapJson.activeUserPersonaId).toBe('e2e-reviewer')
          expect(agentsSnapJson.userPersonas?.some(p => p.personaId === 'e2e-reviewer')).toBe(true)

          await page.reload({ waitUntil: 'domcontentloaded' })
          await waitForApsisReady(page)
          await page.locator('[data-apsis-rail-id="memory"]').first().click()
          await page.locator('[data-apsis-memory-page="true"]').waitFor({
            state: 'visible',
            timeout: 12_000,
          })
          await page.locator('[data-testid="memory-nav-user-personas"]').click()
          await page
            .locator('[data-testid="user-persona-card-e2e-reviewer"][data-active="true"]')
            .waitFor({ state: 'visible', timeout: 12_000 })

          // Delete persona via modal confirmation and verify activeUserPersonaId clears to null
          await page.locator('[data-testid="user-persona-delete-e2e-reviewer"]').click()
          const deleteModal = page.locator('[data-testid="user-persona-delete-modal"]')
          await deleteModal.waitFor({ state: 'visible', timeout: 10_000 })
          await deleteModal.locator('button').last().click()
          await page.waitForFunction(
            () => document.querySelector('[data-testid="user-persona-card-e2e-reviewer"]') === null,
            undefined,
            { timeout: 12_000 },
          )
          const agentsAfterDeleteRes = await context.request.get(apiUrl('/api/apsis/agents/snapshot'))
          expect(agentsAfterDeleteRes.status()).toBe(200)
          const agentsAfterDeleteJson = (await agentsAfterDeleteRes.json()) as {
            activeUserPersonaId?: string | null
            userPersonas?: Array<{ personaId: string }>
          }
          expect(agentsAfterDeleteJson.activeUserPersonaId).toBeNull()
          expect(agentsAfterDeleteJson.userPersonas?.some(p => p.personaId === 'e2e-reviewer')).toBe(
            false,
          )

          // -------------------------------------------------------------------
          // 4c. Live UI: Public Memory tab + relocated Settings -> Memory (master switch & bundle export)
          // -------------------------------------------------------------------
          await page.locator('[data-testid="memory-nav-shared"]').click()
          await page.locator('[data-testid="shared-maintenance-view"]').waitFor({
            state: 'visible',
            timeout: 12_000,
          })

          // Open Settings -> Memory to exercise the master switch & Advanced Maintenance bundle export
          await page.locator('[data-apsis-rail-id="settings"]').first().click()
          await page.locator('[data-apsis-settings-nav-item="memory"]').first().click()
          await page.locator('[data-apsis-settings-section="memory"]').waitFor({
            state: 'visible',
            timeout: 12_000,
          })

          const masterSwitch = page.locator('[data-testid="settings-memory-enabled"]')
          await masterSwitch.waitFor({ state: 'visible', timeout: 10_000 })
          expect(await masterSwitch.getAttribute('aria-checked')).toBe('true')

          // Toggle master switch OFF -> verify -> toggle back ON
          await masterSwitch.click()
          await page.waitForFunction(
            () =>
              document
                .querySelector('[data-testid="settings-memory-enabled"]')
                ?.getAttribute('aria-checked') === 'false',
            undefined,
            { timeout: 12_000 },
          )
          await masterSwitch.click()
          await page.waitForFunction(
            () =>
              document
                .querySelector('[data-testid="settings-memory-enabled"]')
                ?.getAttribute('aria-checked') === 'true',
            undefined,
            { timeout: 12_000 },
          )

          // Expand Advanced Maintenance disclosure and export memory bundle to temp dir outside $DSH_HOME
          await page.locator('[data-testid="settings-memory-maintenance-disclosure"]').click()
          await page.locator('[data-testid="bundle-export-dir-input"]').fill(exportDir)
          await page.locator('[data-testid="bundle-export-submit-btn"]').click()
          await page.locator('[data-testid="bundle-export-notice"]').waitFor({
            state: 'visible',
            timeout: 15_000,
          })
          const exportedEntries = readdirSync(exportDir)
          expect(exportedEntries.length).toBeGreaterThan(0)

          // Return to Memory Page via Settings link before verifying `memory-page-close`
          await page.locator('[data-testid="apsis-settings-open-memory-page"]').click()
          await page.locator('[data-apsis-memory-page="true"]').waitFor({
            state: 'visible',
            timeout: 12_000,
          })

          // -------------------------------------------------------------------
          // 4d. Live UI: Top-right `memory-page-close` button returns cleanly to chat
          // -------------------------------------------------------------------
          const closePageBtn = page.locator('[data-testid="memory-page-close"]')
          await closePageBtn.waitFor({ state: 'visible', timeout: 10_000 })
          await closePageBtn.click()
          await page.waitForFunction(
            () =>
              document.querySelector('[data-apsis-memory-page="true"]') === null &&
              document
                .querySelector('[data-apsis-root-shell="active"]')
                ?.getAttribute('data-apsis-posture') !== 'page',
            undefined,
            { timeout: 12_000 },
          )

          // Switch back to Rain Window Home, collapse zero-model onboarding card if shown,
          // select `e2e-nova` if needed, and verify custom `homeGreeting`
          await page.locator('[data-apsis-rail-id="home"]').first().click()
          const onboardingCollapseBtn = page.locator('[data-apsis-onboarding-collapse="true"]').first()
          if (await onboardingCollapseBtn.isVisible().catch(() => false)) {
            await onboardingCollapseBtn.click()
            await page
              .locator('[data-apsis-model-onboarding="true"]')
              .waitFor({ state: 'detached', timeout: 5_000 })
              .catch(() => {})
          }
          const novaHomeCard = page.locator('[data-apsis-home-char="e2e-nova"]').first()
          await novaHomeCard.waitFor({ state: 'visible', timeout: 12_000 })
          const isNovaSelected = await novaHomeCard.getAttribute('data-selected')
          if (isNovaSelected !== 'true') {
            await novaHomeCard.click()
          }
          await page.waitForFunction(
            expected => {
              const el = document.querySelector('[data-apsis-home-greeting="true"]')
              return Boolean(el && (el.textContent ?? '').includes(expected))
            },
            customGreeting,
            { timeout: 12_000 },
          )

          // [P2-13] Keep collecting `pageerror` & unexpected `console.error` through hot-disable teardown
          inHotDisableTeardown = true

          // -------------------------------------------------------------------
          // 5. Hot-disable `@apsis-ai/agent-profile` -> avatar route 200 -> 404
          // -------------------------------------------------------------------
          const pm = (
            host.ctx as unknown as {
              get(name: 'pluginManager'): PluginManagerLike | undefined
            }
          ).get('pluginManager')
          expect(pm).toBeDefined()
          const plugins = await pm!.listPlugins()
          const agentProfilePlugin = plugins.find(
            p => p.moduleName === '@apsis-ai/agent-profile' || p.patchId === 'apsis-agent-profile',
          )
          expect(agentProfilePlugin?.entryId).toBeTruthy()
          await pm!.setPluginEnabled(agentProfilePlugin!.entryId!, false)

          const avatarGetAfter = await context.request.get(apiUrl(avatarUrl))
          expect(avatarGetAfter.status()).toBe(404)

          // -------------------------------------------------------------------
          // 6. Hot-disable `@apsis-ai/ui-shell` -> zero DOM/style/theme residue
          // -------------------------------------------------------------------
          const disableUiRes = await context.request.post(apiUrl('/api/apsis/ui-mode'), {
            headers: { 'content-type': 'application/json' },
            data: { action: 'setUiMode', mode: 'native' },
          })
          expect(disableUiRes.ok()).toBe(true)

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
          expect(residue.rootShellCount).toBe(0)
          expect(residue.apsisStyleCount).toBe(0)
          expect(residue.apsisThemeAttr).toBeNull()

          expect(consoleErrors).toEqual([])
          expect(unexpectedTeardownConsoleErrors).toEqual([])
          expect(pageErrors).toEqual([])
        } finally {
          await context.close()
        }
      } finally {
        await host.stop()
        rmSync(exportDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
      }
    },
    180_000,
  )
})
