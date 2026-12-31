/** One tag controls all four installer names and page labels.
 * The desktop updater resolves them directly beside the mirror feed. */
export const VERSION = 'v0.2.0'
export const MIRROR = 'https://dl.dangolab.com/apsis/'
export const GITHUB = 'https://github.com/Timetraveler0624/apsis'
export const RELEASES = GITHUB + '/releases/latest'
export const AUTHOR = 'https://dangolab.com'
export const DOCS = '/docs/'
export const DOCS_EN = '/en/docs/'

export const systems = {
  win: { name: 'Windows', build: 'x64', file: 'win-x64.exe', icon: 'windows' },
  arm: { name: 'macOS', build: 'Apple Silicon', file: 'mac-arm64.dmg', icon: 'apple' },
  intel: { name: 'macOS', build: 'Intel', file: 'mac-x64.dmg', icon: 'apple' },
  linux: { name: 'Linux', build: 'x64', file: 'linux-x86_64.AppImage', icon: 'linux' },
} as const
export type Platform = keyof typeof systems
export type Detection = Platform | 'mac' | 'mobile' | 'other'
export const platforms = Object.keys(systems) as Platform[]
export function isPlatform(key: string): key is Platform {
  return Object.prototype.hasOwnProperty.call(systems, key)
}
export function installer(platform: Platform) {
  const filename = 'apsis-' + VERSION.slice(1) + '-' + systems[platform].file
  return { filename, url: MIRROR + filename }
}

export interface AgentInfo {
  ua: string
  platform: string
  touch: number
  arch?: string
  renderer?: string
}
export function detectSystem({ ua, platform, touch, arch, renderer }: AgentInfo): Detection {
  const env = platform + ' ' + ua
  if (
    /iPhone|iPad|iPod|Android|Mobile|HarmonyOS|Windows Phone/i.test(env) ||
    (/Mac/i.test(platform) && touch > 1)
  )
    return 'mobile'
  if (/CrOS/i.test(env)) return 'other'
  if (/Windows|Win32|Win64/i.test(env)) return 'win'
  if (/Macintosh|macOS|MacIntel|MacPPC|MacARM/i.test(env)) {
    // A reduced Safari UA says “Intel” even on Apple Silicon. With no
    // conclusive CPU hint ask the visitor to pick between the two packages.
    if (/arm|aarch/i.test(arch ?? '') || /MacARM/i.test(platform)) return 'arm'
    if (/x86|x64|amd64/i.test(arch ?? '')) return 'intel'
    if (/Apple (?:M\d|GPU|A\d)/i.test(renderer ?? '')) return 'arm'
    if (/Intel|Radeon|NVIDIA|AMD/i.test(renderer ?? '')) return 'intel'
    return 'mac'
  }
  if (/Linux|X11/i.test(env) && !/aarch|arm/i.test(env + ' ' + (arch || ''))) return 'linux'
  return 'other'
}
