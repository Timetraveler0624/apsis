import test from 'node:test'
import assert from 'node:assert/strict'
import {
  VERSION,
  MIRROR,
  RELEASES,
  GITHUB,
  AUTHOR,
  DOCS,
  DOCS_EN,
  platforms,
  installer,
  isPlatform,
  detectSystem,
} from '../src/release.ts'

const intelString =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15'
const mac = { platform: 'MacIntel', ua: intelString }
const visitors = [
  ['Windows 11', { ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }, 'win'],
  ['Windows with a touchscreen', { platform: 'Win32', touch: 10 }, 'win'],
  ['macOS Apple Silicon hints', { ...mac, arch: 'arm' }, 'arm'],
  ['macOS Intel hints', { ...mac, arch: 'x86' }, 'intel'],
  ['Spoofed Intel UA without a hint', mac, 'mac'],
  [
    'Apple Metal',
    { ...mac, renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M4 Pro, Unspecified Version)' },
    'arm',
  ],
  ['Apple GPU', { ...mac, renderer: 'Apple GPU' }, 'arm'],
  ['Intel Mac', { ...mac, renderer: 'Intel(R) Iris Plus Graphics 645' }, 'intel'],
  ['AMD Mac', { ...mac, renderer: 'AMD Radeon Pro 560X' }, 'intel'],
  ['Linux x64', { platform: 'Linux x86_64' }, 'linux'],
  ['Linux ARM', { platform: 'Linux aarch64' }, 'other'],
  ['ChromeOS', { ua: 'Mozilla/5.0 (X11; CrOS x86_64)' }, 'other'],
  ['Android webview', { platform: 'Linux x86_64', ua: 'Linux Android 12 MicroMessenger/8.0' }, 'mobile'],
  ['iPad in desktop mode', { ...mac, touch: 5 }, 'mobile'],
  ['iOS', { platform: 'iPhone', ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18 like Mac OS X)' }, 'mobile'],
  ['Unknown', {}, 'other'],
]
for (const [name, info, expected] of visitors)
  test(name, () => {
    assert.equal(detectSystem({ ua: '', platform: '', touch: 0, ...info }), expected)
  })

test('Each URL pairs a release tag with an electron-builder file', () => {
  assert.match(VERSION, /^v\d+\.\d+\.\d+/)
  const builds = {
    win: 'win-x64.exe',
    arm: 'mac-arm64.dmg',
    intel: 'mac-x64.dmg',
    linux: 'linux-x86_64.AppImage',
  }
  assert.deepEqual(platforms, Object.keys(builds))
  for (const p of platforms) {
    const filename = 'apsis-' + VERSION.slice(1) + '-' + builds[p]
    assert.equal(isPlatform(p), true)
    assert.deepEqual(installer(p), { filename, url: 'https://dl.dangolab.com/apsis/' + filename })
  }
  assert.equal(MIRROR, 'https://dl.dangolab.com/apsis/')
  assert.equal(GITHUB, 'https://github.com/Timetraveler0624/apsis')
  assert.equal(RELEASES, GITHUB + '/releases/latest')
  assert.equal(AUTHOR, 'https://dangolab.com')
  assert.equal(DOCS, '/docs/')
  assert.equal(DOCS_EN, '/en/docs/')
  for (const key of ['constructor', '__proto__', 'mac', 'mobile', 'other', ''])
    assert.equal(isPlatform(key), false)
})
