// Exercise a packaged Windows desktop with isolated data and a local HTTP feed.
// A plain-text fixture stands in for the installer. No real update is launched.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { _electron as electron } from 'playwright-core'

assert.equal(process.platform, 'win32', 'Run the NSIS update smoke on Windows')
const executablePath = resolve(import.meta.dirname, '../release/win-unpacked/Apsis.exe')
const manifest = resolve(import.meta.dirname, '../release/win-unpacked/resources/app-update.yml')
assert(existsSync(executablePath) && existsSync(manifest), 'Run package:win first')
assert.match(readFileSync(manifest, 'utf8'), /updaterCacheDirName: ['"]?@apsis-aidesktop-updater['"]?\s*$/m)
const release = resolve(import.meta.dirname, '../release')
const metadata = readFileSync(join(release, 'latest.yml'), 'utf8')
const current = JSON.parse(readFileSync(resolve(import.meta.dirname, '../package.json'))).version
const artifact = 'apsis-' + current + '-win-x64.exe'
const installer = join(release, artifact)
const hash = createHash('sha512')
for await (const bytes of createReadStream(installer)) hash.update(bytes)
const checksum = hash.digest('base64')
assert(metadata.includes('version: ' + current) && metadata.includes('url: ' + artifact))
assert.equal(metadata.split('sha512: ' + checksum).length, 3)
const blockmap = JSON.parse(gunzipSync(readFileSync(installer + '.blockmap')))
assert.equal(blockmap.files.length, 1)
const [file] = blockmap.files
assert.equal(file.checksums.length, file.sizes.length)
assert.equal(file.sizes.reduce((n, size) => n + size, 0), statSync(installer).size)
console.log('PASS Windows release metadata, SHA-512 and ' + file.sizes.length + ' differential blocks')
// Two distinct blocks: one can be copied from the previous installer's cache.
const shared = Buffer.from('Apsis update smoke. Not executable.\n'.repeat(4096))
const previous = Buffer.alloc(shared.length, 0x41)
const changed = Buffer.alloc(shared.length, 0x42)
const payload = Buffer.concat([shared, changed])
function blockMapFor(second) {
  const checksums = [shared, second].map(bytes => createHash('sha256').update(bytes).digest('base64'))
  return gzipSync(JSON.stringify({
    version: blockmap.version,
    files: [{ name: 'file', offset: 0, sizes: [shared.length, second.length], checksums }],
  }))
}
const digest = createHash('sha512').update(payload).digest('base64')
const version = '999.0.0'
const filename = 'apsis-' + version + '-win-x64.exe'
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'apsis-update-')))
const userData = join(scratch, 'userData')
const home = join(scratch, 'host')
const local = join(scratch, 'AppData', 'Local')
const roaming = join(scratch, 'AppData', 'Roaming')
const updaterCache = join(local, '@apsis-aidesktop-updater')
const cache = join(updaterCache, 'pending', filename)
const prefs = join(userData, 'desktop-prefs.json')
for (const dir of [home, userData, local, roaming]) mkdirSync(dir, { recursive: true })
writeFileSync(prefs, JSON.stringify({ globalHotkey: null, autoCheckUpdates: false }))

