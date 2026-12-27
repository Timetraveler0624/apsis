import { describe, expect, it } from 'vitest'
import { keepRuntimeFile, supportsTarget } from '../scripts/runtime-file-policy.mjs'

const windows = { platform: 'win32', arch: 'x64' }
const mac = { platform: 'darwin', arch: 'arm64' }
const intelMac = { platform: 'darwin', arch: 'x64' }
const linux = { platform: 'linux', arch: 'x64' }

describe('desktop production files', () => {
  it('drops install metadata, declarations, debug symbols and build output at any depth', () => {
    for (const entry of ['.bin/cli', '.pnpm/a', '.modules.yaml', '.pnpm-workspace-state-v1.json',
      'index.js.map', 'a.d.ts', 'b.d.mts', 'c.d.cts', 'lib.tsbuildinfo', 'foo.pdb', 'bar.lib', 'helper.log']) {
      expect(keepRuntimeFile('a/node_modules/b/' + entry, windows), entry).toBe(false)
    }
    expect(keepRuntimeFile('fs-ext/build/Release/fs_ext.node', linux)).toBe(true)
    for (const entry of ['binding.sln', 'Release/obj/file.o', 'config.gypi', 'Debug/fs_ext.exp']) {
      expect(keepRuntimeFile('fs-ext/build/' + entry, linux)).toBe(false)
    }
  })

  it('keeps workspace assets and notices, and preserves third-party runtime source', () => {
    for (const dir of ['src', 'test', 'tests', 'eval', 'showcase']) {
      expect(keepRuntimeFile('host\\node_modules\\@apsis-ai\\memory\\' + dir + '\\x.js', windows)).toBe(false)
    }
    for (const file of ['lib/main.js', 'locale/en.json', 'assets/a', 'skills/apsis-doc/SKILL.md', 'presets/p.yml',
      'cordis.patch.yml', 'LICENSES/MIT', 'THIRD_PARTY_NOTICES.md', 'LICENSE', 'package.json']) {
      expect(keepRuntimeFile('@apsis-ai/ui-shell/' + file, windows), file).toBe(true)
    }
    expect(keepRuntimeFile('debug/src/index.js', windows)).toBe(true)
  })

  it.each([windows, mac, intelMac, linux])('keeps exactly the selected native target on $platform-$arch', target => {
    for (const { platform, arch } of [windows, mac, intelMac, linux, { platform: 'win32', arch: 'arm64' }]) {
      const expected = target.platform === platform && target.arch === arch
      const tag = platform + '-' + arch
      for (const name of ['@koromix/koffi-', '@vscode/ripgrep-', '@deepseek-ai/node-addon-system-',
        '@deepseek-ai/libreoffice-kit-', '@deepseek-ai/libreoffice-kit/frame-forwarding/prebuilds/', 'node-pty/prebuilds/']) {
        expect(keepRuntimeFile('p/node_modules/' + name + tag + '/binary', target)).toBe(expected)
      }
      expect(keepRuntimeFile('onnxruntime-node/bin/napi-v6/' + platform + '/' + arch + '/binding.node', target))
        .toBe(expected)
    }
    expect(keepRuntimeFile('@deepseek-ai/libreoffice-kit-linux-x64-glibc/program', target)).toBe(target === linux)
    expect(keepRuntimeFile('@deepseek-ai/dsh-cua-macos/native/bin/darwin-arm64/app', target)).toBe(target === mac)
    expect(keepRuntimeFile('@deepseek-ai/dsh-cua-windows/native/bin/win-x64/helper.exe', target)).toBe(target === windows)
    expect(keepRuntimeFile('@deepseek-ai/dsh-cua-linux', target)).toBe(target === linux)
    expect(keepRuntimeFile('@deepseek-ai/dsh-cua-windows/native/bin/win-arm64', target)).toBe(false)
    expect(keepRuntimeFile('node-pty/third_party/conpty/v1/win10-x64', target)).toBe(false)
    expect(keepRuntimeFile('@mixmark-io/domino/test/w3c.js', target)).toBe(false)
    expect(keepRuntimeFile('@mixmark-io/domino/.yarn/releases/yarn.cjs', target)).toBe(false)
    expect(keepRuntimeFile('@mixmark-io/domino/lib/index.js', target)).toBe(true)
    // Linux Electron builds replace native sharp-linux-* with @img/sharp-wasm32 to avoid GLib SIGSEGV.
    expect(keepRuntimeFile('@img/sharp-linux-x64/sharp.node', target)).toBe(target !== linux)
    expect(keepRuntimeFile('@img/sharp-libvips-linux-x64/lib/libvips-cpp.so.42', target)).toBe(target !== linux)
    expect(keepRuntimeFile('@img/sharp-wasm32/lib/sharp-wasm32-0.35.5.node.wasm', target)).toBe(true)
  })

  it('preserves ConPTY beside its native modules and drops foreign ONNX directories before descent', () => {
    for (const file of ['conpty.node', 'conpty_console_list.node', 'conpty/conpty.dll', 'conpty/OpenConsole.exe']) {
      expect(keepRuntimeFile('node-pty/prebuilds/win32-x64/' + file, windows)).toBe(true)
    }
    expect(keepRuntimeFile('node-pty/prebuilds/win32-x64/conpty.pdb', windows)).toBe(false)
    expect(keepRuntimeFile('onnxruntime-node/bin/napi-v9/linux', windows)).toBe(false)
    expect(keepRuntimeFile('onnxruntime-node/bin/napi-v9/win32/arm64', windows)).toBe(false)
    expect(keepRuntimeFile('onnxruntime-node/bin/napi-v9/win32', windows)).toBe(true)
  })

  it('checks both os and cpu constraints of bundled native packages', () => {
    expect(supportsTarget({}, windows)).toBe(true)
    expect(supportsTarget({ os: ['darwin'], cpu: ['x64'] }, windows)).toBe(false)
    expect(supportsTarget({ os: ['win32'], cpu: ['arm64'] }, windows)).toBe(false)
    expect(supportsTarget({ os: ['!linux'], cpu: ['arm64', 'x64'] }, windows)).toBe(true)
    expect(supportsTarget({ os: ['!win32'] }, windows)).toBe(false)
  })
})
