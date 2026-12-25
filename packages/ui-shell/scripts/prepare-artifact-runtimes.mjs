#!/usr/bin/env node
/**
 * Prepare offline browser runtimes for Apsis Right-Side Live Preview Canvas (Artifacts)
 * into `lib/artifact-runtimes/`, emit `lib/artifact-runtimes/manifest.json`, and generate
 * package-local third-party license texts (`LICENSES/` + `THIRD_PARTY_NOTICES.md`) so
 * standalone `@apsis-ai/ui-shell` distributions carry complete verbatim LICENSE/NOTICE
 * texts and copyright attributions for every real bundled third-party package.
 *
 * Outputs (strict allowlist):
 *   - `mermaid.min.js`             (locally bundled browser IIFE from `mermaid/dist/mermaid.core.mjs`
 *                                   with `elkjs` / `@mermaid-js/layout-elk` explicitly excluded;
 *                                   MIT + permissive Apache-2.0 / ISC / BSD-3-Clause inlined deps)
 *   - `react.production.min.js`    (React 19 browser IIFE exposing `window.React`, MIT)
 *   - `react-dom.production.min.js`(React 19 `react-dom` + `react-dom/client` browser IIFE exposing
 *                                   `window.ReactDOM` with external `react` -> `React`, MIT)
 *   - `sucrase.min.js`             (standalone browser IIFE exposing `globalThis.ApsisSucrase`, MIT)
 */
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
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
const EXCLUDED_ELK_SPECIFIER_RE = /^(?:elkjs(?:\/.*)?|@mermaid-js\/layout-elk(?:\/.*)?)$/
const MERMAID_ELK_CHUNK_RE = /(?:^|[\\/])elk-[A-Za-z0-9_-]+\.mjs$/

/** Mirror of `PLATFORM_MODULES` in `scripts/normalize-client-banner.mjs` (kept external in `lib/client.browser.js`). */
const CLIENT_PLATFORM_EXTERNALS = Object.freeze([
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
])

const BUNDLED_FONT_PACKAGES = Object.freeze([
  '@fontsource/inter',
  '@fontsource/jetbrains-mono',
  '@fontsource/noto-sans-sc',
  'cn-fontsource-lxgw-wen-kai-screen',
])

const LICENSE_FILE_RE = /^(?:licen[cs]e|copying)(?:[-_.][A-Za-z0-9._-]+)?$/i
const NOTICE_FILE_RE = /^notice(?:[-_.][A-Za-z0-9._-]+)?$/i
const NON_TEXT_LICENSE_EXT_RE = /\.(?:m?js|cjs|ts|tsx|jsx|json|yml|yaml|sh|bat|cmd|ps1|png|jpg|svg|woff2?)$/i

/** Hard build-gate markers that MUST have zero matches in emitted `mermaid.min.js`. */
export const FORBIDDEN_ELK_PATTERNS = Object.freeze([
  { label: 'org.eclipse.elk', regex: /org\.eclipse\.elk/i },
  { label: 'elk-worker', regex: /elk-worker/i },
  { label: 'elk.bundled', regex: /elk\.bundled/i },
])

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

function resolvePackageRootDir(anchorPkgDir, packageName) {
  const pkgParts = packageName.split('/')
  const direct = join(anchorPkgDir, 'node_modules', ...pkgParts)
  if (existsSync(join(direct, 'package.json'))) return direct
  try {
    const req = createRequire(join(anchorPkgDir, 'package.json'))
    return dirname(req.resolve(`${packageName}/package.json`))
  } catch {
    // Continue to fallback lookup
  }
  throw new Error(
    `[prepare-artifact-runtimes] Unable to locate package root for "${packageName}" from ${anchorPkgDir}`,
  )
}

function readPackageManifest(pkgRootDir) {
  const pkgJsonPath = join(pkgRootDir, 'package.json')
  if (!existsSync(pkgJsonPath)) {
    throw new Error(`[prepare-artifact-runtimes] Missing package.json in ${pkgRootDir}`)
  }
  return JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
}

function resolveNormalizedLicense(name, pkgRootDir, manifest) {
  if (typeof manifest.license === 'string' && manifest.license.trim().length > 0) {
    return manifest.license.trim()
  }
  if (
    manifest.license &&
    typeof manifest.license === 'object' &&
    typeof manifest.license.type === 'string' &&
    manifest.license.type.trim().length > 0
  ) {
    return manifest.license.type.trim()
  }
  if (name === 'khroma' && existsSync(join(pkgRootDir, 'license'))) {
    // khroma@2.1.0 omits package.json#license but ships a verbatim MIT `license` file.
    return 'MIT'
  }
  return 'UNKNOWN'
}

