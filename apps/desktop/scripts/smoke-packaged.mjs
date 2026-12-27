import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { verifyRuntime } from './verify-runtime.mjs'

const windows = process.platform === 'win32'
const mac = process.platform === 'darwin'
const noSandbox = !windows && process.env.APSIS_SMOKE_NO_SANDBOX === '1'
const argv = process.argv.slice(2)
function readArgValue(flag) {
  const eqPrefix = `${flag}=`
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i]
    if (item === flag && argv[i + 1]) return argv[i + 1]
    if (item.startsWith(eqPrefix)) return item.slice(eqPrefix.length)
  }
  return undefined
}
const release = resolve(import.meta.dirname, '../release')
const customSource = readArgValue('--source')
const screenshotsDir = readArgValue('--screenshots')
const sourceUnpacked = customSource
  ? resolve(customSource)
  : mac
    ? join(release, process.arch === 'arm64' ? 'mac-arm64' : 'mac', 'Apsis.app')
    : join(release, windows ? 'win-unpacked' : 'linux-unpacked')
assert(existsSync(sourceUnpacked), `Missing packaged output at ${sourceUnpacked}. Run package:dir or package:win first.`)

// Copy the unpacked app OUTSIDE the monorepo so ESM/CJS resolution cannot climb into dev node_modules (P2-02).
// Canonicalize via realpathSync so macOS `/var` -> `/private/var` matches Electron's `process.resourcesPath`.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'apsis-packaged-')))
const isolatedAppRoot = join(scratch, mac ? 'Apsis.app' : 'app')
const system32 = windows ? join(process.env.SystemRoot, 'System32') : ''

// Windows environment keys are case insensitive. Remove all Path/PATH variants and
// inherited workspace, package-manager and Node settings before starting any child.
const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:path$|node_|npm_|pnpm_|corepack_|apsis_|dsh_|electron_run_as_node$|electron_no_asar$|electron_override_dist_path$|(?:http|https|all|no)_proxy$)/i.test(key)))
const emptyPathDir = join(scratch, 'empty-path')
mkdirSync(emptyPathDir)
clean.PATH = windows ? `${system32};${process.env.SystemRoot}` : emptyPathDir

// Isolate HOME / TEMP / APPDATA / XDG inside `scratch` for ALL smoke phases so failed runs never leak outside (P2-03).
const isolatedTemp = join(scratch, 'tmp')
const isolatedHome = join(scratch, 'home')
const xdgCache = join(isolatedHome, '.cache')
const xdgConfig = join(isolatedHome, '.config')
const xdgData = join(isolatedHome, '.local', 'share')
const localAppData = join(isolatedHome, 'AppData', 'Local')
const roamingAppData = join(isolatedHome, 'AppData', 'Roaming')
for (const dir of [isolatedTemp, isolatedHome, xdgCache, xdgConfig, xdgData, ...(windows ? [localAppData, roamingAppData] : [])]) {
  mkdirSync(dir, { recursive: true })
}
const isolated = {
  ...clean,
  HOME: isolatedHome,
  USERPROFILE: isolatedHome,
  TMP: isolatedTemp,
  TEMP: isolatedTemp,
  TMPDIR: isolatedTemp,
  XDG_CACHE_HOME: xdgCache,
  XDG_CONFIG_HOME: xdgConfig,
  XDG_DATA_HOME: xdgData,
  ...(windows && {
    LOCALAPPDATA: localAppData,
    APPDATA: roamingAppData,
  }),
}
// On Windows, GUI Chromium loads system IME DLLs (e.g. SogouPY) that open files under %USERPROFILE%\AppData\LocalLow
// and may hold locks briefly after process exit. Keep TMP/TEMP/HOME/APPDATA/LOCALAPPDATA/APSIS_USER_DATA_DIR inside
// scratch while preserving the OS USERPROFILE for the GUI smoke launch only.
const guiEnv = windows && process.env.USERPROFILE
  ? { ...isolated, USERPROFILE: process.env.USERPROFILE }
  : isolated

