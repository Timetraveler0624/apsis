#!/usr/bin/env node
/**
 * Prepare offline browser runtimes for Apsis Right-Side Live Preview Canvas (Artifacts)
 * into `lib/artifact-runtimes/` and emit `lib/artifact-runtimes/manifest.json`.
 *
 * Outputs (strict allowlist):
 *   - `mermaid.min.js`             (UMD/IIFE from `mermaid/dist/mermaid.min.js`, MIT)
 *   - `react.production.min.js`    (React 19 browser IIFE exposing `window.React`, MIT)
 *   - `react-dom.production.min.js`(React 19 `react-dom` + `react-dom/client` browser IIFE exposing `window.ReactDOM` with external `react` -> `React`, MIT)
 *   - `sucrase.min.js`             (standalone browser IIFE exposing `globalThis.ApsisSucrase`, MIT)
 */
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Rolldown } from 'tsdown'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgDir = resolve(__dirname, '..')

export const ARTIFACT_RUNTIMES_ROUTE_PREFIX = '/apsis-artifact-runtimes'
export const ARTIFACT_RUNTIME_ALLOWLIST = Object.freeze([
  'mermaid.min.js',
  'react.production.min.js',
  'react-dom.production.min.js',
  'sucrase.min.js',
])

const SAFE_JS_NAME_RE = /^[A-Za-z0-9._-]+\.js$/

function resolvePackageFile(targetPkgDir, specifier, fallbackSegments) {
  const pkgJsonPath = join(targetPkgDir, 'package.json')
  try {
    const req = createRequire(pkgJsonPath)
    const resolved = req.resolve(specifier)
    if (existsSync(resolved)) return resolved
  } catch {
    // Fall through to node_modules lookup for files omitted from package `exports`.
  }
  const direct = join(targetPkgDir, 'node_modules', ...fallbackSegments)
  if (existsSync(direct)) return direct
  throw new Error(
    `[prepare-artifact-runtimes] Unable to locate "${specifier}" (checked require.resolve and ${direct})`,
  )
}