function formatAuthorField(author) {
  if (typeof author === 'string') return author.trim()
  if (author && typeof author === 'object') {
    const name = typeof author.name === 'string' ? author.name.trim() : ''
    const email = typeof author.email === 'string' ? author.email.trim() : ''
    if (name && email) return `${name} <${email}>`
    return name || email
  }
  return ''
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

/**
 * Hard build assertion: fail loudly if any ELK / EPL-2.0 symbol leaked into `mermaid.min.js`.
 */
export function assertNoForbiddenElkRuntime(filePath) {
  const text = readFileSync(filePath, 'utf8')
  const hits = []
  for (const { label, regex } of FORBIDDEN_ELK_PATTERNS) {
    if (regex.test(text)) {
      hits.push(label)
    }
  }
  if (hits.length > 0) {
    rmSync(filePath, { force: true })
    throw new Error(
      `[prepare-artifact-runtimes] Forbidden ELK runtime marker(s) detected in ${filePath}: ${hits.join(', ')}`,
    )
  }
}

function buildPackageRecord(name, rootDir, bundleLabel) {
  const manifest = readPackageManifest(rootDir)
  const version = typeof manifest.version === 'string' && manifest.version.trim().length > 0
    ? manifest.version.trim()
    : 'unknown'
  const license = resolveNormalizedLicense(name, rootDir, manifest)
  const author = formatAuthorField(manifest.author)
  const fontCopyright =
    manifest.font && typeof manifest.font === 'object' && typeof manifest.font.copyright === 'string'
      ? manifest.font.copyright.trim()
      : ''
  return {
    id: `${name}@${version}`,
    name,
    version,
    license,
    rootDir,
    author,
    fontCopyright,
    bundles: [bundleLabel],
  }
}

function collectBundledPackagesFromChunks(outputItems, bundleLabel) {
  const packages = new Map()
  for (const item of outputItems ?? []) {
    if (!item || item.type !== 'chunk') continue
    for (const rawModId of Object.keys(item.modules ?? {})) {
      if (!rawModId || rawModId.startsWith('\0')) continue
      const cleanId = rawModId.split('?')[0].replace(/\\/g, '/')
      const nmIdx = cleanId.lastIndexOf('/node_modules/')
      if (nmIdx === -1) continue
      const afterNm = cleanId.slice(nmIdx + '/node_modules/'.length)
      const segments = afterNm.split('/')
      const name = segments[0]?.startsWith('@') ? `${segments[0]}/${segments[1]}` : segments[0]
      if (!name || name.startsWith('@apsis-ai/')) continue
      const rootDir = `${cleanId.slice(0, nmIdx + '/node_modules/'.length)}${name}`
      if (!existsSync(join(rootDir, 'package.json'))) continue
      const record = buildPackageRecord(name, rootDir, bundleLabel)
      if (!packages.has(record.id)) {
        packages.set(record.id, record)
      }
    }
  }
  return [...packages.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

function mergeBundledPackageGroups(groups) {
  const merged = new Map()
  for (const group of groups) {
    for (const pkg of group) {
      const existing = merged.get(pkg.id)
      if (!existing) {
        merged.set(pkg.id, {
          ...pkg,
          bundles: [...new Set(pkg.bundles)].sort(),
        })
      } else {
        existing.bundles = [...new Set([...existing.bundles, ...pkg.bundles])].sort()
      }
    }
  }
  return [...merged.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

function extractCopyrightLines(text) {
  const lines = []
  const seen = new Set()
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^[*#\->\s]+/, '').trim()
    if (!line || line.length > 420) continue
    if (!/^(?:(?:original\s+[\w.-]+\s+copyright:\s*)?copyright\b|©|based on\b.*copyright\b)/i.test(line)) {
      continue
    }
    if (
      /\[yyyy\]|\[name of copyright owner\]|authors or copyright holders|copyright holders? (?:and contributors|be liable)|copyright holder\(s\)|copyright holder\b|copyright owner|copyright statement|copyright notice (?:and this permission|that is included)|copyright license to reproduce|above copyright notice|source attribution extracted|grant of copyright license|copyright, patent, trademark|copyright and related rights for sample code/i.test(
        line,
      )
    ) {
      continue
    }
    // Collapse redundant per-TTF filename suffixes used by @fontsource LICENSE headers.
    const cleaned = line
      .replace(/\s+[A-Za-z0-9._-]+\[[^\]]*\]\.ttf:.*$/u, '')
      .replace(/,\s*$/u, '')
      .trim()
    if (!cleaned) continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    lines.push(cleaned)
  }
  return lines
}

function formatCopyrightSummary(pkg, documents) {
  const extracted = []
  const seen = new Set()
  for (const doc of documents) {
    for (const line of extractCopyrightLines(doc.content)) {
      const norm = line.toLowerCase()
      if (!seen.has(norm)) {
        seen.add(norm)
        extracted.push(line)
      }
    }
  }
  if (extracted.length > 0) {
    return extracted.slice(0, 3).join('; ')
  }
  if (pkg.fontCopyright) {
    return pkg.fontCopyright.replace(/\r?\n+/g, '; ')
  }
  if (pkg.author) {
    return pkg.author
  }
  if (pkg.name === 'dompurify') {
    return 'Mario Heiderich / Cure53 (DOMPurify contributors)'
  }
  if (pkg.name === 'chevrotain' || pkg.name.startsWith('@chevrotain/')) {
    return 'Shahar Soel & Chevrotain contributors'
  }
  if (pkg.name === '@fontsource/noto-sans-sc') {
    return 'Google Inc.'
  }
  return `${pkg.name} authors`
}

/**
 * Discover and read verbatim upstream `LICENSE*` / `LICENCE*` / `COPYING*` and `NOTICE*` files
 * from `node_modules` for a bundled package. Throws loudly (fail-closed) when no valid license
 * text exists on disk so builds cannot ship unattributed third-party code.
 */
export function collectPackageLicenseDocuments(pkg, options = {}) {
  const rootDir = pkg.rootDir
  if (!rootDir || !existsSync(rootDir)) {
    throw new Error(
      `[prepare-artifact-runtimes] Bundled package directory does not exist for ${pkg.name}@${pkg.version}: ${String(rootDir)}`,
    )
  }

  const entries = readdirSync(rootDir)
  const licenseFileNames = []
  const noticeFileNames = []

  for (const entry of entries) {
    if (NON_TEXT_LICENSE_EXT_RE.test(entry)) continue
    const fullPath = join(rootDir, entry)
    let st
    try {
      st = lstatSync(fullPath)
    } catch {
      continue
    }
    if (!st.isFile()) continue

    if (LICENSE_FILE_RE.test(entry)) {
      // For dual-licensed `dompurify` (MPL-2.0 OR Apache-2.0), Apsis explicitly elects Apache-2.0.
      if (pkg.name === 'dompurify' && /^license-mpl$/i.test(entry)) {
        continue
      }
      licenseFileNames.push(entry)
    } else if (NOTICE_FILE_RE.test(entry)) {
      noticeFileNames.push(entry)
    }
  }

  licenseFileNames.sort((a, b) => a.localeCompare(b, 'en'))
  noticeFileNames.sort((a, b) => a.localeCompare(b, 'en'))

  const documents = []
  for (const fileName of licenseFileNames) {
    const fullPath = join(rootDir, fileName)
    const content = readFileSync(fullPath, 'utf8').replace(/\r\n/g, '\n').trim()
    if (content.length === 0) {
      throw new Error(
        `[prepare-artifact-runtimes] Empty license file "${fileName}" in bundled package ${pkg.name}@${pkg.version} (${fullPath})`,
      )
    }
    documents.push({ kind: 'license', fileName, fullPath, content })
  }
  for (const fileName of noticeFileNames) {
    const fullPath = join(rootDir, fileName)
    const content = readFileSync(fullPath, 'utf8').replace(/\r\n/g, '\n').trim()
    if (content.length === 0) {
      throw new Error(
        `[prepare-artifact-runtimes] Empty NOTICE file "${fileName}" in bundled package ${pkg.name}@${pkg.version} (${fullPath})`,
      )
    }
    documents.push({ kind: 'notice', fileName, fullPath, content })
  }

  if (pkg.name === 'dompurify') {
    const hasApache = documents.some(
      (doc) => doc.kind === 'license' && /Apache License/i.test(doc.content),
    )
    if (!hasApache) {
      throw new Error(
        `[prepare-artifact-runtimes] Expected Apache-2.0 LICENSE file for dompurify@${pkg.version} in ${rootDir}`,
      )
    }
  }

  // `cn-fontsource-lxgw-wen-kai-screen` ships SIL OFL 1.1 metadata + `font.copyright` inside
  // `package.json` without a standalone LICENSE file; attach its package.json copyright header
  // together with the verbatim SIL OFL 1.1 text from our bundled font peer.
  if (
    documents.length === 0 &&
    pkg.name === 'cn-fontsource-lxgw-wen-kai-screen' &&
    /SIL Open Font License,\s*Version 1\.1/i.test(pkg.license) &&
    pkg.fontCopyright &&
    typeof options.oflLicenseText === 'string' &&
    options.oflLicenseText.trim().length > 0
  ) {
    const synthesized = [
      pkg.fontCopyright.replace(/\r\n/g, '\n').trim(),
      '',
      'This Font Software is licensed under the SIL Open Font License, Version 1.1.',
      '(Source attribution extracted from cn-fontsource-lxgw-wen-kai-screen/package.json#font.copyright.)',
      '',
      options.oflLicenseText.replace(/\r\n/g, '\n').trim(),
    ].join('\n')
    documents.push({
      kind: 'license',
      fileName: 'package.json#font.copyright + OFL-1.1',
      fullPath: join(rootDir, 'package.json'),
      content: synthesized,
    })
  }

  const hasLicenseDoc = documents.some((doc) => doc.kind === 'license')
  if (!hasLicenseDoc) {
    throw new Error(
      `[prepare-artifact-runtimes] Missing LICENSE/LICENCE/COPYING text for bundled package "${pkg.name}@${pkg.version}" in ${rootDir}`,
    )
  }

  return {
    ...pkg,
    documents,
    copyrightSummary: formatCopyrightSummary(pkg, documents),
  }
}

/**
 * Trace the real Rolldown module graph of `@apsis-ai/ui-shell`'s browser client bundle
 * (`src/client/index.tsx` -> `lib/client.browser.js`) in memory so every third-party npm
 * dependency actually inlined into the client bundle is automatically discovered and attributed.
 */
export async function collectUiShellClientBundledPackages(targetPkgDir) {
  const manifest = readPackageManifest(targetPkgDir)
  const entryCandidates = ['src/client/index.tsx', 'src/client/index.ts']
  const entryRel = entryCandidates.find((candidate) => existsSync(join(targetPkgDir, candidate)))
  if (!entryRel) {
    throw new Error(
      `[prepare-artifact-runtimes] Unable to locate ui-shell client entry in ${targetPkgDir}`,
    )
  }

  const extraExternals = Array.isArray(manifest.dsh?.client?.external)
    ? manifest.dsh.client.external
    : []
  const platformClientSubpaths = CLIENT_PLATFORM_EXTERNALS.filter((mod) =>
    mod.startsWith('@deepseek-ai/'),
  ).map((mod) => `${mod}/client`)
  const externals = new Set([
    ...CLIENT_PLATFORM_EXTERNALS,
    ...platformClientSubpaths,
    ...extraExternals,
  ])

  const stubCssPlugin = {
    name: 'apsis-client-license-trace-stub-css',
    resolveId: {
      order: 'pre',
      handler(source) {
        if (source === 'virtual:apsis-styles' || /\.css(?:\?(?:inline|prepend|tail))?$/.test(source)) {
          return `\0apsis-css-stub:${source}.mjs`
        }
        return null
      },
    },
    load(id) {
      if (id.startsWith('\0apsis-css-stub:')) {
        return 'export const mountApsisStyles = () => () => {}; export default {};\n'
      }
      return null
    },
  }

  const bundle = await Rolldown.rolldown({
    input: join(targetPkgDir, entryRel),
    platform: 'browser',
    external: (id) => externals.has(id) || [...externals].some((ext) => id.startsWith(`${ext}/`)),
    plugins: [stubCssPlugin],
    onwarn(warning, defaultHandler) {
      if (warning.code === 'MODULE_LEVEL_DIRECTIVE' || warning.code === 'EMPTY_IMPORT_META') {
        return
      }
      defaultHandler(warning)
    },
    transform: {
      define: {
        'process.env.NODE_ENV': '"production"',
      },
    },
  })
  try {
    const output = await bundle.generate({
      format: 'cjs',
      exports: 'named',
      codeSplitting: false,
    })
    return collectBundledPackagesFromChunks(output.output, 'lib/client.browser.js')
  } finally {
    await bundle.close()
  }
}

/**
 * Bundle an offline, ELK-free browser IIFE from `mermaid/dist/mermaid.core.mjs`
 * exposing `globalThis.mermaid` (preserving `initialize`, `parse`, `render`, `mermaidAPI`).
 */
export async function bundleMermaidBrowserRuntime(targetPkgDir, outFile) {
  const mermaidEntry = resolvePackageFile(targetPkgDir, 'mermaid/dist/mermaid.core.mjs', [
    'mermaid',
    'dist',
    'mermaid.core.mjs',
  ])
  const stageDir = mkdtempSync(join(tmpdir(), 'apsis-mermaid-runtime-'))
  try {
    const stageEntry = join(stageDir, 'entry.mjs')
    writeFileSync(
      stageEntry,
      `import mermaid from ${JSON.stringify(mermaidEntry)};\nexport default mermaid;\n`,
      'utf8',
    )

    const mermaidDistDir = dirname(mermaidEntry)
    const excludeElkPlugin = {
      name: 'apsis-exclude-elk',
      resolveId(source, importer) {
        if (EXCLUDED_ELK_SPECIFIER_RE.test(source)) {
          return '\0apsis-elk-excluded.mjs'
        }
        if (
          importer &&
          /[\\/]mermaid[\\/]dist[\\/]/.test(importer) &&
          MERMAID_ELK_CHUNK_RE.test(source)
        ) {
          return '\0apsis-mermaid-elk-chunk-excluded.mjs'
        }
        return null
      },
      load(id) {
        if (id === '\0apsis-elk-excluded.mjs') {
          return [
            'export default class ExcludedElkLayout {',
            '  constructor() {',
            '    throw new Error("ELK layout is excluded from the Apsis offline Mermaid runtime.");',
            '  }',
            '}',
            '',
          ].join('\n')
        }
        if (id === '\0apsis-mermaid-elk-chunk-excluded.mjs') {
          return [
            'export async function render() {',
            '  throw new Error("ELK layout is excluded from the Apsis offline Mermaid runtime. Use the default dagre layout instead.");',
            '}',
            '',
          ].join('\n')
        }
        return null
      },
      transform(code, id) {
        // Mirror Mermaid's own tiny-build layout policy: omit ELK from `registerDefaultLayoutLoaders()`
        // so `getRegisteredLayoutAlgorithm("elk")` seamlessly falls back to `"dagre"` (Mermaid 12.4.1
        // defaults flowchart layout to `"elk"` when ELK loaders remain registered).
        if (
          id.replace(/\\/g, '/').startsWith(mermaidDistDir.replace(/\\/g, '/')) &&
          code.includes('...elkLayoutLoaders()')
        ) {
          return {
            code: code.replace(/\.\.\.elkLayoutLoaders\(\)/g, '/* elkjs excluded by Apsis */'),
            map: null,
          }
        }
        return null
      },
    }

    const bundle = await Rolldown.rolldown({
      input: stageEntry,
      platform: 'browser',
      plugins: [excludeElkPlugin],
      transform: {
        define: {
          'process.env.NODE_ENV': '"production"',
        },
      },
    })
    let bundledPackages = []
    try {
      const output = await bundle.write({
        file: outFile,
        format: 'iife',
        name: 'mermaid',
        exports: 'default',
        codeSplitting: false,
        minify: true,
        footer: 'if (typeof globalThis !== "undefined") { globalThis.mermaid = mermaid; }',
      })
      bundledPackages = collectBundledPackagesFromChunks(
        output.output,
        'lib/artifact-runtimes/mermaid.min.js',
      )
    } finally {
      await bundle.close()
    }

    const forbiddenBundled = bundledPackages.filter(
      (pkg) => pkg.name === 'elkjs' || pkg.name === '@mermaid-js/layout-elk',
    )
    if (forbiddenBundled.length > 0) {
      rmSync(outFile, { force: true })
      throw new Error(
        `[prepare-artifact-runtimes] Excluded package(s) appeared in Mermaid bundle module graph: ${forbiddenBundled.map((p) => p.name).join(', ')}`,
      )
    }

    assertNoForbiddenElkRuntime(outFile)
    return { bundledPackages }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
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
      const output = await bundle.write({
        file: outFile,
        format: 'iife',
        name: 'React',
        exports: 'default',
        minify: true,
        footer: 'if (typeof globalThis !== "undefined") { globalThis.React = React; }',
      })
      return {
        bundledPackages: collectBundledPackagesFromChunks(
          output.output,
          'lib/artifact-runtimes/react.production.min.js',
        ),
      }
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
      const output = await bundle.write({
        file: outFile,
        format: 'iife',
        name: 'ReactDOM',
        exports: 'default',
        minify: true,
        footer: 'if (typeof globalThis !== "undefined") { globalThis.ReactDOM = ReactDOM; }',
      })
      return {
        bundledPackages: collectBundledPackagesFromChunks(
          output.output,
          'lib/artifact-runtimes/react-dom.production.min.js',
        ),
      }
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
      const output = await bundle.write({
        file: outFile,
        format: 'iife',
        name: 'ApsisSucrase',
        minify: true,
      })
      return {
        bundledPackages: collectBundledPackagesFromChunks(
          output.output,
          'lib/artifact-runtimes/sucrase.min.js',
        ),
      }
    } finally {
      await bundle.close()
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

function copyLicenseFileOrThrow(srcPath, destPath) {
  if (!existsSync(srcPath)) {
    throw new Error(`[prepare-artifact-runtimes] Missing upstream license/notice file: ${srcPath}`)
  }
  copyFileSync(srcPath, destPath)
}

function escapeMarkdownCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, '; ')
}

function formatLicenseDisplay(pkg) {
  if (pkg.name === 'dompurify') {
    return 'Apache-2.0 (elected from MPL-2.0 OR Apache-2.0)'
  }
  if (pkg.name === 'lucide-react') {
    return 'ISC (with Feather-derived icons under MIT)'
  }
  return pkg.license
}

function extractPureOflText(interLicenseText) {
  const marker = 'SIL OPEN FONT LICENSE Version 1.1'
  const idx = interLicenseText.indexOf(marker)
  if (idx === -1) {
    throw new Error(
      '[prepare-artifact-runtimes] Unable to extract SIL Open Font License 1.1 text from @fontsource/inter/LICENSE',
    )
  }
  return interLicenseText.slice(idx).replace(/\r\n/g, '\n').trim()
}

function buildCompiledLicenseBundleText(attributedPackages) {
  const sections = [
    '# Bundled Third-Party Licenses & Attribution Notices for `@apsis-ai/ui-shell`',
    '',
    'This file is auto-generated by `packages/ui-shell/scripts/prepare-artifact-runtimes.mjs`',
    'from the actual Rolldown module graphs of all bundled JavaScript assets and offline fonts',
    'distributed inside `@apsis-ai/ui-shell`. Every bundled external package (`name@version`)',
    'has its complete verbatim upstream LICENSE / LICENCE / COPYING and NOTICE text(s) below.',
    '',
    `Total deduplicated bundled third-party packages: ${String(attributedPackages.length)}`,
    '',
  ]

  for (const pkg of attributedPackages) {
    sections.push('================================================================================')
    sections.push(`Package:    ${pkg.name}@${pkg.version}`)
    sections.push(`License:    ${formatLicenseDisplay(pkg)}`)
    sections.push(`Copyright:  ${pkg.copyrightSummary}`)
    sections.push(`Bundled In: ${pkg.bundles.join(', ')}`)
    sections.push(`Sources:    ${pkg.documents.map((doc) => doc.fileName).join(', ')}`)
    sections.push('================================================================================')
    for (const doc of pkg.documents) {
      if (pkg.documents.length > 1) {
        sections.push('')
        sections.push(`--- ${doc.fileName} (${doc.kind.toUpperCase()}) ---`)
      }
      sections.push('')
      sections.push(doc.content)
    }
    sections.push('')
  }

  return `${sections.join('\n').trimEnd()}\n`
}

/**
 * Generate package-local `LICENSES/` texts (including `LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt`
 * covering 100% of real bundled packages) and `THIRD_PARTY_NOTICES.md` inside `@apsis-ai/ui-shell`.
 *
 * Accepts either a structured `bundledGraph` object (`{ client, mermaid, react, reactDom, sucrase }`)
 * or a legacy `bundledMermaidPackages` array for backward compatibility.
 */
export function generateUiShellBundledLicenses(targetPkgDir, bundledGraphOrMermaid) {
  const licensesDir = join(targetPkgDir, 'LICENSES')
  rmSync(licensesDir, { recursive: true, force: true })
  mkdirSync(licensesDir, { recursive: true })

  const directRoots = {
    lucideReact: resolvePackageRootDir(targetPkgDir, 'lucide-react'),
    metalFx: resolvePackageRootDir(targetPkgDir, 'metal-fx'),
    borderBeam: resolvePackageRootDir(targetPkgDir, 'border-beam'),
    thinkingOrbs: resolvePackageRootDir(targetPkgDir, 'thinking-orbs'),
    liquidGooey: resolvePackageRootDir(targetPkgDir, 'liquid-gooey'),
    react: resolvePackageRootDir(targetPkgDir, 'react'),
    reactDom: resolvePackageRootDir(targetPkgDir, 'react-dom'),
    sucrase: resolvePackageRootDir(targetPkgDir, 'sucrase'),
    mermaid: resolvePackageRootDir(targetPkgDir, 'mermaid'),
    fontInter: resolvePackageRootDir(targetPkgDir, '@fontsource/inter'),
    fontJetbrainsMono: resolvePackageRootDir(targetPkgDir, '@fontsource/jetbrains-mono'),
    fontNotoSansSc: resolvePackageRootDir(targetPkgDir, '@fontsource/noto-sans-sc'),
    fontLxgwWenkai: resolvePackageRootDir(targetPkgDir, 'cn-fontsource-lxgw-wen-kai-screen'),
  }

  const graph = Array.isArray(bundledGraphOrMermaid)
    ? {
        client: [
          buildPackageRecord('lucide-react', directRoots.lucideReact, 'lib/client.browser.js'),
          buildPackageRecord('metal-fx', directRoots.metalFx, 'lib/client.browser.js'),
          buildPackageRecord('border-beam', directRoots.borderBeam, 'lib/client.browser.js'),
          buildPackageRecord('thinking-orbs', directRoots.thinkingOrbs, 'lib/client.browser.js'),
          buildPackageRecord('liquid-gooey', directRoots.liquidGooey, 'lib/client.browser.js'),
        ],
        mermaid: bundledGraphOrMermaid.map((pkg) =>
          pkg.id && pkg.bundles
            ? pkg
            : buildPackageRecord(pkg.name, pkg.rootDir, 'lib/artifact-runtimes/mermaid.min.js'),
        ),
        react: [buildPackageRecord('react', directRoots.react, 'lib/artifact-runtimes/react.production.min.js')],
        reactDom: [
          buildPackageRecord('react-dom', directRoots.reactDom, 'lib/artifact-runtimes/react-dom.production.min.js'),
        ],
        sucrase: [buildPackageRecord('sucrase', directRoots.sucrase, 'lib/artifact-runtimes/sucrase.min.js')],
      }
    : bundledGraphOrMermaid

  const fontPackages = BUNDLED_FONT_PACKAGES.map((fontPkgName) =>
    buildPackageRecord(fontPkgName, resolvePackageRootDir(targetPkgDir, fontPkgName), 'lib/fonts/'),
  )

  const allMerged = mergeBundledPackageGroups([
    graph.client ?? [],
    graph.react ?? [],
    graph.reactDom ?? [],
    graph.sucrase ?? [],
    graph.mermaid ?? [],
    fontPackages,
  ])

  const interLicenseRaw = readFileSync(join(directRoots.fontInter, 'LICENSE'), 'utf8')
  const oflLicenseText = extractPureOflText(interLicenseRaw)

  // Fail-closed gate: every single bundled package MUST resolve verbatim upstream license text(s).
  const attributedPackages = allMerged.map((pkg) =>
    collectPackageLicenseDocuments(pkg, { oflLicenseText }),
  )
  const attributedById = new Map(attributedPackages.map((pkg) => [pkg.id, pkg]))
  const attributedByName = new Map()
  for (const pkg of attributedPackages) {
    if (!attributedByName.has(pkg.name)) {
      attributedByName.set(pkg.name, pkg)
    }
  }

  const requireBundledDep = (name) => {
    const entry = attributedByName.get(name)
    if (!entry) {
      throw new Error(`[prepare-artifact-runtimes] Expected bundled dependency "${name}" not found`)
    }
    return entry
  }

  const dompurifyPkg = requireBundledDep('dompurify')
  const chevrotainPkg = requireBundledDep('chevrotain')
  const d3Pkg = requireBundledDep('d3')
  const d3SankeyPkg = requireBundledDep('d3-sankey')
  const d3EasePkg = requireBundledDep('d3-ease')
  const esToolkitPkg = requireBundledDep('es-toolkit')
  const khromaPkg = requireBundledDep('khroma')

  // Emit complete verbatim license & NOTICE compendium for ALL bundled packages (B-P0-01).
  writeFileSync(
    join(licensesDir, 'BUNDLED_THIRD_PARTY_LICENSES.txt'),
    buildCompiledLicenseBundleText(attributedPackages),
    'utf8',
  )

  // Retain direct standalone copies of top-level/shared license & NOTICE texts for convenience.
  copyLicenseFileOrThrow(join(dompurifyPkg.rootDir, 'LICENSE'), join(licensesDir, 'APACHE-2.0.txt'))
  copyLicenseFileOrThrow(join(directRoots.fontInter, 'LICENSE'), join(licensesDir, 'OFL-1.1.txt'))
  copyLicenseFileOrThrow(join(directRoots.lucideReact, 'LICENSE'), join(licensesDir, 'lucide-react.LICENSE.txt'))
  copyLicenseFileOrThrow(join(directRoots.metalFx, 'LICENSE'), join(licensesDir, 'metal-fx.LICENSE.txt'))
  copyLicenseFileOrThrow(join(directRoots.metalFx, 'NOTICE'), join(licensesDir, 'metal-fx.NOTICE.txt'))
  copyLicenseFileOrThrow(join(directRoots.borderBeam, 'LICENSE'), join(licensesDir, 'border-beam.LICENSE.txt'))
  copyLicenseFileOrThrow(join(directRoots.thinkingOrbs, 'LICENSE'), join(licensesDir, 'thinking-orbs.LICENSE.txt'))
  copyLicenseFileOrThrow(join(directRoots.liquidGooey, 'LICENSE'), join(licensesDir, 'liquid-gooey.LICENSE.txt'))
  copyLicenseFileOrThrow(join(directRoots.react, 'LICENSE'), join(licensesDir, 'react.LICENSE.txt'))
  copyLicenseFileOrThrow(join(directRoots.sucrase, 'LICENSE'), join(licensesDir, 'sucrase.LICENSE.txt'))
  copyLicenseFileOrThrow(join(directRoots.mermaid, 'LICENSE'), join(licensesDir, 'mermaid.LICENSE.txt'))
  copyLicenseFileOrThrow(join(chevrotainPkg.rootDir, 'LICENSE.txt'), join(licensesDir, 'chevrotain.LICENSE.txt'))
  copyLicenseFileOrThrow(join(d3Pkg.rootDir, 'LICENSE'), join(licensesDir, 'd3.LICENSE.txt'))
  copyLicenseFileOrThrow(join(d3SankeyPkg.rootDir, 'LICENSE'), join(licensesDir, 'd3-sankey.LICENSE.txt'))
  copyLicenseFileOrThrow(join(d3EasePkg.rootDir, 'LICENSE'), join(licensesDir, 'd3-ease.LICENSE.txt'))
  copyLicenseFileOrThrow(join(esToolkitPkg.rootDir, 'NOTICE'), join(licensesDir, 'es-toolkit.NOTICE.txt'))
  copyLicenseFileOrThrow(join(khromaPkg.rootDir, 'license'), join(licensesDir, 'khroma.LICENSE.txt'))

  const byBundle = (bundleLabel) =>
    attributedPackages.filter((pkg) => pkg.bundles.includes(bundleLabel))

  const renderAttributionRows = (pkgs) =>
    pkgs.map((pkg) => {
      const files = pkg.documents.map((d) => `\`${d.fileName}\``).join(', ')
      return `| \`${pkg.name}\` | \`${pkg.version}\` | ${escapeMarkdownCell(formatLicenseDisplay(pkg))} | ${escapeMarkdownCell(pkg.copyrightSummary)} | ${files} |`
    })

  const clientPkgs = byBundle('lib/client.browser.js')
  const reactPkgs = byBundle('lib/artifact-runtimes/react.production.min.js')
  const reactDomPkgs = byBundle('lib/artifact-runtimes/react-dom.production.min.js')
  const sucrasePkgs = byBundle('lib/artifact-runtimes/sucrase.min.js')
  const mermaidPkgs = byBundle('lib/artifact-runtimes/mermaid.min.js')
  const fontPkgs = byBundle('lib/fonts/')

  const reactMeta = attributedById.get(reactPkgs.find((p) => p.name === 'react')?.id ?? '') ?? requireBundledDep('react')
  const reactDomMeta = attributedById.get(reactDomPkgs.find((p) => p.name === 'react-dom')?.id ?? '') ?? requireBundledDep('react-dom')
  const sucraseMeta = attributedById.get(sucrasePkgs.find((p) => p.name === 'sucrase')?.id ?? '') ?? requireBundledDep('sucrase')
  const mermaidMeta = attributedById.get(mermaidPkgs.find((p) => p.name === 'mermaid')?.id ?? '') ?? requireBundledDep('mermaid')

  const noticeDoc = [
    '# Third-Party Notices for `@apsis-ai/ui-shell`',
    '',
    'This file is auto-generated by `scripts/prepare-artifact-runtimes.mjs` from the real Rolldown bundle module graphs so standalone distributions of `@apsis-ai/ui-shell` include complete verbatim third-party license texts and attribution notices under [`LICENSES/`](./LICENSES/).',
    '',
    `> **Complete verbatim LICENSE & NOTICE compendium for all ${String(attributedPackages.length)} deduplicated bundled third-party packages**: [\`LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt\`](./LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt)`,
    '',
    '## 1. Bundled Client Libraries (`lib/client.browser.js`)',
    '',
    '| Package | Version | License | Copyright / Attribution | Upstream Files |',
    '| :--- | :--- | :--- | :--- | :--- |',
    ...renderAttributionRows(clientPkgs),
    '| `@paper-design/shaders` (embedded unmodified in `metal-fx`) | `0.0.80` | Apache-2.0 | Copyright (c) Paper Design, Inc. | `metal-fx/NOTICE`, `APACHE-2.0.txt` |',
    '',
    '- Local patch notice: `metal-fx` carries a targeted lifecycle/WebGL listener cleanup patch (`patches/metal-fx@2.0.10.patch`); embedded `@paper-design/shaders` shader sources are untouched (see [`LICENSES/metal-fx.NOTICE.txt`](./LICENSES/metal-fx.NOTICE.txt) & [`LICENSES/APACHE-2.0.txt`](./LICENSES/APACHE-2.0.txt)).',
    '',
    '## 2. Offline Artifact Preview Runtimes (`lib/artifact-runtimes/`)',
    '',
    '| Runtime File | Source Entry | Version | License Summary | Verbatim Texts |',
    '| :--- | :--- | :--- | :--- | :--- |',
    `| \`react.production.min.js\` | \`react\` (local browser IIFE) | \`${reactMeta.version}\` | MIT (${String(reactPkgs.length)} bundled package) | [\`LICENSES/react.LICENSE.txt\`](./LICENSES/react.LICENSE.txt), [\`LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt\`](./LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt) |`,
    `| \`react-dom.production.min.js\` | \`react-dom\` (local browser IIFE) | \`${reactDomMeta.version}\` | MIT (${String(reactDomPkgs.length)} bundled packages) | [\`LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt\`](./LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt) |`,
    `| \`sucrase.min.js\` | \`sucrase\` (local browser IIFE) | \`${sucraseMeta.version}\` | MIT + Apache-2.0 (${String(sucrasePkgs.length)} bundled packages) | [\`LICENSES/sucrase.LICENSE.txt\`](./LICENSES/sucrase.LICENSE.txt), [\`LICENSES/APACHE-2.0.txt\`](./LICENSES/APACHE-2.0.txt), [\`LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt\`](./LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt) |`,
    `| \`mermaid.min.js\` | \`mermaid\` (local browser IIFE from \`mermaid.core.mjs\`, \`elkjs\` excluded) | \`${mermaidMeta.version}\` | MIT + ISC + BSD-3-Clause + Apache-2.0 (${String(mermaidPkgs.length)} bundled packages) | [\`LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt\`](./LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt), [\`LICENSES/APACHE-2.0.txt\`](./LICENSES/APACHE-2.0.txt), [\`LICENSES/es-toolkit.NOTICE.txt\`](./LICENSES/es-toolkit.NOTICE.txt) |`,
    '',
    '### Actual Packages Inlined into `lib/artifact-runtimes/react.production.min.js` & `react-dom.production.min.js`',
    '',
    '| Package | Version | License | Copyright / Attribution | Upstream Files |',
    '| :--- | :--- | :--- | :--- | :--- |',
    ...renderAttributionRows(mergeBundledPackageGroups([reactPkgs, reactDomPkgs]).map((p) => attributedById.get(p.id))),
    '',
    '### Actual Packages Inlined into `lib/artifact-runtimes/sucrase.min.js`',
    '',
    '| Package | Version | License | Copyright / Attribution | Upstream Files |',
    '| :--- | :--- | :--- | :--- | :--- |',
    ...renderAttributionRows(sucrasePkgs),
    '',
    '### Actual Packages Inlined into `lib/artifact-runtimes/mermaid.min.js`',
    '',
    '> `elkjs` and `@mermaid-js/layout-elk` (`EPL-2.0 OR GPL-3.0-or-later`) are explicitly excluded at bundle time and verified absent by hard build assertions.',
    '',
    '| Package | Version | License | Copyright / Attribution | Upstream Files |',
    '| :--- | :--- | :--- | :--- | :--- |',
    ...renderAttributionRows(mermaidPkgs),
    '',
    '## 3. Bundled Offline Fonts (`lib/fonts/`)',
    '',
    'All bundled WOFF2 font slices are redistributed under the **SIL Open Font License, Version 1.1** ([`LICENSES/OFL-1.1.txt`](./LICENSES/OFL-1.1.txt) and [`LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt`](./LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt)):',
    '',
    '| Package | Version | License | Copyright / Attribution | Upstream Files |',
    '| :--- | :--- | :--- | :--- | :--- |',
    ...renderAttributionRows(fontPkgs),
    '',
  ].join('\n')

  writeFileSync(join(targetPkgDir, 'THIRD_PARTY_NOTICES.md'), noticeDoc, 'utf8')
  return { attributedPackages }
}

export async function prepareOfflineArtifactRuntimes(targetPkgDir = pkgDir) {
  const outRoot = join(targetPkgDir, 'lib', 'artifact-runtimes')
  rmSync(outRoot, { recursive: true, force: true })
  mkdirSync(outRoot, { recursive: true })

  for (const name of ARTIFACT_RUNTIME_ALLOWLIST) {
    if (!SAFE_JS_NAME_RE.test(name)) {
      throw new Error(`[prepare-artifact-runtimes] Disallowed runtime filename: ${name}`)
    }
  }

  const files = []
  let totalBytes = 0

  const mermaidOutFile = join(outRoot, 'mermaid.min.js')
  const { bundledPackages: mermaidBundledPackages } = await bundleMermaidBrowserRuntime(
    targetPkgDir,
    mermaidOutFile,
  )
  const mermaidInfo = sha256Hex(mermaidOutFile)
  totalBytes += mermaidInfo.bytes
  files.push({
    file: 'mermaid.min.js',
    url: `${ARTIFACT_RUNTIMES_ROUTE_PREFIX}/mermaid.min.js`,
    source: 'mermaid',
    globalName: 'mermaid',
    excludedPackages: ['elkjs', '@mermaid-js/layout-elk'],
    bytes: mermaidInfo.bytes,
    sha256: mermaidInfo.sha256,
  })

  const reactOutFile = join(outRoot, 'react.production.min.js')
  const { bundledPackages: reactBundledPackages } = await bundleReactBrowserRuntime(
    targetPkgDir,
    reactOutFile,
  )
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
  const { bundledPackages: reactDomBundledPackages } = await bundleReactDomBrowserRuntime(
    targetPkgDir,
    reactDomOutFile,
  )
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
  const { bundledPackages: sucraseBundledPackages } = await bundleSucraseBrowserRuntime(
    targetPkgDir,
    sucraseOutFile,
  )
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

  // Trace real third-party npm packages bundled into `lib/client.browser.js`.
  const clientBundledPackages = await collectUiShellClientBundledPackages(targetPkgDir)

  // Final hard compliance gate on emitted `mermaid.min.js` before publishing manifest.
  assertNoForbiddenElkRuntime(mermaidOutFile)

  // Emit package-local LICENSES/ (including complete verbatim compendium) and THIRD_PARTY_NOTICES.md.
  const { attributedPackages } = generateUiShellBundledLicenses(targetPkgDir, {
    client: clientBundledPackages,
    mermaid: mermaidBundledPackages,
    react: reactBundledPackages,
    reactDom: reactDomBundledPackages,
    sucrase: sucraseBundledPackages,
  })

  const manifest = {
    routePrefix: ARTIFACT_RUNTIMES_ROUTE_PREFIX,
    allowlist: [...ARTIFACT_RUNTIME_ALLOWLIST],
    totalFiles: files.length,
    totalBytes,
    bundledThirdPartyPackageCount: attributedPackages.length,
    files,
  }
  writeFileSync(join(outRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return manifest
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = await prepareOfflineArtifactRuntimes(pkgDir)
  const kb = (manifest.totalBytes / 1024).toFixed(1)
  process.stdout.write(
    `[prepare-artifact-runtimes] Prepared ${String(manifest.totalFiles)} runtime file(s) (${kb} KB) -> lib/artifact-runtimes/ (ELK-free assertion passed + ${String(manifest.bundledThirdPartyPackageCount)} third-party licenses collected)\n`,
  )
}
