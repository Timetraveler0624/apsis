export type DesktopUpdateSource = 'auto' | 'mirror' | 'github'
export type ResolvedUpdateSource = 'mirror' | 'github'

export const GITHUB_UPDATE_FEED = { provider: 'github', owner: 'Timetraveler0624', repo: 'apsis' } as const
export const MIRROR_UPDATE_URL = 'https://dl.dangolab.com/apsis/'
export const MIRROR_UPDATE_FEED = { provider: 'generic', url: MIRROR_UPDATE_URL } as const
export const RELEASES_URL = `https://github.com/${GITHUB_UPDATE_FEED.owner}/${GITHUB_UPDATE_FEED.repo}/releases/latest`

export type UpdateFeedConfig = typeof GITHUB_UPDATE_FEED | { readonly provider: 'generic'; readonly url: string }

export interface UpdateFeedPlanEntry {
  readonly source: ResolvedUpdateSource
  readonly feed: UpdateFeedConfig
}

const SAFE_SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/
const SAFE_BASENAME_RE = /^[A-Za-z0-9._-]+$/

export function isDesktopUpdateSource(value: unknown): value is DesktopUpdateSource {
  return value === 'auto' || value === 'mirror' || value === 'github'
}

export function isChineseUpdateLocale(locale?: string): boolean {
  return typeof locale === 'string' && /^zh(?:[-_]|$)/i.test(locale.trim())
}

// Shared by the build config and the test-only runtime override. Never accept a URL from IPC.
export function updateFeed(url?: string, test = false): UpdateFeedConfig {
  if (url === undefined || url === '') return GITHUB_UPDATE_FEED
  const value = new URL(url)
  const loopback = test && /^http:\/\/127\.0\.0\.1(?::\d+)?(?:\/|$)/i.test(url) && value.hostname === '127.0.0.1'
  if ((!/^https:\/\/[^/]/i.test(url) && !loopback) || /[\s\\?#]/.test(url) || value.username || value.password) {
    throw new Error('Expected an HTTPS update directory without credentials, query or fragment')
  }
  if (!value.pathname.endsWith('/')) value.pathname += '/'
  return { provider: 'generic', url: value.href } as const
}

/**
 * Detect a custom build-time generic HTTPS mirror written into `resources/app-update.yml`
 * via `APSIS_UPDATE_FEED_URL` (distinct from the official R2 mirror and GitHub Releases).
 */
export function parseCustomBuildFeedFromAppUpdateYaml(yamlText: string): UpdateFeedConfig | undefined {
  const providerMatch = /^\s*provider:\s*['"]?([A-Za-z0-9_-]+)['"]?\s*$/m.exec(yamlText)
  if (!providerMatch || providerMatch[1] !== 'generic') return undefined
  const urlMatch = /^\s*url:\s*['"]?([^\r\n'"]+)['"]?\s*$/m.exec(yamlText)
  if (!urlMatch?.[1]) return undefined
  const normalized = updateFeed(urlMatch[1].trim(), false)
  if (normalized.provider !== 'generic') return undefined
  if (normalized.url.toLowerCase() === MIRROR_UPDATE_URL.toLowerCase()) return undefined
  return normalized
}

/**
 * Derive a trusted HTTPS manual download URL strictly from hardcoded origins and validated version/filenames.
 * Never accepts arbitrary URLs from feeds or IPC.
 */
export function resolveManualDownloadUrl(options: {
  readonly resolvedSource?: ResolvedUpdateSource
  readonly version?: string
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly fileNames?: readonly string[]
  readonly customMirrorUrl?: string
}): string {
  if (options.resolvedSource !== 'mirror') return RELEASES_URL
  const baseUrl = options.customMirrorUrl
    ? (() => {
        const parsed = updateFeed(options.customMirrorUrl, false)
        return parsed.provider === 'generic' ? parsed.url : MIRROR_UPDATE_URL
      })()
    : MIRROR_UPDATE_URL
  const version = options.version?.trim()
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch

  if (platform === 'darwin') {
    if (version && SAFE_SEMVER_RE.test(version) && (arch === 'arm64' || arch === 'x64')) {
      return `${baseUrl}apsis-${version}-mac-${arch}.dmg`
    }
    return RELEASES_URL
  }

  const expectedExt = platform === 'win32' ? '.exe' : platform === 'linux' ? '.AppImage' : ''
  if (expectedExt && options.fileNames) {
    for (const rawName of options.fileNames) {
      const name = rawName.trim()
      if (SAFE_BASENAME_RE.test(name) && !name.includes('..') && name.endsWith(expectedExt)) {
        return `${baseUrl}${name}`
      }
    }
  }
  return RELEASES_URL
}

/**
 * Resolve the ordered update source failover plan for a single unified binary:
 * - If a custom non-official build-time mirror was baked into `app-update.yml` via `APSIS_UPDATE_FEED_URL`,
 *   honor that explicit custom build feed.
 * - `'mirror'` / `'github'` honor the explicit user choice with no unsolicited failover.
 * - `'auto'` prefers the China-friendly R2 mirror on `zh*` locales and GitHub Releases otherwise,
 *   automatically failing over to the other trusted source on network failure or timeout.
 * - In `test` mode (`APSIS_UPDATE_TEST=1`), accepts 1 loopback feed or a comma-separated
 *   `mirrorUrl,githubUrl` pair so automated smoke & unit tests can verify deterministic failover.
 */
export function resolveUpdateFeedPlan(
  source: DesktopUpdateSource = 'auto',
  options?: {
    readonly locale?: string
    readonly test?: boolean
    readonly testFeedUrl?: string
    readonly customBuildFeed?: UpdateFeedConfig
  },
): readonly UpdateFeedPlanEntry[] {
  const preferMirror = isChineseUpdateLocale(options?.locale)
  if (options?.test && options.testFeedUrl !== undefined && options.testFeedUrl !== '') {
    const trimmed = options.testFeedUrl.trim()
    if (!trimmed) {
      throw new Error('Expected a non-empty test update feed URL')
    }
    const parts = trimmed.split(',').map(part => part.trim())
    if (parts.length === 1 && parts[0]) {
      return [{ source: source === 'github' ? 'github' : 'mirror', feed: updateFeed(parts[0], true) }]
    }
    if (parts.length === 2 && parts[0] && parts[1]) {
      const mirrorEntry: UpdateFeedPlanEntry = { source: 'mirror', feed: updateFeed(parts[0], true) }
      const githubEntry: UpdateFeedPlanEntry = { source: 'github', feed: updateFeed(parts[1], true) }
      if (source === 'mirror') return [mirrorEntry]
      if (source === 'github') return [githubEntry]
      return preferMirror ? [mirrorEntry, githubEntry] : [githubEntry, mirrorEntry]
    }
    throw new Error('Expected one test update feed URL or a mirror,github pair')
  }

  if (options?.customBuildFeed && options.customBuildFeed.provider === 'generic') {
    return [{ source: 'mirror', feed: options.customBuildFeed }]
  }

  const mirrorEntry: UpdateFeedPlanEntry = { source: 'mirror', feed: MIRROR_UPDATE_FEED }
  const githubEntry: UpdateFeedPlanEntry = { source: 'github', feed: GITHUB_UPDATE_FEED }
  if (source === 'mirror') return [mirrorEntry]
  if (source === 'github') return [githubEntry]
  return preferMirror ? [mirrorEntry, githubEntry] : [githubEntry, mirrorEntry]
}
