import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { verifyRuntime } from './scripts/verify-runtime.mjs'
import { writeWindowsPayload } from './scripts/windows-payload.mjs'
import { updateFeed } from './src/update-source.ts'

const require = createRequire(import.meta.url)
const prepared = '.packaging/${platform}-${arch}'

function probeElectronTarget(binary) {
  return JSON.parse(execFileSync(binary, [
    '-p',
    'JSON.stringify({ platform: process.platform, arch: process.arch })',
  ], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  }))
}

const localElectron = require('electron')
// Reuse local electronDist on Windows/Linux ONLY when its actual binary architecture matches x64 (D1-R2-06).
const localElectronTarget = process.platform === 'darwin' ? null : probeElectronTarget(localElectron)
if (localElectronTarget) {
  assert.equal(
    `${localElectronTarget.platform}-${localElectronTarget.arch}`,
    `${process.platform}-x64`,
    `Local Electron binary is ${localElectronTarget.platform}-${localElectronTarget.arch}, expected ${process.platform}-x64`,
  )
}

/** @type {import('electron-builder').Configuration} */
export default {
  appId: 'com.apsis.desktop',
  productName: 'Apsis',
  artifactName: 'apsis-${version}-${os}-${arch}.${ext}',
  directories: { output: 'release' },
  electronVersion: require('electron/package.json').version,
  // macOS builds target both architectures. Let builder obtain the matching distribution for each.
  ...(process.platform === 'darwin' ? {} : { electronDist: dirname(localElectron) }),
  electronFuses: { runAsNode: true },
  npmRebuild: false,
  publish: updateFeed(process.env.APSIS_UPDATE_FEED_URL, process.env.APSIS_UPDATE_TEST === '1'),
  asar: { smartUnpack: false },
  asarUnpack: [
    'assets/icons/**/*',
    '**/*.{node,dll,exe,dylib,so}', '**/*.so.*', '**/spawn-helper', '**/landlock-run',
    '**/@vscode/ripgrep{,-*}/**/*',
    '**/@deepseek-ai/libreoffice-kit-*/**/*',
    '**/@deepseek-ai/dsh-cua-*/native/bin/**/*',
    '**/@deepseek-ai/dsh-app-cast/native/bin/**/*',
    '**/@apsis-ai/agent-profile/skills/apsis-doc/**/*',
    // The helper is also invoked directly by system Node, which cannot resolve through ASAR.
    '**/host/node_modules/{yaml,js-yaml}/package.json',
    '**/host/node_modules/yaml/dist/**/*.js',
    '**/host/node_modules/js-yaml/dist/js-yaml.mjs',
  ],
  files: [
    'lib/**/*.js', 'lib/preload.cjs', 'assets/icons/**/*', 'package.json',
    '!node_modules/**/*.map',
    { from: prepared + '/host', to: 'host', filter: ['**/*'] },
    // FileMatcher excludes the source root's node_modules, even for a staged production tree.
    { from: prepared + '/host/node_modules', to: 'host/node_modules', filter: ['**/*'] },
  ],
  extraResources: [
    { from: prepared + '/runtime', to: 'runtime' },
    { from: '../../LICENSE', to: 'LICENSE' },
    { from: '../../THIRD_PARTY_NOTICES.md', to: 'THIRD_PARTY_NOTICES.md' },
  ],
  afterPack({ appOutDir, electronPlatformName }) {
    const resources = join(appOutDir, electronPlatformName === 'darwin' ? 'Apsis.app/Contents/Resources' : 'resources')
    // Local Electron distributions include a development launcher that downloaded releases omit.
    rmSync(join(resources, 'default_app.asar'), { force: true })
    const target = JSON.parse(readFileSync(join(resources, 'runtime/versions.json'), 'utf8'))
    if (electronPlatformName !== 'darwin' && process.platform === target.platform) {
      const packagedExe = join(appOutDir, electronPlatformName === 'win32' ? 'Apsis.exe' : 'apsis')
      const actual = probeElectronTarget(packagedExe)
      assert.equal(
        `${actual.platform}-${actual.arch}`,
        `${target.platform}-${target.arch}`,
        `Packaged Electron architecture mismatch: binary is ${actual.platform}-${actual.arch}, runtime is ${target.platform}-${target.arch}`,
      )
    }
    const stagingDir = join(import.meta.dirname, '.packaging', target.platform + '-' + target.arch)
    verifyRuntime(resources, target, { packaged: true, stagingDir })
    if (electronPlatformName === 'win32') writeWindowsPayload(appOutDir, stagingDir)
  },
  win: {
    icon: 'assets/icons/icon.ico',
    target: [{ target: 'nsis', arch: ['x64'] }],
  },
  nsis: {
    include: 'build/installer.nsh',
    preCompressedFileExtensions: [],
    deleteAppDataOnUninstall: false,
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'Apsis',
    uninstallDisplayName: 'Apsis',
    installerLanguages: ['zh_CN', 'en_US'],
    differentialPackage: true,
  },
  mac: {
    icon: 'assets/icons/icon.icns',
    category: 'public.app-category.developer-tools',
    ...(process.env.APSIS_DESKTOP_UNSIGNED === '1' ? { identity: null } : {}),
    target: [
      { target: 'dmg', arch: ['arm64', 'x64'] },
      { target: 'zip', arch: ['arm64', 'x64'] },
    ],
  },
  dmg: { writeUpdateInfo: false },
  linux: {
    executableName: 'apsis',
    icon: 'assets/icons/apsis-win-dark-512.png',
    category: 'Development',
    target: [{ target: 'AppImage', arch: ['x64'] }],
  },
}