function killProcessTree(pid, signal = 'SIGKILL') {
  if (!pid || pid <= 0) return
  if (windows) {
    try {
      spawnSync(join(system32, 'taskkill.exe'), ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore', windowsHide: true, timeout: 5_000,
      })
    } catch {
      // Best-effort tree cleanup
    }
    return
  }
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {
      // Already exited
    }
  }
}

function assertSymlinksContained(rootDir) {
  const resolvedRoot = realpathSync.native(rootDir)
  for (const item of readdirSync(rootDir, { recursive: true, withFileTypes: true })) {
    if (!item.isSymbolicLink()) continue
    const linkPath = join(item.parentPath, item.name)
    const targetPath = realpathSync.native(linkPath)
    assert(
      targetPath === resolvedRoot || targetPath.startsWith(resolvedRoot + sep),
      `Copied bundle symlink escapes isolated root: ${linkPath} -> ${targetPath}`,
    )
  }
}

function run(command, args, env = isolated, cwd = scratch, timeoutMs = 90_000) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, {
      env,
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: !windows,
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let killEscalation
    const timer = setTimeout(() => {
      timedOut = true
      if (windows) {
        killProcessTree(child.pid)
        return
      }
      // Give POSIX children a brief window to cancel detached descendant process groups (D1-R2-05).
      killProcessTree(child.pid, 'SIGTERM')
      killEscalation = setTimeout(() => killProcessTree(child.pid, 'SIGKILL'), 3_000)
      killEscalation.unref?.()
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      if (stdout.length < 4 * 1024 * 1024) stdout += chunk
    })
    child.stderr.on('data', chunk => {
      if (stderr.length < 4 * 1024 * 1024) stderr += chunk
    })
    child.once('error', err => {
      clearTimeout(timer)
      if (killEscalation) clearTimeout(killEscalation)
      killProcessTree(child.pid)
      rejectRun(new Error(`${err.message}\n${stderr}`, { cause: err }))
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (killEscalation) clearTimeout(killEscalation)
      if (timedOut) {
        rejectRun(new Error(`${command} timed out after ${timeoutMs}ms\n${stderr}\n${stdout}`))
        return
      }
      if (code !== 0) {
        rejectRun(new Error(`${command} failed (code=${String(code)}, signal=${String(signal)})\n${stderr}\n${stdout}`))
        return
      }
      resolveRun(stdout.trim())
    })
  })
}

