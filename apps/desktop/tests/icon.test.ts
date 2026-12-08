import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  loadDesktopIconBundle,
  resolveDesktopIconAssetPaths,
  resolveDesktopIconsDir,
  resolveDesktopIconVariant,
  resolveDesktopSystemAppearance,
  type NativeImageLike,
  type NativeImageModuleLike,
} from '../src/icon.js'

class FakeNativeImage implements NativeImageLike {
  readonly reps: Array<{ scaleFactor: number; buffer: Buffer }> = []
  readonly sourcePath: string | null
  templateImage = false

  constructor(sourcePath: string | null = null, initialBuffer?: Buffer, scaleFactor = 1) {
    this.sourcePath = sourcePath
    if (initialBuffer) {
      this.reps.push({ scaleFactor, buffer: initialBuffer })
    }
  }

  isEmpty(): boolean {
    return this.sourcePath === null && this.reps.length === 0
  }

  getSize(): { readonly width: number; readonly height: number } {
    return this.isEmpty() ? { width: 0, height: 0 } : { width: 16, height: 16 }
  }

  getScaleFactors(): number[] {
    return this.reps.map(r => r.scaleFactor)
  }

  addRepresentation(options: { readonly scaleFactor?: number; readonly buffer?: Buffer }): void {
    if (options.buffer) {
      this.reps.push({ scaleFactor: options.scaleFactor ?? 1, buffer: options.buffer })
    }
  }

  setTemplateImage(option: boolean): void {
    this.templateImage = option
  }
}

const fakeNativeImageApi: NativeImageModuleLike<FakeNativeImage> = {
  createEmpty: () => new FakeNativeImage(),
  createFromBuffer: (buffer, opts) => new FakeNativeImage(null, buffer, opts?.scaleFactor ?? 1),
  createFromPath: (assetPath) => new FakeNativeImage(assetPath),
}

describe('Apsis desktop adaptive icon loader', () => {
  it('distinguishes Windows OS taskbar theme from app themeSource override', () => {
    // App theme forced to light (`shouldUseDarkColors: false`), but Windows taskbar is dark
    expect(
      resolveDesktopSystemAppearance(
        {
          shouldUseDarkColors: false,
          shouldUseDarkColorsForSystemIntegratedUI: true,
        },
        'win32',
      ),
    ).toBe('dark')

    // App theme forced to dark, but Windows taskbar is light
    expect(
      resolveDesktopSystemAppearance(
        {
          shouldUseDarkColors: true,
          shouldUseDarkColorsForSystemIntegratedUI: false,
        },
        'win32',
      ),
    ).toBe('light')

    // Linux falls back to shouldUseDarkColors
    expect(
      resolveDesktopSystemAppearance(
        {
          shouldUseDarkColors: false,
          shouldUseDarkColorsForSystemIntegratedUI: true,
        },
        'linux',
      ),
    ).toBe('light')
  })

  it('maps platform and OS appearance to canonical icon variants', () => {
    expect(resolveDesktopIconVariant('win32', 'dark')).toBe('win-dark')
    expect(resolveDesktopIconVariant('win32', 'light')).toBe('win-light')
    expect(resolveDesktopIconVariant('darwin', 'dark')).toBe('mac-glass')
    expect(resolveDesktopIconVariant('darwin', 'light')).toBe('mac-glass')
    expect(resolveDesktopIconVariant('linux', 'dark')).toBe('win-dark')
    expect(resolveDesktopIconVariant('linux', 'light')).toBe('win-light')
  })

  it('ships valid ICO, ICNS, and multi-DPI PNG assets for Windows dark/light and macOS', () => {
    const iconsDir = resolveDesktopIconsDir()
    expect(existsSync(iconsDir)).toBe(true)

    const winDark = resolveDesktopIconAssetPaths({ platform: 'win32', appearance: 'dark', iconsDir })
    const winLight = resolveDesktopIconAssetPaths({ platform: 'win32', appearance: 'light', iconsDir })
    const mac = resolveDesktopIconAssetPaths({ platform: 'darwin', appearance: 'dark', iconsDir })

    // Verify Windows dark/light multi-frame ICO headers
    for (const icoPath of [winDark.windowIconPath, winLight.windowIconPath]) {
      expect(existsSync(icoPath)).toBe(true)
      const buf = readFileSync(icoPath)
      expect(buf.readUInt16LE(0)).toBe(0)
      expect(buf.readUInt16LE(2)).toBe(1)
      expect(buf.readUInt16LE(4)).toBeGreaterThanOrEqual(5)
    }

    // Verify macOS ICNS container exists and starts with 'icns'
    const icnsPath = `${iconsDir}/icon.icns`
    expect(existsSync(icnsPath)).toBe(true)
    expect(readFileSync(icnsPath).toString('ascii', 0, 4)).toBe('icns')

    // Load bundles with fake nativeImage and verify multi-DPI representations + macOS template flag
    const darkBundle = loadDesktopIconBundle(fakeNativeImageApi, {
      platform: 'win32',
      appearance: 'dark',
      iconsDir,
    })
    expect(darkBundle.usedFallback).toBe(false)
    expect(darkBundle.variant).toBe('win-dark')
    expect(darkBundle.trayIcon.getScaleFactors()).toEqual([1, 1.5, 2])
    expect(darkBundle.trayIcon.templateImage).toBe(false)

    const lightBundle = loadDesktopIconBundle(fakeNativeImageApi, {
      platform: 'win32',
      appearance: 'light',
      iconsDir,
    })
    expect(lightBundle.usedFallback).toBe(false)
    expect(lightBundle.variant).toBe('win-light')
    expect(lightBundle.trayIcon.getScaleFactors()).toEqual([1, 1.5, 2])
    expect(lightBundle.windowIcon.sourcePath).not.toBe(darkBundle.windowIcon.sourcePath)

    const macBundle = loadDesktopIconBundle(fakeNativeImageApi, {
      platform: 'darwin',
      appearance: 'light',
      iconsDir,
    })
    expect(macBundle.usedFallback).toBe(false)
    expect(macBundle.variant).toBe('mac-glass')
    expect(macBundle.dockIcon?.sourcePath).toBe(mac.dockIconPath)
    expect(macBundle.trayIcon.getScaleFactors()).toEqual([1, 2])
    expect(macBundle.trayIcon.templateImage).toBe(true)
  })

  it('degrades gracefully to procedural fallback when asset directory is absent', () => {
    const fallbackBundle = loadDesktopIconBundle(fakeNativeImageApi, {
      platform: 'win32',
      appearance: 'dark',
      iconsDir: '/nonexistent-apsis-icons-dir',
    })
    expect(fallbackBundle.usedFallback).toBe(true)
    expect(fallbackBundle.windowIcon.isEmpty()).toBe(false)
    expect(fallbackBundle.trayIcon.isEmpty()).toBe(false)
  })
})
