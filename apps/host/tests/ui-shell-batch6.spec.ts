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

interface PluginManagerLike {
  listPlugins(): Promise<Array<{ entryId?: string; patchId?: string; moduleName?: string }>>
  setPluginEnabled(entryId: string, enabled: boolean): Promise<unknown>
}

describe('Phase 4 Batch 6 — Live Lounge Group Chat, Security, Isolation & Hot-Disable', () => {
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
    'verifies group-chat HTTP CRUD/fail-closed auth/attachment security, single-chat isolation, Lounge UI layout, and clean hot-disable teardown',
    async () => {
      const host = await bootApsisHost({
        mode: 'clean',
        port: 0,
        openBrowser: false,
      })

      try {
        const apiUrl = (path: string) => new URL(path, host.url).toString()

        // -------------------------------------------------------------------
        // 1. Fail-closed auth checks using an unauthenticated browser context
        // -------------------------------------------------------------------
        const unauthContext = await browser.newContext()
        try {
          const unauthSnap = await unauthContext.request.get(apiUrl('/api/apsis/groups/snapshot'))
          expect([401, 403]).toContain(unauthSnap.status())

          const unauthAction = await unauthContext.request.post(apiUrl('/api/apsis/groups/actions'), {
            headers: { 'content-type': 'application/json' },
            data: { action: 'open_group', sessionId: 'nonexistent' },
          })
          expect([401, 403]).toContain(unauthAction.status())

          const unauthStream = await unauthContext.request.get(
            apiUrl('/api/apsis/groups/stream?sessionId=nonexistent'),
          )
          expect([401, 403]).toContain(unauthStream.status())

          const unauthAttach = await unauthContext.request.get(
            apiUrl('/api/apsis/groups/attachments/nonexistent/att1'),
          )
          expect([401, 403]).toContain(unauthAttach.status())
        } finally {
          await unauthContext.close()
        }

        // -------------------------------------------------------------------
        // 2. Authenticated browser context against isolated host
        // -------------------------------------------------------------------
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
              !/(?:status of 404|status of 503|\/api\/apsis\/(?:groups\/|agents\/|stream)|EventSource)/i.test(
                text,
              )
            ) {
              unexpectedTeardownConsoleErrors.push(text)
            }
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
            const uiModeRes = await context.request.post(apiUrl('/api/apsis/ui-mode'), {
              headers: { 'content-type': 'application/json' },
              data: { action: 'setUiMode', mode: 'apsis' },
            })
            expect(uiModeRes.ok()).toBe(true)
          }
          await waitForApsisReady(page)

          const postAgentAction = (payload: Record<string, unknown>) =>
            context.request.post(apiUrl('/api/apsis/agents/actions'), {
              headers: { 'content-type': 'application/json' },
              data: payload,
            })
          const postGroupAction = (payload: Record<string, unknown>) =>
            context.request.post(apiUrl('/api/apsis/groups/actions'), {
              headers: { 'content-type': 'application/json' },
              data: payload,
            })

          // Seed 3 neutral agent profiles for group-chat roster operations
          for (const profile of [
            {
              agentId: 'e2e-arch',
              displayName: 'E2E Architect',
              bio: 'Architecture review persona.',
              accentColor: '#88C0D0',
            },
            {
              agentId: 'e2e-res',
              displayName: 'E2E Researcher',
              bio: 'Technical research persona.',
              accentColor: '#97B38B',
            },
            {
              agentId: 'e2e-crit',
              displayName: 'E2E Critic',
              bio: 'Edge-case review persona.',
              accentColor: '#C98899',
            },
          ]) {
            const res = await postAgentAction({ action: 'create_profile', input: profile })
            expect(res.status()).toBe(200)
          }

          // Seed a User Persona for Lounge room creation & drawer verification
          const createPersonaRes = await postAgentAction({
            action: 'create_user_persona',
            input: {
              personaId: 'e2e-reviewer',
              displayName: 'Alex Reviewer',
              bio: 'Focuses on interface geometry and contract clarity.',
            },
          })
          expect(createPersonaRes.status()).toBe(200)

          // -------------------------------------------------------------------
          // 3. Group Chat HTTP API lifecycle: snapshot, create, open, get_messages,
          //    update_roster, compact, attachment 404/400, delete_group
          // -------------------------------------------------------------------
          const snapRes = await context.request.get(apiUrl('/api/apsis/groups/snapshot'))
          expect(snapRes.status()).toBe(200)
          const snapBody = (await snapRes.json()) as {
            groups?: unknown[]
            defaultRoutingMode?: string
            defaultMaxRelayHops?: number
          }
          expect(Array.isArray(snapBody.groups)).toBe(true)
          expect(typeof snapBody.defaultRoutingMode).toBe('string')
          expect(typeof snapBody.defaultMaxRelayHops).toBe('number')

          // create_group with topic, memoryMode: 'incognito', hideHumanIdentity: true
          const createRes = await postGroupAction({
            action: 'create_group',
            title: 'E2E Lounge Room',
            topic: 'Batch 6 isolated live-host verification',
            memberAgentIds: ['e2e-arch', 'e2e-res'],
            routingMode: 'mention_and_judge',
            maxRelayHops: 4,
            memoryMode: 'incognito',
            hideHumanIdentity: true,
          })
          expect(createRes.status()).toBe(200)
          const createJson = (await createRes.json()) as {
            ok: boolean
            result: {
              sessionId: string
              title: string
              topic?: string
              state: string
              memoryMode: string
              hideHumanIdentity: boolean
              memberAgentIds: string[]
              maxRelayHops: number
            }
          }
          expect(createJson.ok).toBe(true)
          const roomSessionId = createJson.result.sessionId
          expect(typeof roomSessionId).toBe('string')
          expect(roomSessionId.length).toBeGreaterThan(0)
          expect(createJson.result.topic).toBe('Batch 6 isolated live-host verification')
          expect(createJson.result.memoryMode).toBe('incognito')
          expect(createJson.result.hideHumanIdentity).toBe(true)
          expect(createJson.result.state).toBe('loaded')

          // open_group (idempotent on loaded room + 404 on unknown)
          const openRes = await postGroupAction({
            action: 'open_group',
            sessionId: roomSessionId,
          })
          expect(openRes.status()).toBe(200)
          const openJson = (await openRes.json()) as {
            ok: boolean
            result: { sessionId: string; state: string }
          }
          expect(openJson.ok).toBe(true)
          expect(openJson.result.state).toBe('loaded')

          const openMissingRes = await postGroupAction({
            action: 'open_group',
            sessionId: 'missing-room-id',
          })
          expect(openMissingRes.status()).toBe(404)

          // get_messages
          const msgsRes = await postGroupAction({
            action: 'get_messages',
            sessionId: roomSessionId,
            limit: 20,
          })
          expect(msgsRes.status()).toBe(200)
          const msgsJson = (await msgsRes.json()) as {
            ok: boolean
            result: { sessionId: string; messages: unknown[]; hasMore: boolean }
          }
          expect(msgsJson.ok).toBe(true)
          expect(Array.isArray(msgsJson.result.messages)).toBe(true)
          expect(typeof msgsJson.result.hasMore).toBe('boolean')

          // update_roster (<2 members rejected 400; valid update persists title, topic, order, hideHumanIdentity)
          const badRosterRes = await postGroupAction({
            action: 'update_roster',
            sessionId: roomSessionId,
            memberAgentIds: ['e2e-arch'],
          })
          expect(badRosterRes.status()).toBe(400)

          const updateRes = await postGroupAction({
            action: 'update_roster',
            sessionId: roomSessionId,
            title: 'E2E Lounge Updated',
            topic: 'Updated Batch 6 topic',
            memberAgentIds: ['e2e-res', 'e2e-arch', 'e2e-crit'],
            routingMode: 'round_robin',
            maxRelayHops: 5,
            hideHumanIdentity: false,
          })
          expect(updateRes.status()).toBe(200)
          const updateJson = (await updateRes.json()) as {
            ok: boolean
            result: {
              title: string
              topic?: string
              memberAgentIds: string[]
              routingMode: string
              maxRelayHops: number
              hideHumanIdentity: boolean
            }
          }
          expect(updateJson.ok).toBe(true)
          expect(updateJson.result.title).toBe('E2E Lounge Updated')
          expect(updateJson.result.topic).toBe('Updated Batch 6 topic')
          expect(updateJson.result.memberAgentIds).toEqual(['e2e-res', 'e2e-arch', 'e2e-crit'])
          expect(updateJson.result.routingMode).toBe('round_robin')
          expect(updateJson.result.maxRelayHops).toBe(5)
          expect(updateJson.result.hideHumanIdentity).toBe(false)

          // compact_group (deterministic no-op on empty room, returns 200 ok)
          const compactRes = await postGroupAction({
            action: 'compact_group',
            sessionId: roomSessionId,
          })
          expect(compactRes.status()).toBe(200)
          const compactJson = (await compactRes.json()) as {
            ok: boolean
            result: { compacted: boolean; shadowedSeqs: unknown[] }
          }
          expect(compactJson.ok).toBe(true)
          expect(typeof compactJson.result.compacted).toBe('boolean')
          expect(Array.isArray(compactJson.result.shadowedSeqs)).toBe(true)

          // Attachment endpoint: 404 on unknown/unowned, 400 on path traversal
          const unknownAttInRoom = await context.request.get(
            apiUrl(`/api/apsis/groups/attachments/${encodeURIComponent(roomSessionId)}/att-does-not-exist`),
          )
          expect(unknownAttInRoom.status()).toBe(404)

          const unownedAttRoom = await context.request.get(
            apiUrl('/api/apsis/groups/attachments/unowned-room-id/att-does-not-exist'),
          )
          expect(unownedAttRoom.status()).toBe(404)

          const traversalAtt = await context.request.get(
            apiUrl(`/api/apsis/groups/attachments/${encodeURIComponent(roomSessionId)}/..%2Fsecret`),
          )
          expect(traversalAtt.status()).toBe(400)

          // Create a throwaway room and verify delete_group removes it completely
          const tempCreateRes = await postGroupAction({
            action: 'create_group',
            title: 'E2E Disposable Room',
            memberAgentIds: ['e2e-arch', 'e2e-res'],
          })
          expect(tempCreateRes.status()).toBe(200)
          const tempCreateJson = (await tempCreateRes.json()) as {
            ok: boolean
            result: { sessionId: string }
          }
          const disposableId = tempCreateJson.result.sessionId

          const deleteRes = await postGroupAction({
            action: 'delete_group',
            sessionId: disposableId,
          })
          expect(deleteRes.status()).toBe(200)
          const deleteJson = (await deleteRes.json()) as {
            ok: boolean
            result: { deleted: boolean; sessionId: string }
          }
          expect(deleteJson.ok).toBe(true)
          expect(deleteJson.result.deleted).toBe(true)

          const afterDeleteMsgs = await postGroupAction({
            action: 'get_messages',
            sessionId: disposableId,
          })
          expect(afterDeleteMsgs.status()).toBe(404)

          // -------------------------------------------------------------------
          // 4. Live UI: reload, verify single-chat session list excludes group rooms,
          //    then open Lounge via left rail & verify layout/filter/room metadata
          // -------------------------------------------------------------------
          await page.reload({ waitUntil: 'domcontentloaded' })
          await waitForApsisReady(page)

          // Open single-chat Session Drawer by hovering default character -> All overview and assert zero group leak
          const defaultCharBtn = page.locator('[data-apsis-character-id="default"]').first()
          await defaultCharBtn.hover()
          const sessionDrawer = page.locator('[data-apsis-session-drawer="true"]')
          await sessionDrawer.waitFor({ state: 'visible', timeout: 12_000 })
          const allScopeBtn = sessionDrawer.locator('[data-apsis-scope="all"]')
          if (await allScopeBtn.isVisible().catch(() => false)) {
            await allScopeBtn.click()
            await page.waitForTimeout(160)
          }
          const leakedGroupRow = await page.evaluate(
            ({ sid, title }) => {
              const drawer = document.querySelector('[data-apsis-session-drawer="true"]')
              if (!drawer) return false
              const rows = [...drawer.querySelectorAll('[data-apsis-session-row]')]
              const cleanSid = sid.replace(/^s_/, '')
              return rows.some(row => {
                const rowId = (row.getAttribute('data-apsis-session-row') ?? '').replace(/^s_/, '')
                return rowId === cleanSid || (row.textContent ?? '').includes(title)
              })
            },
            { sid: roomSessionId, title: 'E2E Lounge Updated' },
          )
          expect(leakedGroupRow).toBe(false)

          // Navigate to Lounge via left rail 'lounge' button & verify UX-5 Focus-stage Lounge + drawer dismiss (V6)
          await page.locator('[data-apsis-rail-id="lounge"]').first().click()
          await page.waitForFunction(
            () =>
              document
                .querySelector('[data-apsis-root-shell="active"]')
                ?.getAttribute('data-apsis-posture') === 'focus' &&
              document.querySelector('[data-apsis-lounge-page="true"]') !== null &&
              document
                .querySelector('[data-apsis-slot="session-drawer"]')
                ?.getAttribute('data-open') === 'false',
            undefined,
            { timeout: 12_000 },
          )

          // Click active Lounge rail button to toggle unified Session Drawer open in lounge scope; verify search width > 120 & rail clearance
          await page.locator('[data-apsis-rail-id="lounge"]').first().click()
          await page.waitForFunction(
            () =>
              document
                .querySelector('[data-apsis-slot="session-drawer"]')
                ?.getAttribute('data-open') === 'true' &&
              document
                .querySelector('[data-apsis-session-drawer="true"]')
                ?.getAttribute('data-scope') === 'lounge',
            undefined,
            { timeout: 12_000 },
          )
          // Pin the drawer briefly (or hover inside) so hover-leave never dismisses mid-click
          await page.locator('[data-apsis-session-drawer="true"]').hover()
          const liveLayout = await page.evaluate(() => {
            const filterRect = document
              .querySelector('[data-apsis-drawer-search="true"]')
              ?.getBoundingClientRect()
            const railRect = document
              .querySelector('[data-apsis-left-rail="true"]')
              ?.getBoundingClientRect()
            const loungeRect = document
              .querySelector('[data-apsis-lounge-page="true"]')
              ?.getBoundingClientRect()
            return {
              filterWidth: filterRect?.width ?? 0,
              railRight: railRect?.right ?? null,
              loungeLeft: loungeRect?.left ?? null,
            }
          })
          expect(liveLayout.filterWidth).toBeGreaterThan(120)
          expect(liveLayout.railRight).not.toBeNull()
          expect(liveLayout.loungeLeft).not.toBeNull()
          expect(liveLayout.loungeLeft!).toBeGreaterThanOrEqual(liveLayout.railRight!)

          // Verify updated room appears in unified Session Drawer, opens cleanly, and renders incognito badge
          const roomItem = page
            .locator(`[data-apsis-session-row="${roomSessionId}"] button[data-apsis-row-trigger="true"]`)
            .first()
          await roomItem.waitFor({ state: 'visible', timeout: 12_000 })
          await roomItem.click()
          await page.waitForFunction(
            () =>
              document.querySelector('[data-testid="lounge-header-title"]')?.textContent?.trim() ===
              'E2E Lounge Updated',
            undefined,
            { timeout: 12_000 },
          )
          const memoryModeAttr = await page
            .locator('[data-testid="lounge-header-memory"]')
            .getAttribute('data-memory-mode')
          expect(memoryModeAttr).toBe('incognito')

          // Production browser send with Unicode PNG attachment (guards P1-09 client overload & P2-10 Content-Disposition)
          const png1x1 = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
            'base64',
          )
          await page
            .locator('[data-testid="lounge-composer-image-input"]')
            .setInputFiles({
              name: '测试架构图.png',
              mimeType: 'image/png',
              buffer: png1x1,
            })
          await page.locator('[data-testid="lounge-pending-attachments"]').waitFor({
            state: 'visible',
            timeout: 10_000,
          })
          const sendRespPromise = page.waitForResponse(
            resp =>
              resp.url().includes('/api/apsis/groups/actions') &&
              resp.request().method() === 'POST' &&
              (resp.request().postData() ?? '').includes('"send_message"'),
            { timeout: 15_000 },
          )
          await page.locator('[data-testid="lounge-composer-input"]').fill('请看这张中文名架构图')
          await page.locator('[data-testid="lounge-composer-input"]').press('Enter')

          const sendResp = await sendRespPromise
          const sendRespText = await sendResp.text()
          expect(sendResp.status(), `send_message failed: ${sendRespText}`).toBe(200)

          let previewUrl: string | undefined
          let lastMsgsSnapshot: unknown = null
          await expect
            .poll(
              async () => {
                const res = await postGroupAction({
                  action: 'get_messages',
                  sessionId: roomSessionId,
                  limit: 20,
                })
                if (res.status() !== 200) return false
                const data = (await res.json()) as {
                  ok: boolean
                  result?: {
                    messages?: Array<{
                      role: string
                      text: string
                      attachments?: Array<{ kind: string; name: string; previewUrl?: string }>
                    }>
                  }
                }
                lastMsgsSnapshot = data.result?.messages ?? null
                const userMsg = data.result?.messages?.find(
                  m => m.role === 'user' && m.text.includes('请看这张中文名架构图'),
                )
                const imgAtt = userMsg?.attachments?.find(
                  a => a.kind === 'image' && a.name === '测试架构图.png',
                )
                previewUrl = imgAtt?.previewUrl
                return Boolean(previewUrl)
              },
              { timeout: 10_000, interval: 250 },
            )
            .toBe(true)
          void lastMsgsSnapshot

          const attPreviewRes = await context.request.get(apiUrl(previewUrl!))
          expect(attPreviewRes.status()).toBe(200)
          expect(attPreviewRes.headers()['content-type'] ?? '').toContain('image/png')
          expect(attPreviewRes.headers()['x-content-type-options']).toBe('nosniff')
          expect(attPreviewRes.headers()['content-security-policy']).toBe("default-src 'none'")
          const attBody = Buffer.from(await attPreviewRes.body())
          expect(attBody.byteLength).toBeGreaterThan(8)
          expect(attBody.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true)

          // Stop any in-flight relay cleanly before inspecting drawer / hot-disable
          await postGroupAction({
            action: 'stop_relay',
            sessionId: roomSessionId,
            abortActiveStream: true,
          })

          await page.locator('[data-testid="lounge-header-settings-btn"]').click()
          await page.locator('[data-testid="lounge-room-drawer"]').waitFor({
            state: 'visible',
            timeout: 10_000,
          })
          const drawerMemberCount = await page
            .locator('[data-testid^="lounge-drawer-member-"]')
            .count()
          expect(drawerMemberCount).toBe(3)

          // Close room drawer before creating a new room with a User Persona
          await page.locator('[data-testid="lounge-drawer-close-btn"]').click()
          await page.waitForFunction(
            () => document.querySelector('[data-testid="lounge-room-drawer"]') === null,
            undefined,
            { timeout: 8_000 },
          )

          // Create a Lounge room via unified Session Drawer '+' button with User Persona selected
          // Hover moves the pointer from the right-side close button onto the Lounge rail icon,
          // opening the floating Session Drawer; fall back to clicking if it stayed closed.
          await page.locator('[data-apsis-rail-id="lounge"]').first().hover()
          const drawerAlreadyOpen = await page
            .waitForFunction(
              () =>
                document
                  .querySelector('[data-apsis-slot="session-drawer"]')
                  ?.getAttribute('data-open') === 'true',
              undefined,
              { timeout: 1_500 },
            )
            .then(() => true)
            .catch(() => false)
          if (!drawerAlreadyOpen) {
            await page.locator('[data-apsis-rail-id="lounge"]').first().click()
            await page.waitForFunction(
              () =>
                document
                  .querySelector('[data-apsis-slot="session-drawer"]')
                  ?.getAttribute('data-open') === 'true',
              undefined,
              { timeout: 10_000 },
            )
          }
          await page.locator('[data-apsis-session-drawer="true"]').hover()
          await page.locator('[data-apsis-drawer-new="true"]').waitFor({
            state: 'visible',
            timeout: 10_000,
          })
          await page.locator('[data-apsis-drawer-new="true"]').click()
          await page.locator('[data-testid="lounge-create-view"]').waitFor({
            state: 'visible',
            timeout: 10_000,
          })
          await page.locator('[data-testid="lounge-create-name-input"]').fill('Persona Lounge Room')
          await page.locator('[data-testid="lounge-create-member-e2e-arch"]').click()
          await page.locator('[data-testid="lounge-create-member-e2e-res"]').click()
          await page.locator('[data-testid="lounge-create-more-toggle"]').click()
          await page
            .locator('[data-testid="lounge-create-user-persona-select"]')
            .selectOption('e2e-reviewer')
          await page.locator('[data-testid="lounge-create-submit-btn"]').click()

          await page.waitForFunction(
            () =>
              document.querySelector('[data-testid="lounge-header-title"]')?.textContent?.trim() ===
              'Persona Lounge Room',
            undefined,
            { timeout: 12_000 },
          )

          // Verify single-line LoungeHeader + aligned settings & minimize-to-atlas buttons at 1360x860
          const headerMetrics = await page.evaluate(() => {
            const header = document.querySelector('[data-apsis-lounge-header="true"]')
            const settingsBtn = header?.querySelector('[data-testid="lounge-header-settings-btn"]')
            const atlasBtn = header?.querySelector('[data-testid="lounge-minimize-to-atlas-btn"]')
            if (!header || !settingsBtn || !atlasBtn) return null
            const hr = header.getBoundingClientRect()
            const sr = settingsBtn.getBoundingClientRect()
            const ar = atlasBtn.getBoundingClientRect()
            return {
              headerHeight: hr.height,
              settingsLeft: sr.left,
              atlasRight: ar.right,
              verticalDelta: Math.abs((sr.top + sr.bottom) / 2 - (ar.top + ar.bottom) / 2),
            }
          })
          expect(headerMetrics).not.toBeNull()
          expect(headerMetrics!.headerHeight).toBeLessThanOrEqual(72)
          expect(headerMetrics!.settingsLeft).toBeGreaterThanOrEqual(headerMetrics!.atlasRight - 1)
          expect(headerMetrics!.verticalDelta).toBeLessThanOrEqual(4)

          // Verify room drawer preserves selected User Persona
          await page.locator('[data-testid="lounge-header-settings-btn"]').click()
          await page.locator('[data-testid="lounge-room-drawer"]').waitFor({
            state: 'visible',
            timeout: 10_000,
          })
          expect(
            await page.locator('[data-testid="lounge-drawer-user-persona-select"]').inputValue(),
          ).toBe('e2e-reviewer')
          await page.locator('[data-testid="lounge-drawer-close-btn"]').click()
          await page.waitForFunction(
            () => document.querySelector('[data-testid="lounge-room-drawer"]') === null,
            undefined,
            { timeout: 8_000 },
          )

          // Verify leaving Lounge via left rail Home exits Lounge cleanly, then re-open for hot-disable check
          await page.locator('[data-apsis-rail-id="home"]').first().click()
          await page.waitForFunction(
            () => document.querySelector('[data-apsis-lounge-page="true"]') === null,
            undefined,
            { timeout: 12_000 },
          )
          await page.locator('[data-apsis-rail-id="lounge"]').first().click()
          await page.locator('[data-apsis-lounge-page="true"]').waitFor({
            state: 'visible',
            timeout: 12_000,
          })

          // Keep collecting pageerror & unexpected console.error through hot-disable teardown
          inHotDisableTeardown = true

          // -------------------------------------------------------------------
          // 5. Hot-disable `@apsis-ai/group-chat` -> graceful unavailable UI + 404 API
          // -------------------------------------------------------------------
          const pm = (
            host.ctx as unknown as {
              get(name: 'pluginManager'): PluginManagerLike | undefined
            }
          ).get('pluginManager')
          expect(pm).toBeDefined()
          const plugins = await pm!.listPlugins()
          const groupChatPlugin = plugins.find(
            p => p.moduleName === '@apsis-ai/group-chat' || p.patchId === 'apsis-group-chat',
          )
          expect(groupChatPlugin?.entryId).toBeTruthy()
          await pm!.setPluginEnabled(groupChatPlugin!.entryId!, false)

          await page.locator('[data-testid="lounge-unavailable-view"]').waitFor({
            state: 'visible',
            timeout: 15_000,
          })
          expect(
            await page.locator('[data-apsis-lounge-page="true"]').getAttribute('data-lounge-available'),
          ).toBe('false')

          const snapAfterDisable = await context.request.get(apiUrl('/api/apsis/groups/snapshot'))
          expect(snapAfterDisable.status()).toBe(404)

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
      }
    },
    120_000,
  )
})
