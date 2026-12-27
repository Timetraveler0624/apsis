#!/usr/bin/env node
/**
 * Verify release update manifests (`latest.yml`, `latest-linux.yml`, `latest-mac.yml`)
 * and complete platform/arch asset bundles using streaming SHA-512 hashing (safe for >600 MB AppImages).
 *
 * Usage:
 *   node apps/desktop/scripts/verify-release-manifests.mjs <stageDir> <expectedVersion> [--check-sha256sums]
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REQUIRED_MANIFESTS = ['latest.yml', 'latest-linux.yml', 'latest-mac.yml']
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+$/
const SHA512_BASE64_RE = /^[A-Za-z0-9+/]{86}==$/

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function sha512Base64Streaming(filePath) {
  const hash = createHash('sha512')
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk)
  }
  return hash.digest('base64')
}

export function parseReleaseManifest(text, manifestName = 'latest.yml') {
  const verMatch = /^version:\s*['"]?([^\s'"]+)['"]?\s*$/m.exec(text)
  const version = verMatch?.[1]
  assert(version, `Missing version in ${manifestName}`)

  const entries = []
  const lines = text.split(/\r?\n/)
  let inFiles = false
  let current = null

  const flush = () => {
    if (!current) return
    assert(current.url && current.sha512, `Incomplete file entry in ${manifestName}`)
    entries.push(current)
    current = null
  }

  for (const rawLine of lines) {
    if (/^files:\s*$/.test(rawLine)) {
      inFiles = true
      continue
    }
    if (inFiles && /^\S/.test(rawLine)) {
      flush()
      inFiles = false
    }
    if (!inFiles) continue

    const urlItemMatch = /^\s*-\s*url:\s*(.+?)\s*$/.exec(rawLine)
    if (urlItemMatch) {
      flush()
      current = { url: urlItemMatch[1].replace(/^['"]|['"]$/g, '') }
      continue
    }
    if (current) {
      const shaMatch = /^\s+sha512:\s*(.+?)\s*$/.exec(rawLine)
      if (shaMatch) {
        current.sha512 = shaMatch[1].replace(/^['"]|['"]$/g, '')
      }
      const sizeMatch = /^\s+size:\s*(\d+)\s*$/.exec(rawLine)
      if (sizeMatch) {
        current.size = Number(sizeMatch[1])
      }
    }
  }
  flush()

  const topPathMatch = /^path:\s*['"]?([^\r\n'"]+)['"]?\s*$/m.exec(text)
  const topShaMatch = /^sha512:\s*['"]?([^\r\n'"]+)['"]?\s*$/m.exec(text)
  const topPath = topPathMatch?.[1]?.trim()
  const topSha512 = topShaMatch?.[1]?.trim()
  if (entries.length === 0 && topPath && topSha512) {
    entries.push({ url: topPath, sha512: topSha512 })
  }

  assert(entries.length > 0, `${manifestName} has no file entries`)
  return { version, entries, topPath, topSha512 }
}

function assertNonEmptyFile(dir, fileName, context) {
  const full = join(dir, fileName)
  assert(existsSync(full), `Missing required ${context}: ${fileName}`)
  assert(statSync(full).size > 0, `Empty required ${context}: ${fileName}`)
}

function assertPlatformManifestCompleteness(dir, manifest, expectedVersion, entryUrls) {
  const ver = escapeRegex(expectedVersion)
  if (manifest === 'latest.yml') {
    const expectedWin = `apsis-${expectedVersion}-win-x64.exe`
    assert(
      entryUrls.includes(expectedWin),
      `latest.yml must reference ${expectedWin} (found: ${entryUrls.join(', ')})`,
    )
    assert(
      entryUrls.every(url => url === expectedWin),
      `latest.yml contains unexpected non-Windows entries: ${entryUrls.join(', ')}`,
    )
    assertNonEmptyFile(dir, `${expectedWin}.blockmap`, 'Windows blockmap')
    return
  }

  if (manifest === 'latest-linux.yml') {
    const linuxRe = new RegExp(`^apsis-${ver}-linux-(?:x86_64|x64)\\.AppImage$`)
    assert(
      entryUrls.some(url => linuxRe.test(url)),
      `latest-linux.yml must reference an x64/x86_64 Linux AppImage for v${expectedVersion} (found: ${entryUrls.join(', ')})`,
    )
    assert(
      entryUrls.every(url => linuxRe.test(url)),
      `latest-linux.yml contains unexpected non-Linux entries: ${entryUrls.join(', ')}`,
    )
    return
  }

  if (manifest === 'latest-mac.yml') {
    const expectedArmZip = `apsis-${expectedVersion}-mac-arm64.zip`
    const expectedX64Zip = `apsis-${expectedVersion}-mac-x64.zip`
    assert(
      entryUrls.includes(expectedArmZip),
      `latest-mac.yml is missing arm64 ZIP ${expectedArmZip} (found: ${entryUrls.join(', ')})`,
    )
    assert(
      entryUrls.includes(expectedX64Zip),
      `latest-mac.yml is missing x64 ZIP ${expectedX64Zip} (found: ${entryUrls.join(', ')})`,
    )
    const macZipRe = new RegExp(`^apsis-${ver}-mac-(?:arm64|x64)\\.zip$`)
    assert(
      entryUrls.every(url => macZipRe.test(url)),
      `latest-mac.yml contains unexpected non-macOS entries: ${entryUrls.join(', ')}`,
    )
    for (const companion of [
      `apsis-${expectedVersion}-mac-arm64.dmg`,
      `apsis-${expectedVersion}-mac-x64.dmg`,
      `${expectedArmZip}.blockmap`,
      `${expectedX64Zip}.blockmap`,
    ]) {
      assertNonEmptyFile(dir, companion, 'macOS companion artifact')
    }
  }
}

export async function verifyReleaseManifests(
  stageDir,
  expectedVersion,
  options = {},
) {
  const manifests = Array.isArray(options)
    ? options
    : (options.manifests ?? REQUIRED_MANIFESTS)
  const checkPlatformBundle = Array.isArray(options) ? false : (options.strictBundle ?? true)
  const checkSha256Sums = Array.isArray(options) ? false : (options.checkSha256Sums ?? false)

  const dir = resolve(stageDir)
  let checkedFiles = 0
  for (const manifest of manifests) {
    const manifestPath = join(dir, manifest)
    assert(existsSync(manifestPath), `Missing manifest: ${manifest}`)
    const parsed = parseReleaseManifest(readFileSync(manifestPath, 'utf8'), manifest)
    assert.equal(parsed.version, expectedVersion, `${manifest} version mismatch`)

    const entryUrls = parsed.entries.map(e => e.url)
    if (checkPlatformBundle) {
      assertPlatformManifestCompleteness(dir, manifest, expectedVersion, entryUrls)
    }

    for (const entry of parsed.entries) {
      assert(
        SAFE_FILENAME_RE.test(entry.url) && !entry.url.includes('..'),
        `Unsafe filename in ${manifest}: ${entry.url}`,
      )
      assert(SHA512_BASE64_RE.test(entry.sha512), `Invalid SHA-512 format for ${entry.url} in ${manifest}`)
      const filePath = join(dir, entry.url)
      assert(existsSync(filePath), `Missing file referenced by ${manifest}: ${entry.url}`)
      const size = statSync(filePath).size
      assert(size > 0, `Empty artifact referenced by ${manifest}: ${entry.url}`)
      if (entry.size !== undefined) {
        assert.equal(size, entry.size, `Size mismatch for ${entry.url} in ${manifest}`)
      }
      const actualSha = await sha512Base64Streaming(filePath)
      assert.equal(actualSha, entry.sha512, `SHA-512 mismatch for ${entry.url} in ${manifest}`)
      checkedFiles += 1
    }

    if (parsed.topPath && parsed.topSha512) {
      const matched = parsed.entries.find(e => e.url === parsed.topPath)
      assert(matched && matched.sha512 === parsed.topSha512, `Top-level path/sha512 mismatch in ${manifest}`)
    }
  }

  if (checkSha256Sums) {
    const sumsPath = join(dir, 'SHA256SUMS.txt')
    assert(existsSync(sumsPath), 'Missing SHA256SUMS.txt')
    const listed = new Set()
    for (const rawLine of readFileSync(sumsPath, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      const m = /^[0-9a-f]{64}\s+\*?(.+)$/i.exec(line)
      assert(m?.[1], `Malformed SHA256SUMS.txt entry: ${line}`)
      listed.add(m[1].trim())
    }
    const versionedArtifacts = readdirSync(dir).filter(name => name.startsWith('apsis-'))
    assert(versionedArtifacts.length > 0, 'No apsis-* versioned artifacts present')
    for (const artifact of versionedArtifacts) {
      assert(listed.has(artifact), `SHA256SUMS.txt does not cover versioned artifact: ${artifact}`)
    }
  }

  return { checkedManifests: manifests.length, checkedFiles }
}

const isCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isCli) {
  const args = process.argv.slice(2)
  const checkSha256Sums = args.includes('--check-sha256sums')
  const positional = args.filter(a => !a.startsWith('--'))
  const [stageDir, expectedVersion] = positional
  if (!stageDir || !expectedVersion) {
    console.error('Usage: node verify-release-manifests.mjs <stageDir> <expectedVersion> [--check-sha256sums]')
    process.exit(2)
  }
  const summary = await verifyReleaseManifests(stageDir, expectedVersion, {
    strictBundle: true,
    checkSha256Sums,
  })
  console.log(
    `PASS verified ${String(summary.checkedManifests)} manifests and ${String(summary.checkedFiles)} artifact SHA-512 digests for v${expectedVersion}`,
  )
}
