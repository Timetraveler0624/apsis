import assert from 'node:assert/strict'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { extractFile, listPackage, statFile, uncache } from '@electron/asar'
import { keepRuntimeFile, supportsTarget } from './runtime-file-policy.mjs'

const forbidden = new Set(['vitest', 'tsx', 'playwright-core', 'electron', 'electron-builder', '@electron/asar', 'typescript'])

function* diskFiles(root, dir, platform) {
  const tree = join(root, dir)
  assert(lstatSync(tree).isDirectory(), 'Missing runtime directory ' + dir)
  for (const item of readdirSync(tree, { recursive: true, withFileTypes: true })) {
    const file = join(item.parentPath, item.name)
    assert(!item.isSymbolicLink(), 'Linked runtime path ' + file)
    if (!item.isFile()) continue
    const path = relative(tree, file).replaceAll('\\', '/')
    const resRel = join('resources', dir, path)
    if (platform === 'win32') assert(resRel.length <= 195, 'Windows MAX_PATH risk: ' + resRel)
    yield dir + '/' + path
  }
}

/** Compare the ASAR header with the physical files. A record alone doesn't prove a binary shipped. */
function archivedFiles(root, platform) {
  const archive = join(root, 'app.asar')
  assert(lstatSync(archive).isFile())
  assert(!existsSync(join(root, 'host')), 'Loose resources/host must not ship')
  const physical = new Set(diskFiles(root, 'app.asar.unpacked', platform))
  const files = new Set()
  uncache(archive)
  for (const name of listPackage(archive)) {
    const path = name.replaceAll('\\', '/').replace(/^\//, '')
    const entry = statFile(archive, join(path), false)
    assert(!('link' in entry), 'Linked ASAR path ' + path)
    if ('files' in entry) continue
    files.add(path)
    if (entry.unpacked) {
      assert(physical.delete('app.asar.unpacked/' + path), 'Missing physical file ' + path)
      assert.equal(lstatSync(join(archive + '.unpacked', path)).size, entry.size, 'Truncated file ' + path)
    }
    if (/\.(?:node|dll|exe|dylib|so(?:\..*)?)$|\/(?:spawn-helper|landlock-run)$/i.test(path)
      || /^assets\/icons\/|\/@vscode\/ripgrep[^/]*\/|\/@deepseek-ai\/(?:libreoffice-kit-[^/]+\/|(?:dsh-cua-[^/]+|dsh-app-cast)\/native\/bin\/)|\/skills\/apsis-doc\//.test(path)) {
      assert(entry.unpacked, 'Must be unpacked: ' + path)
    }
    if (path.startsWith('node_modules/') && path.endsWith('/package.json')) {
      assert(!forbidden.has(JSON.parse(extractFile(archive, join(path))).name), 'Desktop development dependency ' + path)
    }
  }
  assert.equal(physical.size, 0, 'Unexpected physical file ' + physical.values().next().value)
  for (const path of ['lib/main.js', 'lib/preload.cjs', 'assets/icons/icon.ico', 'node_modules/electron-updater/out/main.js',
    'host/lib/ipc-worker.js', 'host/lib/dsh-cli-entry.js', 'host/node_modules/@apsis-ai/ui-shell/lib/client.browser.js']) {
    assert(files.has(path), 'Missing ASAR entry ' + path)
    if (!path.startsWith('assets/')) assert(!statFile(archive, join(path)).unpacked, 'Unexpected loose file ' + path)
  }
  return files
}

/** Run the same production graph and patch checks before packaging and from the shipped archive. */
export function verifyRuntime(root, target, { packaged = false, stagingDir } = {}) {
  const { platform, arch } = target
  const archive = join(root, 'app.asar')
  const inventory = packaged ? archivedFiles(root, platform) : new Set(diskFiles(root, 'host', platform))
  for (const file of diskFiles(root, 'runtime', platform)) inventory.add(file)
  if (packaged && stagingDir) {
    for (const tree of ['host', 'runtime']) {
      for (const file of diskFiles(stagingDir, tree, platform)) {
        if (!file.endsWith('/.gitkeep')) assert(inventory.has(file), 'Staged file omitted from product: ' + file)
      }
    }
  }
  const read = path => packaged && !path.startsWith('runtime/')
    ? extractFile(archive, join(path)).toString('utf8')
    : readFileSync(join(root, path), 'utf8')
  const modules = 'host/node_modules/'
  const directories = prefix => {
    const base = prefix + '/'
    const names = new Set()
    for (const path of inventory) {
      const end = path.indexOf('/', base.length)
      if (end !== -1 && path.startsWith(base)) names.add(path.slice(base.length, end))
    }
    return [...names].sort()
  }
  const tag = platform + '-' + arch
  const expected = [
    'host/lib/ipc-worker.js', 'host/lib/dsh-cli-entry.js', 'host/package.json', 'runtime/versions.json',
    'runtime/pnpm/LICENSE', 'runtime/pnpm/bin/pnpm.mjs', 'runtime/pnpm/dist/pnpm.mjs',
    'runtime/bin/node', 'runtime/bin/node.cmd',
    'runtime/bin/pnpm', 'runtime/bin/pnpm.cmd',
    'runtime/bin/dsh', 'runtime/bin/dsh.cmd',
  ]
  const files = [
    '@apsis-ai/bundle-app/cordis.patch.yml', '@apsis-ai/agent-profile/skills/apsis-doc/SKILL.md',
    '@apsis-ai/agent-profile/skills/apsis-doc/scripts/apsis-config-helper.mjs',
    '@vscode/ripgrep-' + tag + '/bin/' + (platform === 'win32' ? 'rg.exe' : 'rg'),
    '@apsis-ai/ui-shell/lib/client.browser.js',
    '@apsis-ai/ui-shell/lib/artifact-runtimes/mermaid.min.js',
    '@apsis-ai/ui-shell/lib/artifact-runtimes/sucrase.min.js',
    '@apsis-ai/ui-shell/lib/artifact-runtimes/react.production.min.js',
    '@apsis-ai/ui-shell/lib/artifact-runtimes/react-dom.production.min.js',
    '@apsis-ai/ui-shell/LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt',
    '@deepseek-ai/dsh/lib/bin.js',
    '@deepseek-ai/libreoffice-kit-' + tag + (platform === 'linux' ? '-glibc' : '') + '/prebuilds.json',
    '@koromix/koffi-' + tag + '/package.json', '@vscode/ripgrep-' + tag + '/package.json',
  ]
  if (platform === 'linux') {
    files.push(
      '@deepseek-ai/node-addon-system-' + tag + '/bin/landlock-run',
      '@img/sharp-wasm32/package.json',
      '@img/sharp-wasm32/index.cjs',
    )
  }
  if (platform !== 'win32') files.push('@deepseek-ai/node-addon-system-' + tag + '/package.json')
  // Linux node-pty uses forkpty() and ships only pty.node; spawn-helper exists on darwin only.
  const pty = platform === 'win32'
    ? ['conpty.node', 'conpty_console_list.node', 'conpty/conpty.dll', 'conpty/OpenConsole.exe']
    : platform === 'darwin'
      ? ['pty.node', 'spawn-helper']
      : ['pty.node']
  for (const file of pty) files.push('node-pty/prebuilds/' + tag + '/' + file)
  const onnx = JSON.parse(read(modules + 'onnxruntime-node/package.json'))
  const common = JSON.parse(read(modules + 'onnxruntime-common/package.json'))
  assert.equal(onnx.version, common.version, 'Mismatched ONNX Runtime packages')
  const napiDirs = directories(modules + 'onnxruntime-node/bin')
  assert(napiDirs.length && napiDirs.every(name => /^napi-v\d+$/.test(name)), 'Missing ONNX prebuilds')
  for (const napi of napiDirs) {
    const base = 'onnxruntime-node/bin/' + napi
    assert.deepEqual(directories(modules + base), [platform], 'Unexpected ONNX platform')
    assert.deepEqual(directories(modules + base + '/' + platform), [arch], 'Unexpected ONNX architecture')
    files.push([base, platform, arch, 'onnxruntime_binding.node'].join('/'))
  }
  const workspace = directories(modules + '@apsis-ai')
  assert.equal(workspace.length, 11, 'Incomplete Apsis plugin deployment')
  for (const name of workspace) files.push('@apsis-ai/' + name + '/lib/index.js')
  for (const file of [...expected, ...files.map(name => 'host/node_modules/' + name)]) {
    assert(inventory.has(file), 'Missing runtime file ' + file)
  }
  if (platform === 'linux') {
    const sharpPkg = JSON.parse(read(modules + 'sharp/package.json'))
    const sharpWasmPkg = JSON.parse(read(modules + '@img/sharp-wasm32/package.json'))
    assert.equal(sharpWasmPkg.version, sharpPkg.version, 'Mismatched @img/sharp-wasm32 and sharp versions')
  }
  // Verify POSIX shims never depend on external PATH utilities such as `dirname` (D1-R2-01).
  for (const shim of ['runtime/bin/node', 'runtime/bin/pnpm', 'runtime/bin/dsh']) {
    const content = read(shim)
    assert(!/\bdirname\b/.test(content), `POSIX shim ${shim} must not depend on external dirname`)
  }
  for (const shim of ['runtime/bin/dsh', 'runtime/bin/dsh.cmd']) {
    assert.match(read(shim), /app\.asar[\\/]host[\\/]lib[\\/]dsh-cli-entry\.js/)
  }
  const loTargets = directories(modules + '@deepseek-ai/libreoffice-kit/frame-forwarding/prebuilds')
  assert(loTargets.every(entry => entry === tag), 'Foreign libreoffice-kit prebuilds: ' + loTargets.join(', '))
  if (platform !== 'win32') {
    for (const execFile of ['runtime/bin/node', 'runtime/bin/pnpm', 'runtime/bin/dsh']) {
      assert((lstatSync(join(root, execFile)).mode & 0o111) !== 0, 'Missing execute bit on ' + execFile)
    }
    for (const path of files.filter(name => /\/(?:rg|landlock-run|spawn-helper)$/.test(name))) {
      const file = join(root, packaged ? 'app.asar.unpacked' : '', modules, path)
      assert((lstatSync(file).mode & 0o111) !== 0, 'Missing execute bit on ' + path)
    }
  }
  assert.match(read(modules + '@deepseek-ai/dsh-base/cordis.patch.yml'), /@apsis-ai\/llm-pi/)
  assert.match(read(modules + 'node-pty/lib/unixTerminal.js'), /DSH_NODE_PTY_SPAWN_HELPER/)
  assert.match(read(modules + 'node-pty/lib/windowsPtyAgent.js'), /Start draining even when/)
  const singletons = new Map([['@deepseek-ai/cordis', '4.2.1'], ['react', '19.3.1']])
  for (const file of inventory) {
    const host = file.startsWith('host/')
    if (!host && !file.startsWith('runtime/')) continue
    const path = file.slice(file.indexOf('/') + 1)
    if (host && path.startsWith('node_modules/')) {
      assert(keepRuntimeFile(path, target), 'Disallowed runtime entry ' + path)
    }
    if (!/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(path)) continue
    const pkg = JSON.parse(read(file))
    assert(supportsTarget(pkg, target) && keepRuntimeFile(path, target), 'Foreign package ' + path)
    if (host) {
      assert(!forbidden.has(pkg.name), 'Development dependency ' + path)
      if (pkg.name === '@deepseek-ai/cordis' || pkg.name === 'react') {
        assert.equal(pkg.version, singletons.get(pkg.name), 'Duplicate or incorrect version of ' + pkg.name)
        singletons.delete(pkg.name)
      }
    }
  }
  assert.equal(singletons.size, 0, 'Missing Cordis or React')
  if (packaged) uncache(archive)
}