let corrupt = true
let differential = false
const ranges = []
const requests = []
const mirrorRequests = []
let mirrorUnavailable = false
const brokenMirrorServer = createServer((req, res) => {
  const path = new URL(req.url, 'http://127.0.0.1/').pathname
  mirrorRequests.push(path)
  if (mirrorUnavailable) {
    res.writeHead(502).end('mirror unavailable')
    return
  }
  res.writeHead(503).end('mirror standby')
})
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://127.0.0.1/').pathname
  requests.push(path)
  if (path === '/latest.yml') {
    res.setHeader('content-type', 'application/yaml')
    res.end(JSON.stringify({
      version, files: [{ url: filename, sha512: digest, size: payload.length }],
      path: filename, sha512: digest,
      releaseNotes: '<ul><li>First change</li><li>&lt;img alt=note&gt;</li></ul>',
      releaseDate: '2026-01-01T00:00:00Z',
    }))
  } else if (differential && path === '/' + artifact + '.blockmap') {
    res.end(blockMapFor(previous))
  } else if (differential && path === '/' + filename + '.blockmap') {
    res.end(blockMapFor(changed))
  } else if (path === '/' + filename) {
    ranges.push(req.headers.range)
    if (differential && req.headers.range === 'bytes=' + shared.length + '-' + (payload.length - 1)) {
      res.writeHead(206, {
        'accept-ranges': 'bytes', 'content-length': changed.length,
        'content-range': 'bytes ' + shared.length + '-' + (payload.length - 1) + '/' + payload.length,
      })
      res.end(changed)
      return
    }
    res.setHeader('content-length', payload.length)
    res.end(corrupt ? Buffer.alloc(payload.length) : payload)
  } else {
    // No previous block map. Exercise the normal full-download fallback.
    res.writeHead(404).end()
  }
})
let desktop
async function exercise(portable) {
  const probe = createServer()
  await new Promise((ready, fail) => probe.once('error', fail).listen(0, '127.0.0.1', ready))
  const hostPort = probe.address().port
  await new Promise(ready => probe.close(ready))
  requests.length = 0
  mirrorRequests.length = 0
  mirrorUnavailable = true
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:node_|npm_|pnpm_|apsis_|dsh_|electron_|(?:http|https|all|no)_proxy$|portable_executable_)/i.test(key)))
  const feedPair = portable
    ? 'http://127.0.0.1:' + server.address().port
    : 'http://127.0.0.1:' + brokenMirrorServer.address().port + ',http://127.0.0.1:' + server.address().port
  desktop = await electron.launch({
    executablePath, cwd: scratch, timeout: 60_000,
    args: ['--mode=prod', '--home=' + home, '--port=' + hostPort, '--user-data-dir=' + userData, '--no-hotkey', '--quit-on-close'],
    env: {
      // As in smoke:packaged, retain Windows' USERPROFILE for system IME DLLs. Host,
      // agents, browser data, roaming settings and the update cache all use explicit roots.
      ...env, TEMP: scratch, TMP: scratch, HOME: scratch,
      LOCALAPPDATA: local, APPDATA: roaming, APSIS_ISOLATE_AGENTS: '1',
      APSIS_UPDATE_TEST: '1', APSIS_UPDATE_TEST_FEED_URL: feedPair,
      APSIS_UPDATE_TEST_LOCALE: 'zh-CN',
      ...(portable && { PORTABLE_EXECUTABLE_DIR: scratch }),
    },
  })
  const page = await desktop.firstWindow({ timeout: 60_000 })
  page.setDefaultTimeout(45_000)
  // On GPU-less CI VMs, continuous 60fps software WebGL2 rain/aurora rendering saturates all vCPUs
  // and can starve Chromium's Network Service beyond the 15s update-source timeout.
  if (process.env.CI) await page.emulateMedia({ reducedMotion: 'reduce' })
  const capture = async (label, target = page) => {
    if (!process.argv.includes('--screenshots')) return
    const dir = resolve(import.meta.dirname, '../.packaging/update-screens')
    mkdirSync(dir, { recursive: true })
    await target.screenshot({ path: join(dir, label + '.png'), animations: 'disabled' })
  }
  // Test double for the final OS handoff only. The packaged app has no test installation IPC.
  await desktop.evaluate(({ app, BrowserWindow, shell }) => {
    shell.openExternal = async url => { app.testDownload = url }
    app.testCheckLog = []
    const load = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/package.json')
    const { NsisUpdater } = load('electron-updater')
    const check = NsisUpdater.prototype.checkForUpdates
    NsisUpdater.prototype.checkForUpdates = function (...args) {
      const started = Date.now()
      return Promise.resolve(check.apply(this, args)).then(
        res => {
          app.testCheckLog.push({ ok: true, ms: Date.now() - started, version: res?.updateInfo?.version ?? null })
          return res
        },
        err => {
          app.testCheckLog.push({ ok: false, ms: Date.now() - started, error: err instanceof Error ? err.message : String(err) })
          throw err
        },
      )
    }
    const install = NsisUpdater.prototype.quitAndInstall
    NsisUpdater.prototype.quitAndInstall = function (silent, force) {
      app.testInstall = { silent, force, windows: BrowserWindow.getAllWindows().length }
      return install.call(this, silent, force)
    }
    NsisUpdater.prototype.spawnLog = async (_file, args) => {
      app.testArgs = args
      throw Error('Simulated installer start failure')
    }
  })
  await page.locator('[data-apsis-left-rail]').waitFor()
  const state = () => page.evaluate(() => window.apsisDesktop.getUpdateState())
  assert.equal((await state()).status, 'idle')
  assert.equal((await state()).autoCheck, false)
  assert.equal(requests.length, 0)
  const icon = page.locator('[data-apsis-rail-id="update"]')
  assert.equal(await icon.count(), 0)
  await page.evaluate(() => {
    window.updateHistory = []
    window.apsisDesktop.onUpdateState(s => window.updateHistory.push(s.status))
  })
  await page.locator('[data-apsis-rail-id="settings"]').click({ noWaitAfter: true })
  if (portable) {
    await page.locator('[data-apsis-settings-nav-item="appearance"]').click({ noWaitAfter: true })
    await page.getByTestId('settings-appearance-interface').getByText('English', { exact: true }).click({ noWaitAfter: true })
    await page.getByTestId('settings-nav-search').fill('version')
    await page.locator('[data-apsis-settings-nav-item="system"]').click({ noWaitAfter: true })
    await page.getByTestId('settings-nav-search').fill('')
    await page.getByTestId('settings-update-action').click({ noWaitAfter: true })
    const prompt = page.locator('[data-apsis-update-pill="manual-download"]')
    await prompt.waitFor()
    assert.equal(await prompt.textContent(), 'Update available · Download')
    // The pill auto-collapses to the rail icon after 10s, which can elapse on software-rendered CI VMs.
    await prompt.click({ noWaitAfter: true, timeout: 4_000 }).catch(() => icon.click({ noWaitAfter: true }))
    const panel = page.locator('[data-apsis-update-card="manual-download"]')
    await panel.waitFor()
    await capture('manual')
    await panel.getByText('Manual download required for this build').waitFor()
    await panel.getByRole('button', { name: 'Download update' }).click()
    assert.equal(await desktop.evaluate(({ app }) => app.testDownload), 'https://dl.dangolab.com/apsis/' + filename)
    assert.deepEqual(requests, ['/latest.yml'])
    console.log('PASS English manual-download build, source-matched trusted HTTPS link and metadata-only request')
    return
  }
  await page.getByTestId('settings-nav-search').fill('应用更新')
  await page.locator('[data-apsis-settings-nav-item="system"]').click({ noWaitAfter: true })
  await page.getByTestId('settings-nav-search').fill('')
  await page.getByTestId('settings-app-updates').waitFor()
  assert.equal(await page.getByTestId('settings-current-version').textContent(), 'v' + current.replace(/^v/i, ''))
  await capture('settings')
  const toggle = page.getByTestId('settings-auto-check-updates')
  for (const expected of [true, false]) {
    await toggle.click({ noWaitAfter: true })
    await page.waitForFunction(value => document.querySelector('[data-testid="settings-auto-check-updates"]')
      ?.getAttribute('aria-checked') === String(value), expected)
    assert.deepEqual(JSON.parse(readFileSync(prefs)), { globalHotkey: null, autoCheckUpdates: expected })
  }
  // Verify 3-way update source selector persistence, explicit source locking, and auto failover.
  const sourceControl = page.getByTestId('settings-update-source')
  await sourceControl.locator('[data-segment-value="mirror"]').click({ noWaitAfter: true })
  await page.waitForFunction(() => document.querySelector('[data-testid="settings-update-source"] [data-segment-value="mirror"]')
    ?.getAttribute('aria-checked') === 'true')
  assert.deepEqual(JSON.parse(readFileSync(prefs)), { globalHotkey: null, autoCheckUpdates: false, updateSource: 'mirror' })
  await page.getByTestId('settings-update-action').click({ noWaitAfter: true })
  await page.waitForFunction(() => window.updateHistory.includes('check-error'))
  assert(mirrorRequests.includes('/latest.yml'), 'Locked mirror did not hit mirror server')
  assert.equal(requests.length, 0, 'Locked mirror must not fail over to GitHub feed')

  // Switch back to auto: clears check-error to idle and fails over from 502 mirror to healthy fallback.
  await sourceControl.locator('[data-segment-value="auto"]').click({ noWaitAfter: true })
  await page.waitForFunction(() => document.querySelector('[data-testid="settings-update-source"] [data-segment-value="auto"]')
    ?.getAttribute('aria-checked') === 'true')
  assert.equal((await state()).status, 'idle')
  assert.deepEqual(JSON.parse(readFileSync(prefs)), { globalHotkey: null, autoCheckUpdates: false, updateSource: 'auto' })
  await page.evaluate(() => { window.updateHistory = [] })
  mirrorRequests.length = 0
  await page.getByTestId('settings-update-action').click({ noWaitAfter: true })
  await page.waitForFunction(() => window.updateHistory.includes('check-error'))
  assert(mirrorRequests.includes('/latest.yml'), 'Auto mode on zh-CN did not try mirror first')
  assert(requests.includes('/' + filename), 'Auto mode did not fail over to secondary feed')
  assert(requests.includes('/' + filename + '.blockmap'))
  assert.deepEqual(ranges, [undefined], 'Expected a full download when the block map is missing')
  assert.equal(await icon.count(), 0)
  assert(!existsSync(cache))
  console.log('PASS isolated preferences, dual-source lock/failover, manual check and corrupt download rejection')

  corrupt = false
  differential = true
  writeFileSync(join(updaterCache, 'installer.exe'), Buffer.concat([shared, previous]))
  ranges.length = 0
  await page.getByTestId('settings-update-action').click({ noWaitAfter: true })
  const pill = page.locator('[data-apsis-update-pill="ready"]')
  await pill.waitFor()
  const pillBox = await pill.boundingBox()
  const iconBox = await icon.boundingBox()
  assert(pillBox && iconBox && Math.abs(pillBox.y + pillBox.height / 2 - iconBox.y - iconBox.height / 2) < 2,
    'Hidden composers must not displace the pill')
  await capture('pill')
  assert(requests.includes('/' + artifact + '.blockmap'))
  assert.deepEqual(ranges, ['bytes=' + shared.length + '-' + (payload.length - 1)])
  assert(readFileSync(cache).equals(payload))
  differential = false
  console.log('PASS differential update, reused ' + shared.length + ' bytes and fetched only ' + ranges[0])
  const history = await page.evaluate(() => window.updateHistory)
  for (const status of ['checking', 'downloading', 'verifying', 'ready']) assert(history.includes(status))
  await pill.click({ noWaitAfter: true, timeout: 4_000 }).catch(() => icon.click({ noWaitAfter: true }))
  const card = page.locator('[data-apsis-update-card="ready"]')
  await card.waitFor()
  await capture('notes')
  assert.equal(await card.locator('img,script,a').count(), 0)
  assert.match(await card.innerText(), /<img alt=note>/)
  // A lazy view can mount and grow without changing the active rail id or the window size.
  const originalBottom = await card.evaluate(node => node.getBoundingClientRect().bottom)
  const lateInput = await page.evaluateHandle(bottom => {
    const input = document.createElement('div')
    input.setAttribute('data-apsis-lounge-composer', 'true')
    Object.assign(input.style, {
      position: 'fixed', left: '0', right: '0', bottom: (innerHeight - bottom) + 'px', height: '36px',
      pointerEvents: 'none',
    })
    document.body.append(input)
    return input
  }, originalBottom)
  const clearsInput = () => page.waitForFunction(input => {
    const panel = document.querySelector('[data-apsis-update-card="ready"]')
    return panel && panel.getBoundingClientRect().bottom <= input.getBoundingClientRect().top
  }, lateInput)
  await clearsInput()
  await lateInput.evaluate(input => { input.style.height = '90px' })
  await clearsInput()
  await lateInput.evaluate(input => input.remove())
  await lateInput.dispose()
  await page.waitForFunction(bottom => Math.abs(document.querySelector('[data-apsis-update-card="ready"]')
    .getBoundingClientRect().bottom - bottom) <= 1, originalBottom)
  console.log('PASS settings search, version label and lazy composer mount, resize and removal')
  await card.getByRole('button', { name: /Later|稍后/ }).click()
  assert.equal(await card.count(), 0)
  assert.equal(await pill.count(), 0)
  await icon.hover()
  await card.waitFor()
  await page.keyboard.press('Escape')
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(960, 620))
  await page.locator('[data-apsis-rail-id="atlas"]').click({ noWaitAfter: true })
  await page.locator('[data-apsis-atlas-hud]').waitFor()
  await icon.click()
  await card.waitFor()
  await capture('atlas')
  const bounds = await card.boundingBox()
  const hud = await page.locator('[data-apsis-atlas-hud]').boundingBox()
  assert(bounds && hud && (bounds.y + bounds.height <= hud.y || bounds.x + bounds.width <= hud.x), 'Covered atlas HUD')
  console.log('PASS ready pill, safe notes, Later, hover, Escape and reopen')

  await page.evaluate(() => {
    window.addEventListener('apsis:before-update', event => {
      localStorage.setItem('apsis-update-draft', 'persisted')
      event.preventDefault()
    }, { once: true })
  })
  await card.getByRole('button', { name: /Restart to update|重启更新/ }).click()
  await page.locator('[data-apsis-update-card="install-error"]').waitFor()
  assert.equal(await page.evaluate(() => localStorage.getItem('apsis-update-draft')), 'persisted')
  assert.equal(await desktop.evaluate(({ app }) => app.testInstall), undefined)
  writeFileSync(cache, 'changed after ready')
  const retry = () => page.evaluate(() => window.apsisDesktop.restartAndInstallUpdate())
  assert.equal((await retry()).status, 'install-error')
  assert.equal(await desktop.evaluate(({ app }) => app.testInstall), undefined)
  await page.locator('[data-apsis-update-card="install-error"]').getByRole('button', { name: /Retry|重试/ }).click()
  await pill.waitFor()
  assert.equal((await state()).status, 'ready')
  assert(readFileSync(cache).equals(payload))
  await capture('repaired')
  console.log('PASS draft veto, pre-shutdown revalidation, cache repair and renewed prompt in the same window')

  // Type into the actual editor without submitting anything, then trigger the update
  // from the rail without leaving the composer or waiting for a persistence timer.
  await page.locator('[data-apsis-rail-id="home"]').click({ noWaitAfter: true })
  const editor = '[data-composer-card] [data-composer-input][contenteditable="true"]'
  const minimize = page.getByRole('button', { name: /收起至左侧栏|Minimize to left rail/ })
  const quickStart = page.locator('[data-apsis-quick-start-chat="true"]')
  await page.locator(editor).or(minimize).or(quickStart).first().waitFor()
  if (await minimize.isVisible()) {
    await minimize.click({ noWaitAfter: true })
    await minimize.waitFor({ state: 'hidden' })
  }
  await page.locator(editor).or(quickStart).first().waitFor()
  if (await quickStart.isVisible()) {
    await quickStart.click({ noWaitAfter: true })
  }
  const draft = 'Unsent update smoke draft'
  await page.locator(editor).first().click({ noWaitAfter: true })
  await page.keyboard.insertText(draft)
  await page.locator(editor).filter({ hasText: draft }).first().waitFor()
  const recovered = desktop.waitForEvent('window', { timeout: 60_000 })
  await icon.click()
  await card.getByRole('button', { name: /Restart to update|重启更新/ }).click({ noWaitAfter: true })
  const reopened = await recovered
  if (process.env.CI) await reopened.emulateMedia({ reducedMotion: 'reduce' })
  await reopened.locator('[data-apsis-rail-id="update"]').waitFor({ timeout: 45_000 })
  await reopened.locator('[data-apsis-update-card="install-error"]').waitFor({ timeout: 20_000 })
  await capture('recovered', reopened)
  assert.deepEqual(await desktop.evaluate(({ app }) => app.testInstall), { silent: true, force: true, windows: 0 })
  assert.deepEqual(await desktop.evaluate(({ app }) => app.testArgs), ['--updated', '/S', '--force-run'])
  assert.equal((await reopened.evaluate(() => window.apsisDesktop.getUpdateState())).autoCheck, false)
  assert.equal(await reopened.evaluate(() => localStorage.getItem('apsis-update-draft')), 'persisted')
  assert(await reopened.evaluate(text => Object.keys(localStorage)
    .some(key => key.startsWith('dsh.conversation.') && localStorage.getItem(key)?.includes(text)), draft))
  const downloads = ranges.length
  const fresh = await reopened.evaluate(() => window.apsisDesktop.restartAndInstallUpdate())
  assert.equal(fresh.status, 'ready', 'Retry should replace a spent installer and re-verify the cached update')
  await reopened.locator('[data-apsis-update-pill="ready"]').waitFor()
  assert.equal(ranges.length, downloads, 'An intact cache should not need another transfer')
  console.log('PASS closed renderer and Host before silent install, recovered workspace and unsent draft on installer error')
}

try {
  await Promise.all([
    new Promise((ready, fail) => brokenMirrorServer.once('error', fail).listen(0, '127.0.0.1', ready)),
    new Promise((ready, fail) => server.once('error', fail).listen(0, '127.0.0.1', ready)),
  ])
  await exercise(false)
  await desktop.close()
  desktop = undefined
  await exercise(true)
} catch (error) {
  let checkLog
  try {
    if (desktop) checkLog = await desktop.evaluate(({ app }) => app.testCheckLog)
  } catch {
    // Ignore diagnostics failure if Electron already exited
  }
  console.error('Requested paths:', { mirrorRequests, requests, checkLog })
  throw error
} finally {
  try {
    if (desktop) await desktop.close()
  } finally {
    brokenMirrorServer.close()
    brokenMirrorServer.closeAllConnections()
    server.close()
    server.closeAllConnections()
    rmSync(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
  }
}
