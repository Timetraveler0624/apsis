import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

export type DesktopSystemAppearance = 'dark' | 'light'
export type DesktopIconVariant = 'win-dark' | 'win-light' | 'mac-glass'

export interface NativeThemeAppearanceLike {
  readonly shouldUseDarkColors: boolean
  readonly shouldUseDarkColorsForSystemIntegratedUI?: boolean
}

export interface NativeImageLike {
  isEmpty(): boolean
  getSize(scaleFactor?: number): { readonly width: number; readonly height: number }
  getScaleFactors?(): number[]
  addRepresentation(options: {
    readonly scaleFactor?: number
    readonly width?: number
    readonly height?: number
    readonly buffer?: Buffer
    readonly dataURL?: string
  }): void
  setTemplateImage?(option: boolean): void
}

export interface NativeImageModuleLike<TImage extends NativeImageLike = NativeImageLike> {
  createEmpty(): TImage
  createFromBuffer(buffer: Buffer, options?: { readonly scaleFactor?: number }): TImage
  createFromPath(path: string): TImage
}

export interface DesktopTrayRepresentationAsset {
  readonly scaleFactor: number
  readonly path: string
}

export interface DesktopIconAssetPaths {
  readonly variant: DesktopIconVariant
  readonly appearance: DesktopSystemAppearance
  readonly iconsDir: string
  readonly windowIconPath: string
  readonly notificationIconPath: string
  readonly dockIconPath: string | null
  readonly trayRepresentations: readonly DesktopTrayRepresentationAsset[]
  readonly trayIsTemplate: boolean
}

export interface DesktopIconBundle<TImage extends NativeImageLike = NativeImageLike> {
  readonly variant: DesktopIconVariant
  readonly appearance: DesktopSystemAppearance
  readonly windowIcon: TImage
  readonly notificationIcon: TImage
  readonly trayIcon: TImage
  readonly dockIcon: TImage | null
  readonly trayIsTemplate: boolean
  readonly usedFallback: boolean
}

function crc32(buf: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!
    for (let bit = 0; bit < 8; bit++) {
      const mask = -(crc & 1)
      crc = (crc >>> 1) ^ (0xedb88320 & mask)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const payload = Buffer.concat([typeBytes, Buffer.from(data)])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(payload), 0)
  return Buffer.concat([lenBuf, payload, crcBuf])
}

/**
 * Fallback procedural PNG generator kept strictly as an emergency zero-dependency safety net
 * if packaged static icon assets under `apps/desktop/assets/icons/` are missing at runtime.
 */
export function createApsisOrbitIconPng(size = 32): Buffer {
  const rawRows = Buffer.alloc(size * (1 + size * 4))
  const cx = (size - 1) / 2
  const cy = (size - 1) / 2

  for (let y = 0; y < size; y++) {
    const rowOffset = y * (1 + size * 4)
    rawRows[rowOffset] = 0
    for (let x = 0; x < size; x++) {
      const pxOffset = rowOffset + 1 + x * 4
      const dx = (x - cx) / (size * 0.42)
      const dy = (y - cy) / (size * 0.42)
      const r = Math.hypot(dx, dy)

      const angle = -0.52
      const rx = dx * Math.cos(angle) - dy * Math.sin(angle) + 0.12
      const ry = (dx * Math.sin(angle) + dy * Math.cos(angle)) * 1.45
      const orbitDist = Math.abs(Math.hypot(rx, ry) - 0.72)

      if (r <= 1.0) {
        let red = 21
        let green = 24
        let blue = 33
        const alpha = r > 0.92 ? Math.round(((1.0 - r) / 0.08) * 255) : 255

        if (orbitDist < 0.14) {
          const ringStrength = (1 - orbitDist / 0.14) * (rx < 0.1 ? 1.0 : 0.55)
          red = Math.min(255, Math.round(red + (236 - red) * ringStrength))
          green = Math.min(255, Math.round(green + (190 - green) * ringStrength))
          blue = Math.min(255, Math.round(blue + (118 - blue) * ringStrength))
        }

        rawRows[pxOffset] = red
        rawRows[pxOffset + 1] = green
        rawRows[pxOffset + 2] = blue
        rawRows[pxOffset + 3] = alpha
      }
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const idat = deflateSync(rawRows)
  const iend = Buffer.alloc(0)

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', iend),
  ])
}

