#!/usr/bin/env node
/**
 * Prepare offline WOFF2 font slices into `lib/fonts/{inter,jetbrains-mono,noto-sans-sc,lxgw-wenkai-screen}/`
 * and emit `lib/fonts/fonts.css` with document-relative `url(apsis-fonts/...)` references,
 * exact family names matching `src/styles/tokens.css`, `font-display: swap`, and preserved
 * `unicode-range` slices (weights 400/500/600/700 for UI/body/code, weight 400 for display).
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgDir = resolve(__dirname, '..')

const WEIGHTS = ['400', '500', '600', '700']
const SAFE_WOFF2_NAME_RE = /^[A-Za-z0-9._-]+\.woff2$/

const FONTSOURCE_SPECS = [
  {
    pkg: '@fontsource/inter',
    slug: 'inter',
    expectedFamily: 'Inter',
    weights: WEIGHTS,
  },
  {
    pkg: '@fontsource/jetbrains-mono',
    slug: 'jetbrains-mono',
    expectedFamily: 'JetBrains Mono',
    weights: WEIGHTS,
  },
  {
    pkg: '@fontsource/noto-sans-sc',
    slug: 'noto-sans-sc',
    expectedFamily: 'Noto Sans SC',
    weights: WEIGHTS,
  },
]

const CN_FONTSOURCE_SPECS = [
  {
    pkg: 'cn-fontsource-lxgw-wen-kai-screen',
    slug: 'lxgw-wenkai-screen',
    expectedFamily: 'LXGW WenKai Screen',
    cssEntry: 'font.css',
    weight: '400',
  },
]

const WOFF2_SRC_RE = /src:\s*url\(\.\/files\/([A-Za-z0-9._-]+\.woff2)\)\s*format\(['"]woff2['"]\)(?:\s*,\s*url\([^)]+\)\s*format\(['"][^'"]+['"]\))*;/g
const CN_FONT_FACE_BLOCK_RE = /@font-face\s*\{([^}]+)\}/g
const CN_URL_RE = /url\(\s*['"]?([^'")\s]+)['"]?\s*\)/i
const CN_UNICODE_RANGE_RE = /unicode-range:\s*([^;]+);/i

function prepareFontsourceFamily(req, outRoot, spec, cssChunks) {
  const pkgJsonPath = req.resolve(`${spec.pkg}/package.json`)
  const sourcePkgDir = dirname(pkgJsonPath)
  const sourceFilesDir = join(sourcePkgDir, 'files')
  const destDir = join(outRoot, spec.slug)
  mkdirSync(destDir, { recursive: true })

  const copiedFiles = new Set()
  let totalBytes = 0
  let faceCount = 0

  for (const weight of spec.weights) {
    const weightCssPath = join(sourcePkgDir, `${weight}.css`)
    if (!existsSync(weightCssPath)) {
      throw new Error(`[prepare-fonts] Missing ${weightCssPath}`)
    }
    const rawCss = readFileSync(weightCssPath, 'utf8')
    if (/https?:\/\//i.test(rawCss)) {
      throw new Error(`[prepare-fonts] Unexpected remote URL in ${weightCssPath}`)
    }

    const rewritten = rawCss.replace(WOFF2_SRC_RE, (_match, fileName) => {
      if (!SAFE_WOFF2_NAME_RE.test(fileName)) {
        throw new Error(`[prepare-fonts] Unsafe or non-lowercase woff2 filename: ${fileName}`)
      }
      const srcFile = join(sourceFilesDir, fileName)
      if (!existsSync(srcFile)) {
        throw new Error(`[prepare-fonts] Missing referenced woff2 asset: ${srcFile}`)
      }
      if (!copiedFiles.has(fileName)) {
        const destFile = join(destDir, fileName)
        copyFileSync(srcFile, destFile)
        totalBytes += statSync(destFile).size
        copiedFiles.add(fileName)
      }
      faceCount += 1
      return `src: url(apsis-fonts/${spec.slug}/${fileName}) format('woff2');`
    })

    if (/\.woff['")]/i.test(rewritten)) {
      throw new Error(`[prepare-fonts] Legacy .woff reference remained in ${spec.pkg}/${weight}.css`)
    }
    if (/\.\/files\//i.test(rewritten)) {
      throw new Error(`[prepare-fonts] Unrewritten ./files/ reference remained in ${spec.pkg}/${weight}.css`)
    }
    if (!rewritten.includes(`font-family: '${spec.expectedFamily}';`)) {
      throw new Error(`[prepare-fonts] Expected font-family '${spec.expectedFamily}' in ${spec.pkg}/${weight}.css`)
    }

    cssChunks.push(rewritten.trim())
  }

  return {
    package: spec.pkg,
    family: spec.expectedFamily,
    weights: spec.weights,
    fileCount: copiedFiles.size,
    faceCount,
    bytes: totalBytes,
  }
}

function prepareCnFontsourceFamily(req, outRoot, spec, cssChunks) {
  const pkgJsonPath = req.resolve(`${spec.pkg}/package.json`)
  const sourcePkgDir = dirname(pkgJsonPath)
  const cssPath = join(sourcePkgDir, spec.cssEntry)
  if (!existsSync(cssPath)) {
    throw new Error(`[prepare-fonts] Missing ${cssPath}`)
  }

  const rawCss = readFileSync(cssPath, 'utf8')
  if (/https?:\/\//i.test(rawCss)) {
    throw new Error(`[prepare-fonts] Unexpected remote URL in ${cssPath}`)
  }

  const destDir = join(outRoot, spec.slug)
  mkdirSync(destDir, { recursive: true })

  const copiedFiles = new Set()
  let totalBytes = 0
  let faceCount = 0
  const faceRules = []

  CN_FONT_FACE_BLOCK_RE.lastIndex = 0
  let match
  while ((match = CN_FONT_FACE_BLOCK_RE.exec(rawCss)) !== null) {
    const body = match[1]
    const urlMatch = CN_URL_RE.exec(body)
    if (!urlMatch) {
      throw new Error(`[prepare-fonts] Missing url(...) in ${spec.pkg}/${spec.cssEntry}`)
    }
    const rawFileRef = urlMatch[1].replace(/^\.\//, '')
    if (!SAFE_WOFF2_NAME_RE.test(rawFileRef)) {
      throw new Error(`[prepare-fonts] Unsafe or non-lowercase woff2 filename in ${spec.pkg}: ${rawFileRef}`)
    }

    const srcFile = join(sourcePkgDir, rawFileRef)
    if (!existsSync(srcFile)) {
      throw new Error(`[prepare-fonts] Missing referenced woff2 asset: ${srcFile}`)
    }

    if (!copiedFiles.has(rawFileRef)) {
      const destFile = join(destDir, rawFileRef)
      copyFileSync(srcFile, destFile)
      totalBytes += statSync(destFile).size
      copiedFiles.add(rawFileRef)
    }

    const rangeMatch = CN_UNICODE_RANGE_RE.exec(body)
    if (!rangeMatch) {
      throw new Error(`[prepare-fonts] Missing unicode-range in ${spec.pkg}/${spec.cssEntry} for ${rawFileRef}`)
    }
    const unicodeRange = rangeMatch[1].trim()

    faceRules.push(
      `@font-face {\n` +
        `  font-family: '${spec.expectedFamily}';\n` +
        `  font-style: normal;\n` +
        `  font-display: swap;\n` +
        `  font-weight: ${spec.weight};\n` +
        `  src: url(apsis-fonts/${spec.slug}/${rawFileRef}) format('woff2');\n` +
        `  unicode-range: ${unicodeRange};\n` +
        `}`,
    )
    faceCount += 1
  }

  if (faceCount === 0) {
    throw new Error(`[prepare-fonts] No @font-face rules parsed from ${cssPath}`)
  }

  cssChunks.push(faceRules.join('\n\n'))

  return {
    package: spec.pkg,
    family: spec.expectedFamily,
    weights: [spec.weight],
    fileCount: copiedFiles.size,
    faceCount,
    bytes: totalBytes,
  }
}

export function prepareOfflineFonts(targetPkgDir = pkgDir) {
  const req = createRequire(join(targetPkgDir, 'package.json'))
  const outRoot = join(targetPkgDir, 'lib', 'fonts')
  rmSync(outRoot, { recursive: true, force: true })
  mkdirSync(outRoot, { recursive: true })

  const cssChunks = [
    '/* Auto-generated by scripts/prepare-fonts.mjs — offline SIL OFL 1.1 fonts (UI/body/code 400-700, display 400). */',
  ]
  const summary = {}

  for (const spec of FONTSOURCE_SPECS) {
    summary[spec.slug] = prepareFontsourceFamily(req, outRoot, spec, cssChunks)
  }

  for (const spec of CN_FONTSOURCE_SPECS) {
    summary[spec.slug] = prepareCnFontsourceFamily(req, outRoot, spec, cssChunks)
  }

  const finalCss = `${cssChunks.join('\n\n')}\n`
  const cssOutPath = join(outRoot, 'fonts.css')
  writeFileSync(cssOutPath, finalCss, 'utf8')

  const totalFiles = Object.values(summary).reduce((acc, item) => acc + item.fileCount, 0)
  const totalBytes = Object.values(summary).reduce((acc, item) => acc + item.bytes, 0)
  const manifest = {
    routePrefix: '/apsis-fonts',
    weights: WEIGHTS,
    totalFiles,
    totalBytes,
    families: summary,
  }
  writeFileSync(join(outRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return manifest
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = prepareOfflineFonts(pkgDir)
  const mb = (manifest.totalBytes / (1024 * 1024)).toFixed(2)
  process.stdout.write(
    `[prepare-fonts] Prepared ${String(manifest.totalFiles)} woff2 files (${mb} MB) -> lib/fonts/\n`,
  )
}
