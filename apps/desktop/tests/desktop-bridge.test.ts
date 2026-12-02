import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createDesktopHotkeyManager,
  createLocalFontsPermissionHandlers,
  DEFAULT_DESKTOP_HOTKEY,
  getDesktopPrefsPath,
  normalizeAndValidateAccelerator,
  readDesktopPrefs,
  resolveInitialDesktopHotkey,
  writeDesktopPrefsAtomic,
  type GlobalShortcutRegistrarLike,
} from '../src/desktop-bridge.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'apsis-desktop-bridge-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore Windows cleanup locks
    }
  }
})

describe('apps/desktop prefs persistence, CLI flag precedence & accelerator validation', () => {
  it('persists desktop-prefs.json atomically without leftover temp files and tolerates malformed JSON', () => {
    const userDataDir = makeTempDir()
    expect(readDesktopPrefs(userDataDir)).toEqual({})

    writeDesktopPrefsAtomic(userDataDir, { globalHotkey: 'Ctrl+Shift+K' })
    expect(readDesktopPrefs(userDataDir)).toEqual({ globalHotkey: 'Ctrl+Shift+K' })
    expect(readdirSync(userDataDir)).toEqual(['desktop-prefs.json'])

    writeDesktopPrefsAtomic(userDataDir, { globalHotkey: null })
    expect(readDesktopPrefs(userDataDir)).toEqual({ globalHotkey: null })

    writeFileSync(getDesktopPrefsPath(userDataDir), '{broken-json', 'utf8')
    expect(readDesktopPrefs(userDataDir)).toEqual({})
  })

  it('enforces CLI flag precedence (--no-hotkey / --hotkey > persisted > DEFAULT_DESKTOP_HOTKEY)', () => {
    expect(
      resolveInitialDesktopHotkey({
        disableHotkey: false,
        persistedPrefs: {},
      }),
    ).toEqual({ hotkey: DEFAULT_DESKTOP_HOTKEY, overriddenByFlag: false })

    expect(
      resolveInitialDesktopHotkey({
        disableHotkey: false,
        persistedPrefs: { globalHotkey: 'Ctrl+Alt+A' },
      }),
    ).toEqual({ hotkey: 'Ctrl+Alt+A', overriddenByFlag: false })

    expect(
      resolveInitialDesktopHotkey({
        disableHotkey: false,
        persistedPrefs: { globalHotkey: null },
      }),
    ).toEqual({ hotkey: null, overriddenByFlag: false })

    expect(
      resolveInitialDesktopHotkey({
        hotkeyFlag: 'Ctrl+Shift+X',
        disableHotkey: false,
        persistedPrefs: { globalHotkey: 'Ctrl+Alt+A' },
      }),
    ).toEqual({ hotkey: 'Ctrl+Shift+X', overriddenByFlag: true })

    expect(
      resolveInitialDesktopHotkey({
        hotkeyFlag: 'Ctrl+Shift+X',
        disableHotkey: true,
        persistedPrefs: { globalHotkey: 'Ctrl+Alt+A' },
      }),
    ).toEqual({ hotkey: null, overriddenByFlag: true })
  })

  it('validates and canonicalizes Electron accelerators while rejecting empty or malformed inputs', () => {
    expect(normalizeAndValidateAccelerator('alt+shift+s')).toEqual({ ok: true, accelerator: 'Alt+Shift+S' })
    expect(normalizeAndValidateAccelerator('cmdorctrl+shift+f12')).toEqual({ ok: true, accelerator: 'CmdOrCtrl+Shift+F12' })
    expect(normalizeAndValidateAccelerator('Ctrl+Space')).toEqual({ ok: true, accelerator: 'Ctrl+Space' })

    expect(normalizeAndValidateAccelerator('').ok).toBe(false)
    expect(normalizeAndValidateAccelerator('   ').ok).toBe(false)
    expect(normalizeAndValidateAccelerator('S').ok).toBe(false)
    expect(normalizeAndValidateAccelerator('Alt+Shift').ok).toBe(false)
    expect(normalizeAndValidateAccelerator('Alt+Alt+S').ok).toBe(false)
    expect(normalizeAndValidateAccelerator('Alt+Option+S').ok).toBe(false)
    expect(normalizeAndValidateAccelerator('Alt++S').ok).toBe(false)
    expect(normalizeAndValidateAccelerator('Alt+NotAKey').ok).toBe(false)
    expect(normalizeAndValidateAccelerator('Alt+S+K').ok).toBe(false)
  })
})