/**
 * Determine whether the OS taskbar / system chrome is dark or light.
 *
 * On Windows, `shouldUseDarkColorsForSystemIntegratedUI` tracks the actual Windows
 * taskbar/tray theme (`SystemUsesLightTheme`) independently of the app's own
 * `nativeTheme.themeSource` override so taskbar/tray icons never clash with the OS chrome
 * when the user switches Apsis's in-app theme.
 */
export function resolveDesktopSystemAppearance(
  nativeThemeLike: NativeThemeAppearanceLike,
  platform: NodeJS.Platform = process.platform,
): DesktopSystemAppearance {
  if (
    (platform === 'win32' || platform === 'darwin') &&
    typeof nativeThemeLike.shouldUseDarkColorsForSystemIntegratedUI === 'boolean'
  ) {
    return nativeThemeLike.shouldUseDarkColorsForSystemIntegratedUI ? 'dark' : 'light'
  }
  return nativeThemeLike.shouldUseDarkColors ? 'dark' : 'light'
}

/**
 * Resolve the canonical platform brand icon family:
 * - macOS: Frosted Liquid Glass squircle tile (`mac-glass`)
 * - Windows / Linux dark system chrome: Transparent Deep Titanium Silver + Warm Gold (`win-dark`)
 * - Windows / Linux light system chrome: Transparent Obsidian Gunmetal + Moonlight Silver (`win-light`)
 */
export function resolveDesktopIconVariant(
  platform: NodeJS.Platform,
  appearance: DesktopSystemAppearance,
): DesktopIconVariant {
  if (platform === 'darwin') {
    return 'mac-glass'
  }
  return appearance === 'light' ? 'win-light' : 'win-dark'
}

/**
 * Locate the static desktop icons directory across dev (`src/`), compiled (`lib/`), and packaged layouts.
 */
