#!/usr/bin/env node
/**
 * Prepare curated built-in brand icon assets (`favicon.svg`, `favicon.ico`, `apple-touch-icon.png`)
 * from `assets/brand/` into `lib/brand/` and emit `lib/brand/manifest.json`.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgDir = resolve(__dirname, '..')

const ROUTE_PREFIX = '/apsis-brand'
const EXPECTED_BRAND_FILES = [
  'favicon.svg',
  'favicon.ico',
  'apple-touch-icon.png',
  'apsis-mark.png',
]

function validateBrandAsset(fileName, filePath) {
  const buf = readFileSync(filePath)
  if (buf.byteLength === 0) {
    throw new Error(`[prepare-brand] Empty brand asset: ${filePath}`)
  }
  if (fileName.endsWith('.svg')) {
    const text = buf.toString('utf8').trim()
    if (!text.startsWith('<svg') || !text.includes('</svg>')) {
      throw new Error(`[prepare-brand] Invalid SVG markup in ${filePath}`)
    }
  } else if (fileName.endsWith('.ico')) {
    if (buf.byteLength < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) {
      throw new Error(`[prepare-brand] Invalid ICO header in ${filePath}`)
    }
  } else if (fileName.endsWith('.png')) {
    const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    if (buf.byteLength < 8 || !buf.subarray(0, 8).equals(pngSig)) {
      throw new Error(`[prepare-brand] Invalid PNG header in ${filePath}`)
    }
  }
  return buf.byteLength
}

export function prepareOfflineBrandAssets(targetPkgDir = pkgDir) {
  const srcRoot = join(targetPkgDir, 'assets', 'brand')
  if (!existsSync(srcRoot)) {
    throw new Error(`[prepare-brand] Missing brand source directory: ${srcRoot}`)
  }

  const outRoot = join(targetPkgDir, 'lib', 'brand')
  rmSync(outRoot, { recursive: true, force: true })
  mkdirSync(outRoot, { recursive: true })

  const files = []
  let totalBytes = 0

  for (const fileName of EXPECTED_BRAND_FILES) {
    const srcFile = join(srcRoot, fileName)
    if (!existsSync(srcFile)) {
      throw new Error(`[prepare-brand] Missing required brand asset: ${srcFile}`)
    }
    validateBrandAsset(fileName, srcFile)
    const destFile = join(outRoot, fileName)
    copyFileSync(srcFile, destFile)
    const bytes = statSync(destFile).size
    totalBytes += bytes
    files.push({
      file: fileName,
      url: `${ROUTE_PREFIX}/${fileName}`,
      bytes,
    })
  }

  const manifest = {
    routePrefix: ROUTE_PREFIX,
    totalFiles: files.length,
    totalBytes,
    files,
  }
  writeFileSync(join(outRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return manifest
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = prepareOfflineBrandAssets(pkgDir)
  const kb = (manifest.totalBytes / 1024).toFixed(1)
  process.stdout.write(
    `[prepare-brand] Prepared ${String(manifest.totalFiles)} brand asset(s) (${kb} KB) -> lib/brand/\n`,
  )
}