describe('apps/desktop hotkey manager rollback & persistence', () => {
  it('registers, updates, disables, resets, and rolls back cleanly on OS conflict or thrown error', () => {
    const userDataDir = makeTempDir()
    const active = new Set<string>()
    const blocked = new Set<string>(['Ctrl+Shift+B'])
    const throwing = new Set<string>(['Ctrl+Shift+E'])

    const registrar: GlobalShortcutRegistrarLike = {
      register: vi.fn((accel: string) => {
        if (throwing.has(accel)) throw new Error('OS register threw')
        if (blocked.has(accel)) return false
        active.add(accel)
        return true
      }),
      unregister: vi.fn((accel: string) => {
        active.delete(accel)
      }),
    }

    const mgr = createDesktopHotkeyManager({
      userDataDir,
      hotkeyFlag: 'Alt+Shift+Q',
      disableHotkey: false,
      platform: 'win32',
      shortcutRegistrar: registrar,
      onTrigger: () => {},
    })

    expect(mgr.registerInitial()).toBe(true)
    expect(mgr.getState()).toEqual({
      hotkey: 'Alt+Shift+Q',
      registered: true,
      defaultHotkey: DEFAULT_DESKTOP_HOTKEY,
      overriddenByFlag: true,
      platform: 'win32',
    })
    expect(active.has('Alt+Shift+Q')).toBe(true)
    expect(existsSync(getDesktopPrefsPath(userDataDir))).toBe(false)

    // 1. OS conflict (`register` returns false) -> rolls back to previous shortcut and leaves prefs untouched
    const conflictRes = mgr.setHotkey('Ctrl+Shift+B')
    expect(conflictRes.ok).toBe(false)
    expect(conflictRes.error).toContain('already in use')
    expect(conflictRes.hotkey).toBe('Alt+Shift+Q')
    expect(conflictRes.registered).toBe(true)
    expect(conflictRes.overriddenByFlag).toBe(true)
    expect(active.has('Alt+Shift+Q')).toBe(true)
    expect(active.has('Ctrl+Shift+B')).toBe(false)
    expect(existsSync(getDesktopPrefsPath(userDataDir))).toBe(false)

    // 2. OS exception (`register` throws) -> rolls back cleanly to previous shortcut
    const throwRes = mgr.setHotkey('Ctrl+Shift+E')
    expect(throwRes.ok).toBe(false)
    expect(throwRes.error).toContain('OS register threw')
    expect(throwRes.hotkey).toBe('Alt+Shift+Q')
    expect(throwRes.registered).toBe(true)
    expect(active.has('Alt+Shift+Q')).toBe(true)

    // 3. Valid change succeeds, persists atomically, and clears `overriddenByFlag`
    const okRes = mgr.setHotkey('ctrl+shift+k')
    expect(okRes.ok).toBe(true)
    expect(okRes.hotkey).toBe('Ctrl+Shift+K')
    expect(okRes.registered).toBe(true)
    expect(okRes.overriddenByFlag).toBe(false)
    expect(active.has('Alt+Shift+Q')).toBe(false)
    expect(active.has('Ctrl+Shift+K')).toBe(true)
    expect(readDesktopPrefs(userDataDir)).toEqual({ globalHotkey: 'Ctrl+Shift+K' })

    // 4. Disable hotkey with `null` unregisters active shortcut and persists `null`
    const disableRes = mgr.setHotkey(null)
    expect(disableRes.ok).toBe(true)
    expect(disableRes.hotkey).toBeNull()
    expect(disableRes.registered).toBe(false)
    expect(active.size).toBe(0)
    expect(readDesktopPrefs(userDataDir)).toEqual({ globalHotkey: null })

    // 5. Reset restores DEFAULT_DESKTOP_HOTKEY and persists it
    const resetRes = mgr.resetHotkey()
    expect(resetRes.ok).toBe(true)
    expect(resetRes.hotkey).toBe(DEFAULT_DESKTOP_HOTKEY)
    expect(resetRes.registered).toBe(true)
    expect(active.has(DEFAULT_DESKTOP_HOTKEY)).toBe(true)
    expect(readDesktopPrefs(userDataDir)).toEqual({ globalHotkey: DEFAULT_DESKTOP_HOTKEY })
  })

  it('[P2-9] restores exact prior hotkey, registration, and overriddenByFlag when desktop-prefs.json write fails', () => {
    const userDataDir = makeTempDir()
    const active = new Set<string>()
    let failWrite = true

    const mgr = createDesktopHotkeyManager({
      userDataDir,
      hotkeyFlag: 'Alt+Shift+Q',
      disableHotkey: false,
      platform: 'win32',
      shortcutRegistrar: {
        register: (acc) => {
          active.add(acc)
          return true
        },
        unregister: (acc) => {
          active.delete(acc)
        },
      },
      onTrigger: () => {},
      writePrefs: () => {
        if (failWrite) throw new Error('EACCES disk read-only')
      },
    })

    expect(mgr.registerInitial()).toBe(true)
    expect(mgr.getState()).toMatchObject({
      hotkey: 'Alt+Shift+Q',
      registered: true,
      overriddenByFlag: true,
    })

    // 1. No-op same-accelerator write failure must keep overriddenByFlag=true
    const sameFail = mgr.setHotkey('Alt+Shift+Q')
    expect(sameFail.ok).toBe(false)
    expect(sameFail.hotkey).toBe('Alt+Shift+Q')
    expect(sameFail.registered).toBe(true)
    expect(sameFail.overriddenByFlag).toBe(true)
    expect(active.has('Alt+Shift+Q')).toBe(true)

    // 2. Disable (null) write failure must re-register previous hotkey AND restore overriddenByFlag=true
    const disableFail = mgr.setHotkey(null)
    expect(disableFail.ok).toBe(false)
    expect(disableFail.hotkey).toBe('Alt+Shift+Q')
    expect(disableFail.registered).toBe(true)
    expect(disableFail.overriddenByFlag).toBe(true)
    expect(active.has('Alt+Shift+Q')).toBe(true)

    // 3. New accelerator write failure must unregister new, re-register previous, and preserve overriddenByFlag=true
    const changeFail = mgr.setHotkey('Ctrl+Shift+K')
    expect(changeFail.ok).toBe(false)
    expect(changeFail.hotkey).toBe('Alt+Shift+Q')
    expect(changeFail.registered).toBe(true)
    expect(changeFail.overriddenByFlag).toBe(true)
    expect(active.has('Ctrl+Shift+K')).toBe(false)
    expect(active.has('Alt+Shift+Q')).toBe(true)

    // 4. Once disk write succeeds, state commits and overriddenByFlag clears
    failWrite = false
    const changeOk = mgr.setHotkey('Ctrl+Shift+K')
    expect(changeOk.ok).toBe(true)
    expect(changeOk.hotkey).toBe('Ctrl+Shift+K')
    expect(changeOk.registered).toBe(true)
    expect(changeOk.overriddenByFlag).toBe(false)
  })
})