export function resolveDesktopIconsDir(moduleDir = dirname(fileURLToPath(import.meta.url))): string {
  const appRoot = dirname(moduleDir)
  if (basename(appRoot) === 'app.asar') {
    const unpacked = join(`${appRoot}.unpacked`, 'assets', 'icons')
    return existsSync(unpacked) ? unpacked : join(dirname(appRoot), 'icons')
  }
  const candidates = [
    resolve(moduleDir, '..', 'assets', 'icons'),
    resolve(moduleDir, 'assets', 'icons'),
    resolve(process.cwd(), 'assets', 'icons'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return candidates[0]!
}

/**
 * Resolve concrete asset paths for window/taskbar, OS notification, macOS Dock, and multi-DPI Tray icons.
 */
export function resolveDesktopIconAssetPaths(options: {
  readonly platform?: NodeJS.Platform
  readonly appearance: DesktopSystemAppearance
  readonly iconsDir?: string
}): DesktopIconAssetPaths {
  const platform = options.platform ?? process.platform
  const appearance = options.appearance
  const iconsDir = options.iconsDir ?? resolveDesktopIconsDir()
  const variant = resolveDesktopIconVariant(platform, appearance)

  if (variant === 'mac-glass') {
    return {
      variant,
      appearance,
      iconsDir,
      windowIconPath: join(iconsDir, 'apsis-mac-512.png'),
      notificationIconPath: join(iconsDir, 'apsis-mac-512.png'),
      dockIconPath: join(iconsDir, 'apsis-mac-512.png'),
      trayRepresentations: [
        { scaleFactor: 1, path: join(iconsDir, 'tray-mac-Template.png') },
        { scaleFactor: 2, path: join(iconsDir, 'tray-mac-Template@2x.png') },
      ],
      trayIsTemplate: true,
    }
  }

  if (variant === 'win-light') {
    return {
      variant,
      appearance,
      iconsDir,
      windowIconPath:
        platform === 'win32'
          ? join(iconsDir, 'icon-light.ico')
          : join(iconsDir, 'apsis-win-light-512.png'),
      notificationIconPath: join(iconsDir, 'apsis-win-light-256.png'),
      dockIconPath: null,
      trayRepresentations: [
        { scaleFactor: 1, path: join(iconsDir, 'tray-win-light-16.png') },
        { scaleFactor: 1.5, path: join(iconsDir, 'tray-win-light-24.png') },
        { scaleFactor: 2, path: join(iconsDir, 'tray-win-light-32.png') },
      ],
      trayIsTemplate: false,
    }
  }

  return {
    variant,
    appearance,
    iconsDir,
    windowIconPath:
      platform === 'win32'
        ? join(iconsDir, 'icon.ico')
        : join(iconsDir, 'apsis-win-dark-512.png'),
    notificationIconPath: join(iconsDir, 'apsis-win-dark-256.png'),
    dockIconPath: null,
    trayRepresentations: [
      { scaleFactor: 1, path: join(iconsDir, 'tray-win-dark-16.png') },
      { scaleFactor: 1.5, path: join(iconsDir, 'tray-win-dark-24.png') },
      { scaleFactor: 2, path: join(iconsDir, 'tray-win-dark-32.png') },
    ],
    trayIsTemplate: false,
  }
}

function loadImageFromPathOrFallback<TImage extends NativeImageLike>(
  nativeImageApi: NativeImageModuleLike<TImage>,
  assetPath: string,
  fallbackSize: number,
): { readonly image: TImage; readonly usedFallback: boolean } {
  if (existsSync(assetPath)) {
    try {
      const img = nativeImageApi.createFromPath(assetPath)
      if (!img.isEmpty()) {
        return { image: img, usedFallback: false }
      }
    } catch {
      // Fall through to procedural fallback
    }
  }
  return {
    image: nativeImageApi.createFromBuffer(createApsisOrbitIconPng(fallbackSize)),
    usedFallback: true,
  }
}

function loadMultiDpiTrayImage<TImage extends NativeImageLike>(
  nativeImageApi: NativeImageModuleLike<TImage>,
  reps: readonly DesktopTrayRepresentationAsset[],
  isTemplate: boolean,
): { readonly image: TImage; readonly usedFallback: boolean } {
  const loadedReps: Array<{ readonly scaleFactor: number; readonly buffer: Buffer }> = []
  for (const rep of reps) {
    if (!existsSync(rep.path)) continue
    try {
      const buffer = readFileSync(rep.path)
      if (buffer.length > 0) {
        loadedReps.push({ scaleFactor: rep.scaleFactor, buffer })
      }
    } catch {
      // Skip unreadable representation
    }
  }

  if (loadedReps.length > 0) {
    try {
      const trayImg = nativeImageApi.createEmpty()
      for (const rep of loadedReps) {
        trayImg.addRepresentation({
          scaleFactor: rep.scaleFactor,
          buffer: rep.buffer,
        })
      }
      if (!trayImg.isEmpty()) {
        if (isTemplate && typeof trayImg.setTemplateImage === 'function') {
          trayImg.setTemplateImage(true)
        }
        return { image: trayImg, usedFallback: false }
      }
    } catch {
      // Fall through to procedural fallback
    }
  }

  const fallback = nativeImageApi.createFromBuffer(createApsisOrbitIconPng(16))
  if (isTemplate && typeof fallback.setTemplateImage === 'function') {
    fallback.setTemplateImage(true)
  }
  return { image: fallback, usedFallback: true }
}

/**
 * Load the complete ready-to-use `NativeImage` bundle for a given platform and system appearance.
 */
export function loadDesktopIconBundle<TImage extends NativeImageLike>(
  nativeImageApi: NativeImageModuleLike<TImage>,
  options: {
    readonly platform?: NodeJS.Platform
    readonly appearance: DesktopSystemAppearance
    readonly iconsDir?: string
  },
): DesktopIconBundle<TImage> {
  const paths = resolveDesktopIconAssetPaths(options)

  const winRes = loadImageFromPathOrFallback(nativeImageApi, paths.windowIconPath, 32)
  const notifRes = loadImageFromPathOrFallback(nativeImageApi, paths.notificationIconPath, 32)
  const trayRes = loadMultiDpiTrayImage(
    nativeImageApi,
    paths.trayRepresentations,
    paths.trayIsTemplate,
  )
  const dockRes = paths.dockIconPath
    ? loadImageFromPathOrFallback(nativeImageApi, paths.dockIconPath, 64)
    : null

  return {
    variant: paths.variant,
    appearance: paths.appearance,
    windowIcon: winRes.image,
    notificationIcon: notifRes.image,
    trayIcon: trayRes.image,
    dockIcon: dockRes ? dockRes.image : null,
    trayIsTemplate: paths.trayIsTemplate,
    usedFallback:
      winRes.usedFallback ||
      notifRes.usedFallback ||
      trayRes.usedFallback ||
      Boolean(dockRes?.usedFallback),
  }
}