let primaryError
try {
  console.log('Copying unpacked app outside workspace to', isolatedAppRoot)
  cpSync(sourceUnpacked, isolatedAppRoot, { recursive: true, verbatimSymlinks: true })
  assertSymlinksContained(isolatedAppRoot)

  const unpacked = mac ? join(isolatedAppRoot, 'Contents') : isolatedAppRoot
  const executable = join(unpacked, windows ? 'Apsis.exe' : mac ? 'MacOS/Apsis' : 'apsis')
  const resources = join(unpacked, mac ? 'Resources' : 'resources')
  const host = join(resources, 'app.asar', 'host')
  const runtime = join(resources, 'runtime')
  const bin = join(runtime, 'bin')
  const pnpm = join(runtime, 'pnpm/bin/pnpm.mjs')
  const versions = JSON.parse(readFileSync(join(runtime, 'versions.json'), 'utf8'))
  assert.equal(versions.platform, process.platform)
  assert.equal(versions.arch, process.arch)
  assert.equal(versions.pnpmVersion, '11.28.5')
  assert.equal(versions.nodeVersion, '24.22.3')
  verifyRuntime(resources, versions, { packaged: true })
  console.log('Smoke PATH =', isolated.PATH)

  // 1. Out-of-repo Desktop cold boot & UI takeover check
  const userDataDir = join(scratch, 'chromium')
  const desktopStdout = await run(
    executable,
    ['--mode=clean', '--smoke', ...(noSandbox ? ['--no-sandbox'] : [])],
    { ...guiEnv, APSIS_USER_DATA_DIR: userDataDir },
  )
  const marker = '__APSIS_DESKTOP_SMOKE__'
  assert(desktopStdout.includes(marker) && !desktopStdout.includes('token='), 'Invalid desktop smoke output')
  const result = JSON.parse(desktopStdout.split(marker)[1].split(/\r?\n/)[0])
  assert.equal(result.mode, 'clean')
  assert.equal(result.isPackaged, true)
  assert.equal(result.hostRuntimeKind, 'embedded-electron')
  assert.equal(result.bundledPnpmConfigured, true)
  assert.equal(result.hostWorkerPath, join(host, 'lib/ipc-worker.js'))
  assert.equal(result.apsisUiMounted, true)
  assert.equal(result.apsisDesktopProbe.exposed, true)
  assert.equal(result.apsisDesktopProbe.updateState.status, 'disabled')
  assert.equal(result.apsisDesktopProbe.updateState.source, 'auto')
  assert.equal(result.apsisDesktopProbe.updateCheck.status, 'disabled')
  assert.equal(result.apsisDesktopProbe.updateState.currentVersion, versions.apsisVersion)
  const assets = result.apsisDesktopProbe.assets
  assert.equal(assets.length, 4)
  for (const { path, status, type, bytes } of assets) {
    assert(status === 200 && bytes > 512 && /woff2|webp|png|javascript/.test(type), 'Invalid ui-shell resource ' + path)
  }
  console.log('PASS ui-shell fonts, backdrops, brand and artifact runtime served from ASAR')
  assert.deepEqual(result.preloadErrors, [])
  assert.equal(result.trayActive, true)
  assert.equal(result.iconTelemetry.usedFallback, false)
  assert.equal(result.iconTelemetry.oppositeUsedFallback, false)
  assert(result.hostPid > 0 && result.port > 0)
  assert.throws(() => process.kill(result.hostPid, 0), { code: 'ESRCH' })
  assert(!existsSync(result.homeDir), 'Host did not clean its temporary home')
  assert.equal(result.userDataDir, userDataDir)
  console.log(`PASS ${result.pageTitle} | ${result.hostRuntimeKind} | bundled pnpm | PID ${result.hostPid} exited`)

  // 2. Bundled node / pnpm / dsh shims + offline install via BOTH plugin-manager AND dshmarket (P0-01)
  // Resolve the real packaged invocation inside Electron. System Node cannot import ASAR entries.
  const invocation = JSON.parse(await run(executable, [
    '--expose-internals', '--input-type=module', '-e',
    "import {pathToFileURL} from 'node:url'; const {desktopPnpmInvocation} = await import(pathToFileURL(process.argv[1]).href); console.log(JSON.stringify(desktopPnpmInvocation(process.argv[2],process.argv[3])))",
    join(host, 'lib/desktop-pnpm.js'), pnpm, bin,
  ], { ...isolated, ELECTRON_RUN_AS_NODE: '1' }))
  const shimEnv = { ...isolated, ...invocation.env }
  const helper = join(resources, 'app.asar.unpacked/host/node_modules/@apsis-ai/agent-profile/skills/apsis-doc/scripts/apsis-config-helper.mjs')
  const helperHome = join(scratch, 'configuration test')
  const profile = join(helperHome, 'profiles/apsis')
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(profile, 'cordis.patch.yml'), '[]\n')
  const helperArgs = [helper, '--home', helperHome, '--json', 'validate']
  assert.equal(JSON.parse(await run(process.execPath, helperArgs, isolated)).ok, true)
  assert.equal(JSON.parse(await run(executable, ['--expose-internals', ...helperArgs], shimEnv)).ok, true)
  console.log('PASS apsis-doc YAML validation on external and bundled Node')
  const nodeOut = windows
    ? await run(join(system32, 'cmd.exe'), ['/d', '/c', '.\\node.cmd', '--version'], shimEnv, bin)
    : await run(join(bin, 'node'), ['--version'], shimEnv)
  assert.equal(nodeOut, 'v' + versions.nodeVersion)
  const pnpmOut = windows
    ? await run(join(system32, 'cmd.exe'), ['/d', '/c', '.\\pnpm.cmd', '--version'], shimEnv, bin)
    : await run(join(bin, 'pnpm'), ['--version'], shimEnv)
  assert.equal(pnpmOut, versions.pnpmVersion)
  const dshVersion = windows
    ? await run(join(system32, 'cmd.exe'), ['/d', '/c', '.\\dsh.cmd', '--version'], shimEnv, bin)
    : await run(join(bin, 'dsh'), ['--version'], shimEnv)
  assert(dshVersion.length > 0, 'dsh shim did not return a version')
  // Verify stateful packaged `dsh` fails closed when DSH_HOME is unset and never creates ~/.dsh (D1-R3-01)
  await assert.rejects(
    () => (windows
      ? run(join(system32, 'cmd.exe'), ['/d', '/c', '.\\dsh.cmd', 'plugin', '--profile', 'apsis', 'list'], shimEnv, bin)
      : run(join(bin, 'dsh'), ['plugin', '--profile', 'apsis', 'list'], shimEnv)),
    /explicit isolated DSH_HOME/,
  )
  assert(!existsSync(join(isolatedHome, '.dsh')), 'Packaged dsh touched ~/.dsh when DSH_HOME was unset')
  console.log(`PASS shims: node ${nodeOut} | pnpm ${pnpmOut} | dsh ${dshVersion} (isolated-home guard verified)`)

  // Build a tiny offline synthetic plugin tarball using the shipped pnpm
  const pluginSrc = join(scratch, 'local plugin')
  const tarballDir = join(scratch, 'tarballs')
  const pluginName = 'apsis-smoke-plugin'
  mkdirSync(pluginSrc)
  mkdirSync(tarballDir)
  writeFileSync(join(pluginSrc, 'pnpm-workspace.yaml'), 'autoInstallPeers: false\noffline: true\nupdateNotifier: false\nstoreDir: .store\n')
  writeFileSync(join(pluginSrc, 'package.json'), JSON.stringify({ name: pluginName, version: '1.0.0', main: 'index.js' }))
  writeFileSync(join(pluginSrc, 'index.js'), 'module.exports = "installed"')
  await run(invocation.command, [...invocation.args, 'pack', '--pack-destination', tarballDir], shimEnv, pluginSrc)
  const tarballPath = join(tarballDir, `${pluginName}-1.0.0.tgz`)
  assert(existsSync(tarballPath), 'Failed to pack synthetic plugin tarball')

  // 2a. Verify real dsh-plugin-manager `runProfilePnpm` AND `dshmarket.probePnpm()` + `dshmarket.runDshPlugin('apsis', ...)`
  const marketHome = join(scratch, 'market-dsh-home')
  const pmHome = join(scratch, 'pm-dsh-home')
  const marketProfile = join(marketHome, 'profiles', 'apsis')
  const pmProfile = join(pmHome, 'profiles', 'apsis')
  for (const [dir, offline] of [[pmProfile, true], [marketProfile, false]]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'apsis-profile-smoke',
      private: true,
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@apsis-ai/bundle-app'] } },
    }, null, 2))
    writeFileSync(
      join(dir, 'pnpm-workspace.yaml'),
      `packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n${offline ? 'offline: true\n' : ''}updateNotifier: false\nstoreDir: .store\n`,
    )
  }

  const dispatchOut = await run(
    executable,
    [
      '--expose-internals',
      '--input-type=module',
      '-e',
      `
        import assert from 'node:assert/strict'
        import { createHash } from 'node:crypto'
        import { readFileSync } from 'node:fs'
        import { createServer } from 'node:http'
        import { createRequire } from 'node:module'
        import { join } from 'node:path'
        import { pathToFileURL } from 'node:url'
        const [hostDir, pnpmEntry, binDir, marketHomeDir, pmHomeDir, tgzPath, pluginPkg] = process.argv.slice(1)
        const hostReq = createRequire(join(hostDir, 'package.json'))
        const { desktopPnpmInvocation } = await import(pathToFileURL(join(hostDir, 'lib/desktop-pnpm.js')).href)
        const invocation = desktopPnpmInvocation(pnpmEntry, binDir, process.execPath, process.env.PATH ?? '')
        const pmAbort = new AbortController()
        let activeMarketCli = null
        const cancelRunningInstalls = () => {
          pmAbort.abort(new Error('smoke install cancelled'))
          activeMarketCli?.cancelActive?.()
        }
        process.once('SIGTERM', cancelRunningInstalls)
        process.once('SIGINT', cancelRunningInstalls)

        // (a) plugin-manager operations path (offline tarball install with bounded AbortSignal)
        process.env.DSH_HOME = pmHomeDir
        const pmOps = await import(pathToFileURL(hostReq.resolve('@deepseek-ai/dsh-plugin-manager/operations')).href)
        const pmTimer = setTimeout(() => pmAbort.abort(new Error('plugin-manager smoke timeout')), 45_000)
        const pmRes = await pmOps.runProfilePnpm(
          { profile: 'apsis', dir: join(pmHomeDir, 'profiles', 'apsis'), installAnchor: join(hostDir, 'package.json'), cwd: pmHomeDir },
          ['add', '--offline', tgzPath],
          { ...invocation, execution: 'service', outputBytes: 16384, signal: pmAbort.signal },
        ).finally(() => clearTimeout(pmTimer))
        assert.equal(pmRes.exitCode, 0, 'plugin-manager runProfilePnpm failed: ' + (pmRes.output ?? ''))
        assert.equal(readFileSync(join(pmHomeDir, 'profiles', 'apsis', 'node_modules', pluginPkg, 'index.js'), 'utf8'), 'module.exports = "installed"')

        // (b) dshmarket CLI dispatch path (probePnpm + runDshPlugin against loopback-only mock registry)
        const tgzBytes = readFileSync(tgzPath)
        const shasum = createHash('sha1').update(tgzBytes).digest('hex')
        const integrity = 'sha512-' + createHash('sha512').update(tgzBytes).digest('base64')
        const registry = createServer((req, res) => {
          const address = registry.address()
          const base = 'http://127.0.0.1:' + String(address.port)
          if (req.url === '/' + pluginPkg || req.url === '/' + encodeURIComponent(pluginPkg)) {
            const manifest = {
              name: pluginPkg,
              'dist-tags': { latest: '1.0.0' },
              time: { '1.0.0': '2020-01-01T00:00:00.000Z' },
              versions: {
                '1.0.0': {
                  name: pluginPkg,
                  version: '1.0.0',
                  main: 'index.js',
                  dist: {
                    tarball: base + '/tarball.tgz',
                    shasum,
                    integrity,
                  },
                },
              },
            }
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify(manifest))
            return
          }
          if (req.url === '/tarball.tgz') {
            res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(tgzBytes.length) })
            res.end(tgzBytes)
            return
          }
          res.writeHead(404)
          res.end('not found')
        })
        await new Promise((resolveListen, rejectListen) => {
          registry.once('error', rejectListen)
          registry.listen(0, '127.0.0.1', resolveListen)
        })
        try {
          const registryUrl = 'http://127.0.0.1:' + String(registry.address().port) + '/'
          process.env.DSH_HOME = marketHomeDir
          process.env.DSH_MARKET_INSTALL_TIMEOUT_MS = '45000'
          process.env.npm_config_registry = registryUrl
          process.env.PNPM_CONFIG_REGISTRY = registryUrl
          const dshCli = await import(pathToFileURL(join(hostDir, 'node_modules/dshmarket/lib/dsh-cli.js')).href)
          activeMarketCli = dshCli
          dshCli.setHostPackageManager(invocation)
          assert.equal(await dshCli.probePnpm(), true, 'dshmarket.probePnpm() returned false')
          const marketRes = await dshCli.runDshPlugin('apsis', ['add', pluginPkg + '@1.0.0'])
          assert.equal(marketRes.exitCode, 0, 'dshmarket.runDshPlugin failed: ' + marketRes.stderr + '\\n' + marketRes.stdout)
          assert.equal(readFileSync(join(marketHomeDir, 'profiles', 'apsis', 'node_modules', pluginPkg, 'index.js'), 'utf8'), 'module.exports = "installed"')
          console.log('MARKET_AND_PM_OK')
        } finally {
          activeMarketCli?.cancelActive?.()
          await new Promise(resolveClose => registry.close(() => resolveClose()))
        }
      `,
      host,
      pnpm,
      bin,
      marketHome,
      pmHome,
      tarballPath,
      pluginName,
    ],
    { ...isolated, ELECTRON_RUN_AS_NODE: '1' },
    scratch,
    120_000,
  )
  assert(dispatchOut.includes('MARKET_AND_PM_OK'))
  console.log('PASS plugin-manager AND dshmarket offline plugin install under stripped PATH')

  // 3. Native module checks (real flock lock/unlock, sharp PNG roundtrip, FTS5, ONNX, PTY, and zero dev-dep leakage)
  const nativeOut = await run(
    executable,
    [
      '--expose-internals',
      '-e',
      `
        const assert = require('node:assert/strict')
        const fs = require('node:fs')
        const path = require('node:path')
        const load = require('node:module').createRequire(process.argv[1])

        // Verify out-of-repo isolation: devDependencies must NOT be resolvable (P2-02)
        for (const devPkg of ['tsx', 'typescript', 'vitest', 'playwright-core', 'electron-builder', '@electron/asar']) {
          assert.throws(() => load.resolve(devPkg), /Cannot find module/, 'Dev dependency leaked: ' + devPkg)
        }

        // SQLite + FTS5
        const db = new (require('node:sqlite').DatabaseSync)(':memory:')
        db.exec('CREATE VIRTUAL TABLE docs USING fts5(body)')
        db.close()

        // ONNX Runtime, tokenizers, koffi
        for (const name of ['onnxruntime-node', '@huggingface/tokenizers', 'koffi']) load(name)

        // Sharp PNG encode/decode roundtrip + @deepseek-ai/node-addon-system/flock (P2-01)
        const sharp = load('sharp')
        const flock = load('@deepseek-ai/node-addon-system/flock')
        ;(async () => {
          const rg = await load('@deepseek-ai/dsh-util-ripgrep').resolveRgPath()
          assert(rg.includes('app.asar.unpacked' + path.sep))
          const version = require('node:child_process').execFileSync(rg, ['--version'], { encoding: 'utf8', windowsHide: true })
          assert.match(version, /^ripgrep /)
          const lockFile = path.join(process.argv[2], 'flock-smoke.lock')
          const fd = fs.openSync(lockFile, 'w+')
          try {
            if (process.platform === 'linux' || process.platform === 'darwin') {
              await flock.tryLockExclusive(fd)
            } else {
              await assert.rejects(() => flock.tryLockExclusive(fd), { code: 'ERR_FLOCK_UNSUPPORTED_PLATFORM' })
            }
          } finally {
            fs.closeSync(fd)
          }

          if (process.platform === 'linux') {
            assert(sharp.versions.emscripten, 'Expected @img/sharp-wasm32 on Linux Electron')
          }
          const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 12, g: 34, b: 56, alpha: 1 } } }).png().toBuffer()
          const meta = await sharp(png).metadata()
          assert.equal(meta.width, 2)
          assert.equal(meta.height, 2)

          const win = process.platform === 'win32'
          if (win) load('node-pty/lib/utils').loadNativeModule('conpty_console_list')
          const pty = load('node-pty').spawn(win ? process.env.ComSpec : '/bin/sh',
            win ? ['/d', '/c', 'echo APSIS_PTY_OK'] : ['-c', 'echo APSIS_PTY_OK'], { useConptyDll: win })
          let received = ''
          pty.onData(data => { received += data })
          pty.onExit(({ exitCode }) => {
            if (win) pty.kill()
            if (exitCode || !received.includes('APSIS_PTY_OK')) {
              console.error('PTY failed ' + exitCode)
              process.exit(1)
            }
            console.log('NATIVE_ALL_OK')
          })
        })().catch(err => {
          console.error(err)
          process.exit(1)
        })
      `,
      join(host, 'package.json'),
      scratch,
    ],
    { ...isolated, ELECTRON_RUN_AS_NODE: '1' },
  )
  assert(nativeOut.includes('NATIVE_ALL_OK'))
  console.log('PASS native modules (FTS5, ONNX, tokenizers, koffi, flock, sharp PNG, ripgrep, PTY) + zero dev-dep leakage')

  // 4. Optional cross-platform real Electron UI screenshots (Windows / Linux xvfb / macOS CI)
  if (screenshotsDir) {
    const { _electron: electron } = await import('playwright-core')
    const outDir = resolve(screenshotsDir)
    mkdirSync(outDir, { recursive: true })
    const shotUserData = join(scratch, 'chromium-screenshots')
    mkdirSync(shotUserData, { recursive: true })
    const pageErrors = []
    let appInstance
    try {
      appInstance = await electron.launch({
        executablePath: executable,
        cwd: scratch,
        timeout: 60_000,
        args: [
          '--mode=clean',
          '--no-hotkey',
          '--quit-on-close',
          `--user-data-dir=${shotUserData}`,
          ...(noSandbox ? ['--no-sandbox'] : []),
        ],
        env: { ...guiEnv, APSIS_USER_DATA_DIR: shotUserData },
      })
      const page = await appInstance.firstWindow({ timeout: 60_000 })
      page.setDefaultTimeout(60_000)
      page.on('pageerror', err => pageErrors.push(err instanceof Error ? err.message : String(err)))
      await page.locator('[data-apsis-left-rail]').waitFor()
      const prefix = `${process.platform}-${process.arch}`
      await page.screenshot({ path: join(outDir, `${prefix}-home.png`), animations: 'disabled' })
      console.log(`Captured ${prefix}-home.png`)
      await page.locator('[data-apsis-rail-id="settings"]').click({ noWaitAfter: true })
      const systemNav = page.locator('[data-apsis-settings-nav-item="system"]')
      await systemNav.waitFor()
      await systemNav.click({ noWaitAfter: true })
      await page.getByTestId('settings-app-updates').waitFor()
      await page.getByTestId('settings-update-source').waitFor()
      await page.screenshot({ path: join(outDir, `${prefix}-settings-system.png`), animations: 'disabled' })
      assert.deepEqual(pageErrors, [], `Renderer page errors during packaged screenshot pass: ${pageErrors.join('; ')}`)
      console.log(`PASS packaged UI screenshots saved to ${outDir} (${prefix}-home.png, ${prefix}-settings-system.png)`)
    } finally {
      if (appInstance) await appInstance.close()
    }
  }
} catch (err) {
  primaryError = err
} finally {
  assert.equal(dirname(scratch), realpathSync(tmpdir()))
  let cleanupError
  for (let attempt = 0; attempt < 15; attempt += 1) {
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 })
      cleanupError = undefined
      break
    } catch (err) {
      cleanupError = err
      await new Promise(r => setTimeout(r, 350))
    }
  }
  if (primaryError) {
    if (cleanupError) console.error('WARN scratch cleanup failed after primary error:', cleanupError.message)
    throw primaryError
  }
  if (cleanupError) throw cleanupError
}
assert(!existsSync(scratch))
console.log('PASS temporary data removed')
