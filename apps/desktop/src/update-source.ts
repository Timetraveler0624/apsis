const github = { provider: 'github', owner: 'Timetraveler0624', repo: 'apsis' } as const

export const RELEASES_URL = `https://github.com/${github.owner}/${github.repo}/releases/latest`

// Shared by the build config and the test-only runtime override. Never accept a URL from IPC.
export function updateFeed(url?: string, test = false) {
  if (url === undefined || url === '') return github
  const value = new URL(url)
  const loopback = test && /^http:\/\/127\.0\.0\.1(?::\d+)?(?:\/|$)/i.test(url) && value.hostname === '127.0.0.1'
  if ((!/^https:\/\/[^/]/i.test(url) && !loopback) || /[\s\\?#]/.test(url) || value.username || value.password) {
    throw new Error('Expected an HTTPS update directory without credentials, query or fragment')
  }
  if (!value.pathname.endsWith('/')) value.pathname += '/'
  return { provider: 'generic', url: value.href } as const
}
