import assert from 'node:assert/strict'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { keepRuntimeFile, supportsTarget } from './runtime-file-policy.mjs'

const read = file => readFileSync(file, 'utf8')
const directories = path => readdirSync(path, { withFileTypes: true })
  .filter(item => item.isDirectory()).map(item => item.name)

/** Applied both to staging and to the final, unpacked electron-builder resources. */
export function verifyRuntime(root, target) {
  const { platform, arch } = target
  const modules = join(root, 'host', 'node_modules')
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
  if (platform !== 'win32') files.push('@deepseek-ai/node-addon-system-' + tag + '/package.json')
  // Linux node-pty uses forkpty() and ships only pty.node; spawn-helper exists on darwin only.
  const pty = platform === 'win32'
    ? ['conpty.node', 'conpty_console_list.node', 'conpty/conpty.dll', 'conpty/OpenConsole.exe']
    : platform === 'darwin'
      ? ['pty.node', 'spawn-helper']
      : ['pty.node']
  for (const file of pty) files.push('node-pty/prebuilds/' + tag + '/' + file)
  const onnx = JSON.parse(read(join(modules, 'onnxruntime-node/package.json')))
  const common = JSON.parse(read(join(modules, 'onnxruntime-common/package.json')))
  assert.equal(onnx.version, common.version, 'Mismatched ONNX Runtime packages')
  const napiDirs = directories(join(modules, 'onnxruntime-node/bin'))
  assert(napiDirs.length && napiDirs.every(name => /^napi-v\d+$/.test(name)), 'Missing ONNX prebuilds')
  for (const napi of napiDirs) {
    const base = 'onnxruntime-node/bin/' + napi
    assert.deepEqual(directories(join(modules, base)), [platform], 'Unexpected ONNX platform')
    assert.deepEqual(directories(join(modules, base, platform)), [arch], 'Unexpected ONNX architecture')
    files.push([base, platform, arch, 'onnxruntime_binding.node'].join('/'))
  }
  const workspace = directories(join(modules, '@apsis-ai'))
  assert.equal(workspace.length, 11, 'Incomplete Apsis plugin deployment')
  for (const name of workspace) files.push('@apsis-ai/' + name + '/lib/index.js')
  for (const file of [...expected, ...files.map(name => 'host/node_modules/' + name)]) {
    const st = lstatSync(join(root, file))
    assert(st.isFile(), 'Missing runtime file ' + file)
  }
  // Verify POSIX shims never depend on external PATH utilities such as `dirname` (D1-R2-01).
  for (const shim of ['runtime/bin/node', 'runtime/bin/pnpm', 'runtime/bin/dsh']) {
    const content = read(join(root, shim))
    assert(!/\bdirname\b/.test(content), `POSIX shim ${shim} must not depend on external dirname`)
  }
  const loPrebuilds = join(modules, '@deepseek-ai/libreoffice-kit/frame-forwarding/prebuilds')
  if (existsSync(loPrebuilds)) {
    const loTargets = directories(loPrebuilds)
    assert(loTargets.every(entry => entry === tag), `Foreign libreoffice-kit prebuilds present: ${loTargets.join(', ')}`)
  }
  if (platform !== 'win32') {
    for (const execFile of ['runtime/bin/node', 'runtime/bin/pnpm', 'runtime/bin/dsh']) {
      assert((lstatSync(join(root, execFile)).mode & 0o111) !== 0, 'Missing execute bit on ' + execFile)
    }
    if (platform === 'darwin') {
      const helper = 'host/node_modules/node-pty/prebuilds/' + tag + '/spawn-helper'
      assert((lstatSync(join(root, helper)).mode & 0o111) !== 0, 'Missing execute bit on ' + helper)
    }
  }
  assert.match(read(join(modules, '@deepseek-ai/dsh-base/cordis.patch.yml')), /@apsis-ai\/llm-pi/)
  assert.match(read(join(modules, 'node-pty/lib/unixTerminal.js')), /DSH_NODE_PTY_SPAWN_HELPER/)
  assert.match(read(join(modules, 'node-pty/lib/windowsPtyAgent.js')), /Start draining even when/)
  const singletons = new Map([['@deepseek-ai/cordis', '4.2.1'], ['react', '19.3.1']])
  const forbidden = new Set(['vitest', 'tsx', 'playwright-core', 'electron', 'typescript'])
  const maxWinRelLen = 195
  for (const dir of ['host', 'runtime']) {
    const tree = join(root, dir)
    assert(lstatSync(tree).isDirectory())
    for (const item of readdirSync(tree, { recursive: true, withFileTypes: true })) {
      const file = join(item.parentPath, item.name)
      assert(!item.isSymbolicLink(), 'Linked runtime path ' + file)
      if (platform === 'win32') {
        const resRel = join('resources', dir, relative(tree, file))
        assert(resRel.length <= maxWinRelLen, `Windows MAX_PATH risk (${resRel.length} > ${maxWinRelLen}): ${resRel}`)
      }
      const path = relative(tree, file).replaceAll('\\', '/')
      if (dir === 'host' && (path.startsWith('node_modules/') || path.includes('/node_modules/'))) {
        assert(keepRuntimeFile(path, target), 'Disallowed runtime entry ' + path)
      }
      if (item.name !== 'package.json' || !item.isFile()) continue
      if (!/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(path)) continue
      const pkg = JSON.parse(read(file))
      assert(supportsTarget(pkg, target) && keepRuntimeFile(path, target), 'Foreign package ' + path)
      if (dir === 'host') {
        assert(!forbidden.has(pkg.name), 'Development dependency ' + path)
        if (pkg.name === '@deepseek-ai/cordis' || pkg.name === 'react') {
          assert.equal(pkg.version, singletons.get(pkg.name), 'Duplicate or incorrect version of ' + pkg.name)
          singletons.delete(pkg.name)
        }
      }
    }
  }
  assert.equal(singletons.size, 0, 'Missing Cordis or React')
}
