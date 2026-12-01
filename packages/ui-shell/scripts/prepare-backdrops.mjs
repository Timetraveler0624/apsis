#!/usr/bin/env node
/**
 * Prepare curated built-in offline WebP backdrop plates from `assets/backdrops/`
 * into `lib/backdrops/` and emit `lib/backdrops/manifest.json`.
 *
 * Strictly validates lowercase `.webp` filenames matching `SAFE_SEGMENT` and verifies
 * WebP RIFF/WEBP container magic bytes so corrupt or unexpected assets fail the build early.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgDir = resolve(__dirname, '..')

const SAFE_WEBP_NAME_RE = /^[A-Za-z0-9._-]+\.webp$/
const ROUTE_PREFIX = '/apsis-backdrops'

function assertValidWebpHeader(filePath) {
  const buf = readFileSync(filePath)
  if (buf.byteLength < 12) {
    throw new Error(`[prepare-backdrops] Invalid WebP file (too small): ${filePath}`)
  }
  const riff = buf.toString('ascii', 0, 4)
  const webp = buf.toString('ascii', 8, 12)
  if (riff !== 'RIFF' || webp !== 'WEBP') {
    throw new Error(`[prepare-backdrops] Invalid WebP magic header in ${filePath}`)
  }
  return buf.byteLength
}

export function prepareOfflineBackdrops(targetPkgDir = pkgDir) {
  const srcRoot = join(targetPkgDir, 'assets', 'backdrops')
  if (!existsSync(srcRoot)) {
    throw new Error(`[prepare-backdrops] Missing curated backdrops source directory: ${srcRoot}`)
  }

  const outRoot = join(targetPkgDir, 'lib', 'backdrops')
  rmSync(outRoot, { recursive: true, force: true })
  mkdirSync(outRoot, { recursive: true })

  const entries = readdirSync(srcRoot, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )

  const files = []
  let totalBytes = 0

  for (const entry of entries) {
    if (!entry.isFile()) continue
    const fileName = entry.name
    if (!SAFE_WEBP_NAME_RE.test(fileName)) {
      throw new Error(
        `[prepare-backdrops] Unexpected or unsafe backdrop asset "${fileName}" (only safe lowercase .webp files are allowed)`,
      )
    }

    const srcFile = join(srcRoot, fileName)
    assertValidWebpHeader(srcFile)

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

  if (files.length === 0) {
    throw new Error(`[prepare-backdrops] No .webp backdrop plates found in ${srcRoot}`)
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
  const manifest = prepareOfflineBackdrops(pkgDir)
  const kb = (manifest.totalBytes / 1024).toFixed(1)
  process.stdout.write(
    `[prepare-backdrops] Prepared ${String(manifest.totalFiles)} webp file(s) (${kb} KB) -> lib/backdrops/\n`,
  )
}
