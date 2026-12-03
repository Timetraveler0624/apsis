import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createDesktopDirectoryPicker,
  createDesktopDirectoryPickerIpcHandler,
  createDesktopHotkeyManager,
  createLocalFontsPermissionHandlers,
  DEFAULT_DESKTOP_HOTKEY,
  DESKTOP_PICK_DIRECTORY_CHANNEL,
  getDesktopPrefsPath,
  isTrustedMainFrameIpcSender,
  MAX_PICK_DIRECTORY_BUTTON_LABEL_LENGTH,
  MAX_PICK_DIRECTORY_DEFAULT_PATH_LENGTH,
  MAX_PICK_DIRECTORY_TITLE_LENGTH,
  normalizeAndValidateAccelerator,
  normalizePickDirectoryOptions,
  readDesktopPrefs,
  resolveInitialDesktopHotkey,
  writeDesktopPrefsAtomic,
  type GlobalShortcutRegistrarLike,
  type OpenDirectoryDialogOptions,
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

describe('apps/desktop native folder picker IPC helpers', () => {
  it('sanitizes dialog options by stripping NUL/control characters, dropping non-strings, and bounding lengths', () => {
    expect(DESKTOP_PICK_DIRECTORY_CHANNEL).toBe('apsis:desktop:pick-directory')
    expect(normalizePickDirectoryOptions(undefined)).toEqual({})
    expect(normalizePickDirectoryOptions(null)).toEqual({})
    expect(normalizePickDirectoryOptions('not-an-object')).toEqual({})
    expect(normalizePickDirectoryOptions(['array'])).toEqual({})

    expect(
      normalizePickDirectoryOptions({
        title: '  Select\u0000 Export\nFolder\u001b\t  ',
        defaultPath: '  D:\\backups\\\u0000memory\r\n  ',
        buttonLabel: '  Choose\u0007  ',
      }),
    ).toEqual({
      title: 'Select ExportFolder',
      defaultPath: 'D:\\backups\\memory',
      buttonLabel: 'Choose',
    })

    expect(
      normalizePickDirectoryOptions({
        title: '\u0000\n\t   ',
        defaultPath: 12345,
        buttonLabel: null,
      }),
    ).toEqual({})

    const longNormalized = normalizePickDirectoryOptions({
      title: 'A'.repeat(MAX_PICK_DIRECTORY_TITLE_LENGTH + 40),
      buttonLabel: 'B'.repeat(MAX_PICK_DIRECTORY_BUTTON_LABEL_LENGTH + 20),
      defaultPath: `D:\\${'C'.repeat(MAX_PICK_DIRECTORY_DEFAULT_PATH_LENGTH + 100)}`,
    })
    expect(longNormalized.title?.length).toBe(MAX_PICK_DIRECTORY_TITLE_LENGTH)
    expect(longNormalized.buttonLabel?.length).toBe(MAX_PICK_DIRECTORY_BUTTON_LABEL_LENGTH)
    expect(longNormalized.defaultPath?.length).toBe(MAX_PICK_DIRECTORY_DEFAULT_PATH_LENGTH)
  })

  it('[P2-02] filters defaultPath to reject UNC, Windows device/NT, relative, and scheme paths while keeping local absolute paths', async () => {
    const disallowedDefaultPaths = [
      '\\\\server\\share',
      '\\\\server\\share\\backups',
      '//server/share',
      '//server/share/backups',
      '\\\\127.0.0.1\\C$\\secret',
      '/\\server\\share',
      '\\/server/share',
      '\\\\?\\C:\\backups',
      '\\\\.\\C:\\backups',
      '//?/C:/backups',
      '//./PhysicalDrive0',
      '\\??\\C:\\backups',
      '\\??\\UNC\\server\\share',
      '/??/UNC/server/share',
      '\\Device\\HarddiskVolume1\\backups',
      '\\root-relative',
      'relative/folder',
      './local-rel',
      '../parent-rel',
      'just-a-folder',
      'C:drive-relative',
      'C:',
      'file:///C:/backups',
      'file://server/share',
      'smb://fileserver/share',
      'http://127.0.0.1:8080/share',
      'https://example.com/dir',
      'shell:Desktop',
      'ms-settings:about',
      '  \u0000\\\\evil-smb\\share\r\n  ',
    ]

    for (const badPath of disallowedDefaultPaths) {
      expect(
        normalizePickDirectoryOptions({
          title: 'Choose Folder',
          defaultPath: badPath,
        }),
      ).toEqual({
        title: 'Choose Folder',
      })
    }

    // Valid local absolute paths (Windows drive + POSIX root) remain preserved
    const allowedDefaultPaths = [
      'D:\\backups\\memory',
      'C:/Users/me/Documents',
      'D:\\',
      '/home/user/backups',
      '/Users/me/Documents',
      '/',
    ]
    for (const goodPath of allowedDefaultPaths) {
      expect(normalizePickDirectoryOptions({ defaultPath: goodPath })).toEqual({
        defaultPath: goodPath,
      })
    }

    // End-to-end picker check: UNC defaultPath is stripped BEFORE reaching Electron dialog.showOpenDialog
    const received: OpenDirectoryDialogOptions[] = []
    const picker = createDesktopDirectoryPicker({
      showOpenDialog: async opts => {
        received.push(opts)
        return { canceled: true, filePaths: [] }
      },
    })
    await picker.pickDirectory({
      title: 'Import Backup',
      defaultPath: '\\\\attacker.example\\smb-probe',
    })
    expect(received).toHaveLength(1)
    expect(received[0]).toEqual({
      properties: ['openDirectory', 'createDirectory'],
      title: 'Import Backup',
    })
    expect('defaultPath' in received[0]!).toBe(false)
  })

  it('enforces single-flight lock, handles cancel vs selected path, and recovers cleanly after dialog errors', async () => {
    let releaseFirst: ((val: { canceled: boolean; filePaths: string[] }) => void) | null = null
    let callCount = 0
    const receivedOptions: OpenDirectoryDialogOptions[] = []

    const showOpenDialog = vi.fn(async (opts: OpenDirectoryDialogOptions) => {
      receivedOptions.push(opts)
      callCount += 1
      if (callCount === 1) {
        return await new Promise<{ canceled: boolean; filePaths: string[] }>(resolve => {
          releaseFirst = resolve
        })
      }
      if (callCount === 2) {
        return { canceled: true, filePaths: [] }
      }
      if (callCount === 3) {
        return { canceled: false, filePaths: [] }
      }
      if (callCount === 4) {
        throw new Error('OS dialog backend unavailable')
      }
      return { canceled: false, filePaths: ['D:\\workspace\\recovered'] }
    })

    const picker = createDesktopDirectoryPicker({ showOpenDialog })
    expect(picker.isBusy()).toBe(false)

    // 1. Rapid concurrent calls -> second call rejected immediately with busy error without stacking OS dialogs
    const firstPromise = picker.pickDirectory({
      title: 'Select Folder\u0000',
      defaultPath: 'D:\\workspace',
      buttonLabel: 'Select',
    })
    expect(picker.isBusy()).toBe(true)

    const concurrentRes = await picker.pickDirectory({ title: 'Second Click' })
    expect(concurrentRes).toEqual({
      ok: false,
      canceled: true,
      path: null,
      error: 'Directory picker is already open.',
    })
    expect(showOpenDialog).toHaveBeenCalledTimes(1)

    releaseFirst!({ canceled: false, filePaths: ['D:\\workspace\\exported-memory'] })
    const firstRes = await firstPromise
    expect(firstRes).toEqual({
      ok: true,
      canceled: false,
      path: 'D:\\workspace\\exported-memory',
    })
    expect(picker.isBusy()).toBe(false)
    expect(receivedOptions[0]).toEqual({
      properties: ['openDirectory', 'createDirectory'],
      title: 'Select Folder',
      defaultPath: 'D:\\workspace',
      buttonLabel: 'Select',
    })

    // 2. User cancels dialog
    const canceledRes = await picker.pickDirectory()
    expect(canceledRes).toEqual({
      ok: true,
      canceled: true,
      path: null,
    })

    // 3. Empty filePaths treated safely as canceled
    const emptyRes = await picker.pickDirectory()
    expect(emptyRes).toEqual({
      ok: true,
      canceled: true,
      path: null,
    })

    // 4. Dialog throws -> structured error returned AND lock released
    const errRes = await picker.pickDirectory()
    expect(errRes).toEqual({
      ok: false,
      canceled: true,
      path: null,
      error: 'OS dialog backend unavailable',
    })
    expect(picker.isBusy()).toBe(false)

    // 5. Subsequent call succeeds cleanly after error recovery
    const recoveredRes = await picker.pickDirectory()
    expect(recoveredRes).toEqual({
      ok: true,
      canceled: false,
      path: 'D:\\workspace\\recovered',
    })
  })

  it('rejects untrusted IPC senders (destroyed window, wrong webContents, subframe, foreign origin) without opening any dialog', async () => {
    const hostOrigin = 'http://127.0.0.1:3180'
    const mainFrame = { url: `${hostOrigin}/settings` }
    const subFrame = { url: `${hostOrigin}/iframe` }
    const foreignFrame = { url: 'https://evil.example/phish' }
    let destroyed = false

    const mainWebContents = {
      mainFrame,
      getURL: () => `${hostOrigin}/settings`,
    }
    const otherWebContents = {
      mainFrame,
      getURL: () => `${hostOrigin}/settings`,
    }
    const mainWindow = {
      isDestroyed: () => destroyed,
      webContents: mainWebContents,
    }

    const showOpenDialog = vi.fn(async () => ({
      canceled: false,
      filePaths: ['D:\\workspace\\picked'],
    }))

    const ipcHandler = createDesktopDirectoryPickerIpcHandler({
      isTrustedSender: (event) =>
        isTrustedMainFrameIpcSender({
          event: event as Parameters<typeof isTrustedMainFrameIpcSender>[0]['event'],
          mainWindow,
          hostOrigin,
        }),
      isWindowAvailable: () => !destroyed,
      showOpenDialog,
    })

    // Wrong webContents -> rejected
    expect(
      await ipcHandler.handle({ sender: otherWebContents, senderFrame: mainFrame }),
    ).toEqual({
      ok: false,
      canceled: true,
      path: null,
      error: 'Untrusted sender',
    })

    // Subframe -> rejected
    expect(
      await ipcHandler.handle({ sender: mainWebContents, senderFrame: subFrame }),
    ).toEqual({
      ok: false,
      canceled: true,
      path: null,
      error: 'Untrusted sender',
    })

    // Null senderFrame -> rejected
    expect(
      await ipcHandler.handle({ sender: mainWebContents, senderFrame: null }),
    ).toEqual({
      ok: false,
      canceled: true,
      path: null,
      error: 'Untrusted sender',
    })

    // Foreign origin on mainFrame -> rejected
    const foreignMainWin = {
      isDestroyed: () => false,
      webContents: { mainFrame: foreignFrame, getURL: () => foreignFrame.url },
    }
    expect(
      isTrustedMainFrameIpcSender({
        event: { sender: foreignMainWin.webContents, senderFrame: foreignFrame },
        mainWindow: foreignMainWin,
        hostOrigin,
      }),
    ).toBe(false)

    // Destroyed window -> rejected
    destroyed = true
    expect(
      await ipcHandler.handle({ sender: mainWebContents, senderFrame: mainFrame }),
    ).toEqual({
      ok: false,
      canceled: true,
      path: null,
      error: 'Untrusted sender',
    })
    expect(showOpenDialog).not.toHaveBeenCalled()

    // Restored trusted main window + mainFrame + hostOrigin -> succeeds
    destroyed = false
    expect(
      await ipcHandler.handle(
        { sender: mainWebContents, senderFrame: mainFrame },
        { title: 'Pick Backup Folder' },
      ),
    ).toEqual({
      ok: true,
      canceled: false,
      path: 'D:\\workspace\\picked',
    })
    expect(showOpenDialog).toHaveBeenCalledTimes(1)
  })
})