describe('apps/desktop local-fonts permission origin guard', () => {
  it('grants ONLY local-fonts for exact trusted hostOrigin & main webContents and denies missing/subframe/untrusted origins [P2-8]', () => {
    let hostOrigin = 'http://127.0.0.1:3180'
    const mainWc = { getURL: () => `${hostOrigin}/chat` }
    const otherWc = { getURL: () => `${hostOrigin}/chat` }
    const evilWc = { getURL: () => 'https://evil.example/app' }

    const { permissionCheckHandler, permissionRequestHandler } = createLocalFontsPermissionHandlers({
      getHostOrigin: () => hostOrigin,
      getMainWebContents: () => mainWc,
    })

    // Trusted origin + main webContents + local-fonts -> granted
    expect(permissionCheckHandler(mainWc, 'local-fonts', 'http://127.0.0.1:3180')).toBe(true)
    // Null webContents MUST be denied (`P2-8`)
    expect(permissionCheckHandler(null, 'local-fonts', 'http://127.0.0.1:3180')).toBe(false)
    // Missing/empty requestingOrigin MUST be denied (never fall back to webContents.getURL()) (`P2-8`)
    expect(permissionCheckHandler(mainWc, 'local-fonts', '')).toBe(false)
    // Non-mainFrame iframe MUST be denied (`P2-8`)
    expect(
      permissionCheckHandler(mainWc, 'local-fonts', 'http://127.0.0.1:3180', { isMainFrame: false }),
    ).toBe(false)

    const requestResult = (
      wc: typeof mainWc,
      perm: string,
      details?: { requestingUrl?: string; securityOrigin?: string; isMainFrame?: boolean },
    ): boolean => {
      let granted = false
      permissionRequestHandler(
        wc,
        perm,
        (val) => {
          granted = val
        },
        details,
      )
      return granted
    }
    expect(requestResult(mainWc, 'local-fonts', { requestingUrl: 'http://127.0.0.1:3180/settings' })).toBe(true)
    // Missing details / missing requestingUrl MUST be denied (never fall back to webContents.getURL()) (`P2-8`)
    expect(requestResult(mainWc, 'local-fonts', undefined)).toBe(false)
    expect(requestResult(mainWc, 'local-fonts', {})).toBe(false)
    expect(
      requestResult(mainWc, 'local-fonts', {
        requestingUrl: 'http://127.0.0.1:3180/settings',
        isMainFrame: false,
      }),
    ).toBe(false)

    // Other permissions on trusted origin -> denied
    expect(permissionCheckHandler(mainWc, 'notifications', 'http://127.0.0.1:3180')).toBe(false)
    expect(permissionCheckHandler(mainWc, 'media', 'http://127.0.0.1:3180')).toBe(false)
    expect(requestResult(mainWc, 'geolocation', { requestingUrl: 'http://127.0.0.1:3180/settings' })).toBe(false)

    // Untrusted origins or mismatched port/host/webContents -> denied
    expect(permissionCheckHandler(mainWc, 'local-fonts', 'http://127.0.0.1:9999')).toBe(false)
    expect(permissionCheckHandler(mainWc, 'local-fonts', 'https://evil.example')).toBe(false)
    expect(permissionCheckHandler(otherWc, 'local-fonts', 'http://127.0.0.1:3180')).toBe(false)
    expect(permissionCheckHandler(evilWc, 'local-fonts', 'http://127.0.0.1:3180')).toBe(false)
    expect(requestResult(mainWc, 'local-fonts', { requestingUrl: 'http://localhost:3180/settings' })).toBe(false)
    expect(requestResult(otherWc, 'local-fonts', { requestingUrl: 'http://127.0.0.1:3180/settings' })).toBe(false)

    // Dynamic hostOrigin rotation after Host restart tracks new port immediately
    hostOrigin = 'http://127.0.0.1:41234'
    expect(permissionCheckHandler(mainWc, 'local-fonts', 'http://127.0.0.1:3180')).toBe(false)
    expect(permissionCheckHandler(mainWc, 'local-fonts', 'http://127.0.0.1:41234')).toBe(true)
    expect(requestResult(mainWc, 'local-fonts', { requestingUrl: 'http://127.0.0.1:41234/settings' })).toBe(true)
  })
})
