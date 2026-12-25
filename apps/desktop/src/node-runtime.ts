/**
 * System Node.js runtime gate for the managed Apsis Host worker.
 *
 * DSH `0.3.0-rc.5` requires `^24.22.3 || >=26.13.1` (undici security floor bundled in Node).
 * Node 25.x and 26.0.0–26.13.0 are rejected, as is anything below 24.22.3.
 */

/** Human-readable engines range kept in sync with the root `package.json#engines.node`. */
export const REQUIRED_NODE_RANGE = '^24.22.3 || >=26.13.1'

interface ParsedNodeVersion {
  readonly major: number
  readonly minor: number
  readonly patch: number
}

/** Parse `v26.15.1` / `26.15.1` / `24.22.3-nightly…` into numeric components, or `undefined`. */
export function parseNodeVersion(versionText: string): ParsedNodeVersion | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(versionText.trim())
  if (!match) return undefined
  const [, majorStr = '', minorStr = '', patchStr = ''] = match
  const major = Number.parseInt(majorStr, 10)
  const minor = Number.parseInt(minorStr, 10)
  const patch = Number.parseInt(patchStr, 10)
  if (![major, minor, patch].every(Number.isSafeInteger)) return undefined
  return { major, minor, patch }
}

function atLeast(version: ParsedNodeVersion, minor: number, patch: number): boolean {
  return version.minor > minor || (version.minor === minor && version.patch >= patch)
}

/** Whether `versionText` satisfies {@link REQUIRED_NODE_RANGE}. */
export function isSupportedNodeVersion(versionText: string): boolean {
  const version = parseNodeVersion(versionText)
  if (!version) return false
  if (version.major === 24) return atLeast(version, 22, 3)
  if (version.major === 26) return atLeast(version, 13, 1)
  return version.major > 26
}