function sha256Hex(filePath) {
  const bytes = readFileSync(filePath)
  if (bytes.byteLength === 0) {
    throw new Error(`[prepare-artifact-runtimes] Runtime artifact is empty: ${filePath}`)
  }
  return {
    bytes: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

async function bundleReactBrowserRuntime(targetPkgDir, outFile) {
  const reactEntry = resolvePackageFile(targetPkgDir, 'react', ['react', 'index.js'])
  const stageDir = mkdtempSync(join(tmpdir(), 'apsis-react-runtime-'))
  try {
    const stageEntry = join(stageDir, 'entry.mjs')
    writeFileSync(
      stageEntry,
      `import React from ${JSON.stringify(reactEntry)};\nexport default React;\n`,
      'utf8',
    )
    const bundle = await Rolldown.rolldown({
      input: stageEntry,
      platform: 'browser',
      transform: {
        define: {
          'process.env.NODE_ENV': '"production"',
        },
      },
    })
    try {
      await bundle.write({
        file: outFile,
        format: 'iife',
        name: 'React',
        exports: 'default',
        minify: true,
        footer: 'if (typeof globalThis !== "undefined") { globalThis.React = React; }',
      })
    } finally {
      await bundle.close()
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

async function bundleReactDomBrowserRuntime(targetPkgDir, outFile) {
  const reactDomEntry = resolvePackageFile(targetPkgDir, 'react-dom', ['react-dom', 'index.js'])
  const reactDomClientEntry = resolvePackageFile(targetPkgDir, 'react-dom/client', [
    'react-dom',
    'client.js',
  ])
  const stageDir = mkdtempSync(join(tmpdir(), 'apsis-react-dom-runtime-'))
  try {
    const stageEntry = join(stageDir, 'entry.mjs')
    writeFileSync(
      stageEntry,
      [
        `import ReactDOM from ${JSON.stringify(reactDomEntry)};`,
        `import ReactDOMClient from ${JSON.stringify(reactDomClientEntry)};`,
        `const ReactDOMBundle = Object.assign(ReactDOM, ReactDOMClient);`,
        `export default ReactDOMBundle;`,
        '',
      ].join('\n'),
      'utf8',
    )
    const externalGlobalReactPlugin = {
      name: 'apsis-external-global-react',
      resolveId(source) {
        if (source === 'react') return '\0apsis-global-react.cjs'
        return null
      },
      load(id) {
        if (id === '\0apsis-global-react.cjs') {
          return [
            'const g = typeof globalThis !== "undefined" ? globalThis : window;',
            'if (!g || !g.React) {',
            '  throw new Error("Apsis offline artifact runtime: window.React must load before ReactDOM.");',
            '}',
            'module.exports = g.React;',
            '',
          ].join('\n')
        }
        return null
      },
    }
    const bundle = await Rolldown.rolldown({
      input: stageEntry,
      platform: 'browser',
      plugins: [externalGlobalReactPlugin],
      transform: {
        define: {
          'process.env.NODE_ENV': '"production"',
        },
      },
    })
    try {
      await bundle.write({
        file: outFile,
        format: 'iife',
        name: 'ReactDOM',
        exports: 'default',
        minify: true,
        footer: 'if (typeof globalThis !== "undefined") { globalThis.ReactDOM = ReactDOM; }',
      })
    } finally {
      await bundle.close()
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

async function bundleSucraseBrowserRuntime(targetPkgDir, outFile) {
  const sucraseEntry = resolvePackageFile(targetPkgDir, 'sucrase', ['sucrase', 'dist', 'esm', 'index.js'])
  const stageDir = mkdtempSync(join(tmpdir(), 'apsis-sucrase-runtime-'))
  try {
    const stageEntry = join(stageDir, 'entry.mjs')
    writeFileSync(
      stageEntry,
      `export { transform } from ${JSON.stringify(sucraseEntry)};\n`,
      'utf8',
    )
    const bundle = await Rolldown.rolldown({
      input: stageEntry,
      platform: 'browser',
      transform: {
        define: {
          'process.env.NODE_ENV': '"production"',
        },
      },
    })
    try {
      await bundle.write({
        file: outFile,
        format: 'iife',
        name: 'ApsisSucrase',
        minify: true,
      })
    } finally {
      await bundle.close()
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

export async function prepareOfflineArtifactRuntimes(targetPkgDir = pkgDir) {
  const outRoot = join(targetPkgDir, 'lib', 'artifact-runtimes')
  rmSync(outRoot, { recursive: true, force: true })
  mkdirSync(outRoot, { recursive: true })

  const copiedSpecs = [
    {
      outName: 'mermaid.min.js',
      specifier: 'mermaid/dist/mermaid.min.js',
      fallbackSegments: ['mermaid', 'dist', 'mermaid.min.js'],
      sourcePackage: 'mermaid',
    },
  ]

  const files = []
  let totalBytes = 0

  for (const spec of copiedSpecs) {
    if (!SAFE_JS_NAME_RE.test(spec.outName) || !ARTIFACT_RUNTIME_ALLOWLIST.includes(spec.outName)) {
      throw new Error(`[prepare-artifact-runtimes] Disallowed runtime filename: ${spec.outName}`)
    }
    const srcFile = resolvePackageFile(targetPkgDir, spec.specifier, spec.fallbackSegments)
    const destFile = join(outRoot, spec.outName)
    copyFileSync(srcFile, destFile)
    const info = sha256Hex(destFile)
    const size = statSync(destFile).size
    totalBytes += size
    files.push({
      file: spec.outName,
      url: `${ARTIFACT_RUNTIMES_ROUTE_PREFIX}/${spec.outName}`,
      source: spec.sourcePackage,
      bytes: size,
      sha256: info.sha256,
    })
  }

  const reactOutFile = join(outRoot, 'react.production.min.js')
  await bundleReactBrowserRuntime(targetPkgDir, reactOutFile)
  const reactInfo = sha256Hex(reactOutFile)
  totalBytes += reactInfo.bytes
  files.push({
    file: 'react.production.min.js',
    url: `${ARTIFACT_RUNTIMES_ROUTE_PREFIX}/react.production.min.js`,
    source: 'react',
    globalName: 'React',
    bytes: reactInfo.bytes,
    sha256: reactInfo.sha256,
  })

  const reactDomOutFile = join(outRoot, 'react-dom.production.min.js')
  await bundleReactDomBrowserRuntime(targetPkgDir, reactDomOutFile)
  const reactDomInfo = sha256Hex(reactDomOutFile)
  totalBytes += reactDomInfo.bytes
  files.push({
    file: 'react-dom.production.min.js',
    url: `${ARTIFACT_RUNTIMES_ROUTE_PREFIX}/react-dom.production.min.js`,
    source: 'react-dom',
    globalName: 'ReactDOM',
    bytes: reactDomInfo.bytes,
    sha256: reactDomInfo.sha256,
  })

  const sucraseOutFile = join(outRoot, 'sucrase.min.js')
  await bundleSucraseBrowserRuntime(targetPkgDir, sucraseOutFile)
  const sucraseInfo = sha256Hex(sucraseOutFile)
  totalBytes += sucraseInfo.bytes
  files.push({
    file: 'sucrase.min.js',
    url: `${ARTIFACT_RUNTIMES_ROUTE_PREFIX}/sucrase.min.js`,
    source: 'sucrase',
    globalName: 'ApsisSucrase',
    bytes: sucraseInfo.bytes,
    sha256: sucraseInfo.sha256,
  })

  const manifest = {
    routePrefix: ARTIFACT_RUNTIMES_ROUTE_PREFIX,
    allowlist: [...ARTIFACT_RUNTIME_ALLOWLIST],
    totalFiles: files.length,
    totalBytes,
    files,
  }
  writeFileSync(join(outRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return manifest
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = await prepareOfflineArtifactRuntimes(pkgDir)
  const kb = (manifest.totalBytes / 1024).toFixed(1)
  process.stdout.write(
    `[prepare-artifact-runtimes] Prepared ${String(manifest.totalFiles)} runtime file(s) (${kb} KB) -> lib/artifact-runtimes/\n`,
  )
}
