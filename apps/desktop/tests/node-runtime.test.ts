import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { isSupportedNodeVersion, parseNodeVersion, REQUIRED_NODE_RANGE } from '../src/node-runtime.js'

const rootPackageJsonPath = fileURLToPath(new URL('../../../package.json', import.meta.url))

describe('Desktop system Node.js runtime gate (DSH 0.3.0-rc.5: ^24.22.3 || >=26.13.1)', () => {
  it('advertises the exact same range as the root package.json engines.node field', () => {
    const rootPkg = JSON.parse(readFileSync(rootPackageJsonPath, 'utf8')) as {
      engines?: { node?: string }
    }
    expect(rootPkg.engines?.node).toBeTruthy()
    expect(REQUIRED_NODE_RANGE).toBe(rootPkg.engines?.node)
  })

  it('parses v-prefixed, bare, build metadata, and pre-release version strings', () => {
    expect(parseNodeVersion('v26.15.1')).toEqual({ major: 26, minor: 15, patch: 1 })
    expect(parseNodeVersion('24.22.3')).toEqual({ major: 24, minor: 22, patch: 3 })
    expect(parseNodeVersion('24.22.3+build.1')).toEqual({ major: 24, minor: 22, patch: 3 })
    expect(parseNodeVersion('v24.22.3+20260101-sha.abc')).toEqual({ major: 24, minor: 22, patch: 3 })
    expect(parseNodeVersion('24.22.3-rc.1')).toEqual({
      major: 24,
      minor: 22,
      patch: 3,
      prerelease: 'rc.1',
    })
    expect(parseNodeVersion(' v27.0.0-nightly20270101abc \n')).toEqual({
      major: 27,
      minor: 0,
      patch: 0,
      prerelease: 'nightly20270101abc',
    })
    expect(parseNodeVersion('24.22.3-rc.1+build.42')).toEqual({
      major: 24,
      minor: 22,
      patch: 3,
      prerelease: 'rc.1',
    })
    expect(parseNodeVersion('')).toBeUndefined()
    expect(parseNodeVersion('v24')).toBeUndefined()
    expect(parseNodeVersion('24.22.3-')).toBeUndefined()
    expect(parseNodeVersion('24.22.3+')).toBeUndefined()
    expect(parseNodeVersion('24.22.3+bad+meta')).toBeUndefined()
    expect(parseNodeVersion('not-a-version')).toBeUndefined()
  })

  it.each([
    'v24.22.3',
    '24.22.3+build',
    'v24.22.3+20260101-sha.abc',
    '24.22.4',
    '24.23.0',
    '24.99.0',
    'v26.13.1',
    '26.13.1+dist.1',
    '26.13.2',
    '26.14.0',
    'v26.15.1',
    '27.0.0',
    '27.0.0+build.9',
    '30.1.2',
  ])('accepts supported Node %s', (version) => {
    expect(isSupportedNodeVersion(version)).toBe(true)
  })

  it.each([
    'v22.20.0',
    '23.11.0',
    '24.9.0',
    '24.21.0',
    '24.22.2',
    '24.22.2+build',
    '24.22.3-rc.1',
    'v24.22.3-rc.1+build.1',
    '24.23.0-beta.2',
    'v25.0.0',
    '25.0.0+build',
    '25.9.9',
    '26.0.0',
    '26.12.9',
    '26.13.0',
    '26.13.1-pre',
    'v26.15.1-rc.0',
    '27.0.0-nightly',
    'v27.0.0-nightly20270101abc',
    '24.22.3-',
    '24.22.3+',
    '24.22.3+bad+meta',
    'garbage',
  ])('rejects unsupported Node %s', (version) => {
    expect(isSupportedNodeVersion(version)).toBe(false)
  })
})
