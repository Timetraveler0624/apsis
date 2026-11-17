#!/usr/bin/env node
/**
 * Build & wrap a `dsh.client` browser bundle into `window.__ModuleLoader__.load({ id, factory })`.
 * Usage: node scripts/normalize-client-banner.mjs [--pkg-dir <dir>] [--entry <relPath>] [--out <relPath>]
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { build } from 'tsdown'

const PLATFORM_MODULES = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]

const { values } = parseArgs({
  options: {
    'pkg-dir': { type: 'string' },
    entry: { type: 'string' },
    out: { type: 'string', default: 'lib/client.browser.js' },
  },
  strict: true,
})

const pkgDir = resolve(values['pkg-dir'] ?? process.cwd())
const manifestPath = join(pkgDir, 'package.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

if (typeof manifest.name !== 'string' || manifest.name.length === 0) {
  throw new Error(`[normalize-client-banner] Missing package name in ${manifestPath}`)
}

const defaultEntryCandidates = ['src/client/index.tsx', 'src/client/index.ts']
const entryRel =
  values.entry ??
  defaultEntryCandidates.find(candidate => existsSync(join(pkgDir, candidate)))

if (!entryRel) {
  throw new Error(
    `[normalize-client-banner] No client entry found in ${pkgDir} (checked ${defaultEntryCandidates.join(', ')})`,
  )
}

const extraExternals = Array.isArray(manifest.dsh?.client?.external) ? manifest.dsh.client.external : []
const externals = [...new Set([...PLATFORM_MODULES, ...extraExternals])]

const tempOutDir = join(pkgDir, 'lib', '.client-staging')
rmSync(tempOutDir, { recursive: true, force: true })
mkdirSync(tempOutDir, { recursive: true })

try {
  await build({
    cwd: pkgDir,
    entry: { 'client.raw': entryRel },
    outDir: tempOutDir,
    format: ['cjs'],
    platform: 'browser',
    target: 'es2022',
    dts: false,
    sourcemap: false,
    clean: true,
    outputOptions: {
      exports: 'named',
    },
    deps: {
      neverBundle: externals,
    },
  })

  const stagedCjsCandidates = [
    join(tempOutDir, 'client.raw.cjs'),
    join(tempOutDir, 'client.raw.js'),
  ]
  const stagedFile = stagedCjsCandidates.find(file => existsSync(file))
  if (!stagedFile) {
    throw new Error(`[normalize-client-banner] tsdown did not emit expected CJS bundle in ${tempOutDir}`)
  }

  const rawBody = readFileSync(stagedFile, 'utf8')
  const wrapped =
    `window.__ModuleLoader__.load({\n` +
    `  id: ${JSON.stringify(manifest.name)},\n` +
    `  factory: (require) => {\n` +
    `    var module = { exports: {} };\n` +
    `    var exports = module.exports;\n` +
    `${rawBody}\n` +
    `    return module.exports;\n` +
    `  }\n` +
    `});\n`

  const finalOutPath = resolve(pkgDir, values.out)
  mkdirSync(dirname(finalOutPath), { recursive: true })
  writeFileSync(finalOutPath, wrapped, 'utf8')
  process.stdout.write(`[normalize-client-banner] Built ${manifest.name} -> ${values.out} (${String(wrapped.length)} bytes)\n`)
} finally {
  rmSync(tempOutDir, { recursive: true, force: true })
}
