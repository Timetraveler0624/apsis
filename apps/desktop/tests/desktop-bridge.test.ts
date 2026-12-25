import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertDesktopPathNotUpstreamDshHome,
  attachDesktopWebContentsGuards,
  buildDesktopPlatformLoginUrl,
  buildDesktopWindowChromeOptions,
  computeNextZoomFactor,
  createActiveNotificationTracker,
  createBoundedDedupeSet,
  createDesktopDirectoryPicker,
  createDesktopDirectoryPickerIpcHandler,
  createDesktopFilePickerIpcHandler,
  createDesktopHotkeyManager,
  createDesktopNavigationBridge,
  createDesktopSaveTextFileIpcHandler,
  createDesktopTitleBarOverlayIpcHandler,
  createDesktopWriteClipboardIpcHandler,
  createLocalFontsPermissionHandlers,
  createTrustedOriginPermissionHandlers,
  DEFAULT_DESKTOP_DEV_HOTKEY,
  DEFAULT_DESKTOP_HOTKEY,
  DEFAULT_DESKTOP_TITLEBAR_HEIGHT,
  DEFAULT_DESKTOP_WINDOW_BG_COLOR,
  DEFAULT_DESKTOP_ZOOM_FACTOR,
  DEFAULT_MACOS_TRAFFIC_LIGHT_POSITION,
  DEFAULT_TITLEBAR_OVERLAY_COLOR,
  DEFAULT_TITLEBAR_OVERLAY_DARK_SYMBOL_COLOR,
  DESKTOP_ACCOUNT_AUTH_FOCUS_IPC_TYPE,
  DESKTOP_ACCOUNT_AUTH_OPEN_IPC_TYPE,
  DESKTOP_ACK_NAV_CHANNEL,
  DESKTOP_APP_NAME,
  DESKTOP_APP_USER_MODEL_ID,
  DESKTOP_CLEAN_APP_USER_MODEL_ID,
  DESKTOP_CONSUME_NAV_CHANNEL,
  DESKTOP_CUSTOM_APP_USER_MODEL_ID,
  DESKTOP_DEV_APP_USER_MODEL_ID,
  DESKTOP_DEV_USER_DATA_DIR_NAME,
  DESKTOP_FULLSCREEN_CHANGE_CHANNEL,
  DESKTOP_FULLSCREEN_GET_CHANNEL,
  DESKTOP_NAVIGATE_SESSION_CHANNEL,
  DESKTOP_NOTIFY_IPC_TYPE,
  DESKTOP_PEEK_NAV_CHANNEL,
  DESKTOP_PICK_DIRECTORY_CHANNEL,
  DESKTOP_PICK_FILE_CHANNEL,
  DESKTOP_PREFS_FILENAME,
  DESKTOP_SAVE_TEXT_FILE_CHANNEL,
  DESKTOP_TITLEBAR_OVERLAY_CHANNEL,
  DESKTOP_WRITE_CLIPBOARD_TEXT_CHANNEL,
  EPHEMERAL_USER_DATA_DIR_PREFIX,
  EPHEMERAL_USER_DATA_PID_MARKER,
  evaluateDesktopWillFrameNavigate,
  evaluateDesktopWillNavigate,
  evaluateDesktopWindowOpen,
  extractDesktopCliArgv,
  getDesktopPrefsPath,
  isSafeExternalBrowserUrl,
  isTrustedMainFrameIpcSender,
  MAX_CLIPBOARD_WRITE_BYTES,
  MAX_DESKTOP_NOTIFICATION_BODY_LENGTH,
  MAX_DESKTOP_NOTIFICATION_TITLE_LENGTH,
  MAX_DESKTOP_ZOOM_FACTOR,
  MAX_PICK_DIRECTORY_BUTTON_LABEL_LENGTH,
  MAX_PICK_DIRECTORY_DEFAULT_PATH_LENGTH,
  MAX_PICK_DIRECTORY_TITLE_LENGTH,
  MAX_SAVE_TEXT_FILE_BYTES,
  migrateLegacyDesktopPrefsIfNeeded,
  MIN_DESKTOP_ZOOM_FACTOR,
  normalizeAndValidateAccelerator,
  normalizeDesktopAccountAuthMessage,
  normalizeDesktopNotificationMessage,
  normalizePickDirectoryOptions,
  normalizePickFileOptions,
  normalizeSaveTextFileOptions,
  normalizeTitleBarOverlayUpdate,
  parseDesktopFlags,
  parseEphemeralUserDataOwnershipMarker,
  pruneStaleEphemeralUserDataDirs,
  readDesktopPrefs,
  resolveCanonicalDesktopPath,
  resolveDefaultDesktopHotkey,
  resolveDesktopAppUserModelId,
  resolveDesktopHostPort,
  resolveDesktopModeDisplaySuffix,
  resolveDesktopTitlebarMode,
  resolveDesktopUserDataTarget,
  resolveDesktopWindowTitle,
  resolveInitialDesktopHotkey,
  resolveManagedHostWorkerLaunch,
  resolveZoomActionFromInput,
  sanitizeSaveDefaultFileName,
  shutdownManagedHostChild,
  writeDesktopPrefsAtomic,
  writeEphemeralUserDataPidMarker,
  writeTextFileAtomic,
  type GlobalShortcutRegistrarLike,
  type GuardableWebContentsLike,
  type ManagedHostChildLike,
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

    // Trusted origin + main webContents + local-fonts or clipboard-sanitized-write -> granted
    expect(permissionCheckHandler(mainWc, 'local-fonts', 'http://127.0.0.1:3180')).toBe(true)
    expect(
      permissionCheckHandler(mainWc, 'clipboard-sanitized-write', 'http://127.0.0.1:3180'),
    ).toBe(true)
    // clipboard-read MUST remain strictly denied
    expect(permissionCheckHandler(mainWc, 'clipboard-read', 'http://127.0.0.1:3180')).toBe(false)
    // Null webContents MUST be denied (`P2-8`)
    expect(permissionCheckHandler(null, 'local-fonts', 'http://127.0.0.1:3180')).toBe(false)
    expect(permissionCheckHandler(null, 'clipboard-sanitized-write', 'http://127.0.0.1:3180')).toBe(
      false,
    )
    // Missing/empty requestingOrigin MUST be denied (never fall back to webContents.getURL()) (`P2-8`)
    expect(permissionCheckHandler(mainWc, 'local-fonts', '')).toBe(false)
    expect(permissionCheckHandler(mainWc, 'clipboard-sanitized-write', '')).toBe(false)
    // Non-mainFrame iframe MUST be denied (`P2-8`)
    expect(
      permissionCheckHandler(mainWc, 'local-fonts', 'http://127.0.0.1:3180', { isMainFrame: false }),
    ).toBe(false)
    expect(
      permissionCheckHandler(mainWc, 'clipboard-sanitized-write', 'http://127.0.0.1:3180', {
        isMainFrame: false,
      }),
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
    expect(
      requestResult(mainWc, 'clipboard-sanitized-write', {
        requestingUrl: 'http://127.0.0.1:3180/chat',
      }),
    ).toBe(true)
    expect(
      requestResult(mainWc, 'clipboard-read', {
        requestingUrl: 'http://127.0.0.1:3180/chat',
      }),
    ).toBe(false)
    expect(createTrustedOriginPermissionHandlers).toBe(createLocalFontsPermissionHandlers)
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
      errorCode: 'DIALOG_ALREADY_OPEN',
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
      errorCode: 'DIALOG_FAILED',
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
      errorCode: 'UNTRUSTED_SENDER',
    })

    // Subframe -> rejected
    expect(
      await ipcHandler.handle({ sender: mainWebContents, senderFrame: subFrame }),
    ).toEqual({
      ok: false,
      canceled: true,
      path: null,
      error: 'Untrusted sender',
      errorCode: 'UNTRUSTED_SENDER',
    })

    // Null senderFrame -> rejected
    expect(
      await ipcHandler.handle({ sender: mainWebContents, senderFrame: null }),
    ).toEqual({
      ok: false,
      canceled: true,
      path: null,
      error: 'Untrusted sender',
      errorCode: 'UNTRUSTED_SENDER',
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
      errorCode: 'UNTRUSTED_SENDER',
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

describe('W-11 & P0-3 isolated userData resolution & one-time safe legacy prefs migration', () => {
  it('resolves distinct userData dirs per mode (prod -> Apsis, dev -> Apsis-Dev, custom -> Apsis-Custom-<hash>, clean/smoke -> temp) and respects explicit overrides', () => {
    const appDataDir = makeTempDir('apsis-appdata-')
    const tempRootDir = makeTempDir('apsis-tmp-root-')
    const explicitDir = join(tempRootDir, 'explicit-profile')

    // Explicit --user-data-dir / APSIS_USER_DATA_DIR always takes precedence with no migration
    for (const mode of ['prod', 'dev', 'custom', 'clean'] as const) {
      const explicitTarget = resolveDesktopUserDataTarget({
        mode,
        smoke: mode === 'clean',
        explicitUserDataDir: explicitDir,
        appDataDir,
        tempRootDir,
      })
      expect(explicitTarget).toEqual({
        userDataDir: resolve(explicitDir),
        source: 'explicit',
        isEphemeral: false,
        shouldMigrateLegacyPrefs: false,
      })
    }

    // prod -> appData/Apsis + eligible for one-time legacy prefs migration
    const prodTarget = resolveDesktopUserDataTarget({
      mode: 'prod',
      smoke: false,
      explicitUserDataDir: '   ',
      appDataDir,
      tempRootDir,
    })
    expect(prodTarget).toEqual({
      userDataDir: resolve(appDataDir, DESKTOP_APP_NAME),
      source: 'apsis',
      isEphemeral: false,
      shouldMigrateLegacyPrefs: true,
    })

    // dev -> appData/Apsis-Dev (physically isolated from prod, no legacy Electron migration)
    const devTarget = resolveDesktopUserDataTarget({
      mode: 'dev',
      smoke: false,
      explicitUserDataDir: '   ',
      appDataDir,
      tempRootDir,
    })
    expect(devTarget).toEqual({
      userDataDir: resolve(appDataDir, DESKTOP_DEV_USER_DATA_DIR_NAME),
      source: 'apsis',
      isEphemeral: false,
      shouldMigrateLegacyPrefs: false,
    })
    expect(devTarget.userDataDir).not.toBe(prodTarget.userDataDir)

    // custom -> deterministic distinct directory per customHome, isolated from both prod and dev
    const customTargetA1 = resolveDesktopUserDataTarget({
      mode: 'custom',
      smoke: false,
      customHome: join(tempRootDir, 'home-a'),
      appDataDir,
      tempRootDir,
    })
    const customTargetA2 = resolveDesktopUserDataTarget({
      mode: 'custom',
      smoke: false,
      customHome: join(tempRootDir, 'home-a'),
      appDataDir,
      tempRootDir,
    })
    const customTargetB = resolveDesktopUserDataTarget({
      mode: 'custom',
      smoke: false,
      customHome: join(tempRootDir, 'home-b'),
      appDataDir,
      tempRootDir,
    })
    expect(customTargetA1.userDataDir).toBe(customTargetA2.userDataDir)
    expect(customTargetA1.userDataDir).not.toBe(customTargetB.userDataDir)
    expect(customTargetA1.userDataDir).not.toBe(prodTarget.userDataDir)
    expect(customTargetA1.userDataDir).not.toBe(devTarget.userDataDir)
    expect(customTargetA1.source).toBe('apsis')
    expect(customTargetA1.isEphemeral).toBe(false)
    expect(customTargetA1.shouldMigrateLegacyPrefs).toBe(false)

    // clean mode without explicit override -> isolated ephemeral temp dir, never migrates
    const cleanTarget = resolveDesktopUserDataTarget({
      mode: 'clean',
      smoke: false,
      appDataDir,
      tempRootDir,
    })
    expect(cleanTarget.source).toBe('ephemeral')
    expect(cleanTarget.isEphemeral).toBe(true)
    expect(cleanTarget.shouldMigrateLegacyPrefs).toBe(false)
    expect(existsSync(cleanTarget.userDataDir)).toBe(true)
    expect(cleanTarget.userDataDir).not.toBe(resolve(appDataDir, DESKTOP_APP_NAME))
    expect(cleanTarget.userDataDir).not.toBe(resolve(appDataDir, DESKTOP_DEV_USER_DATA_DIR_NAME))
    expect(cleanTarget.userDataDir).not.toBe(resolve(appDataDir, 'Electron'))

    // smoke flag even in prod/dev mode -> isolated ephemeral temp dir, never migrates
    const smokeTarget = resolveDesktopUserDataTarget({
      mode: 'prod',
      smoke: true,
      appDataDir,
      tempRootDir,
    })
    expect(smokeTarget.source).toBe('ephemeral')
    expect(smokeTarget.isEphemeral).toBe(true)
    expect(smokeTarget.shouldMigrateLegacyPrefs).toBe(false)
    expect(existsSync(smokeTarget.userDataDir)).toBe(true)
    expect(smokeTarget.userDataDir).not.toBe(cleanTarget.userDataDir)
  })

  it('migrates ONLY desktop-prefs.json from legacy Electron dir and never copies Chromium Preferences or zoom state', () => {
    const appDataDir = makeTempDir('apsis-migrate-appdata-')
    const legacyDir = join(appDataDir, 'Electron')
    const targetDir = join(appDataDir, DESKTOP_APP_NAME)
    mkdirSync(legacyDir, { recursive: true })

    // Populate legacy Electron dir with both desktop-prefs.json and stale Chromium Preferences
    writeFileSync(
      join(legacyDir, DESKTOP_PREFS_FILENAME),
      JSON.stringify({ globalHotkey: 'Ctrl+Alt+A', extraIgnored: true }, null, 2),
      'utf8',
    )
    writeFileSync(
      join(legacyDir, 'Preferences'),
      JSON.stringify({
        partition: { per_host_zoom_levels: { '127.0.0.1': -0.8272 } },
      }),
      'utf8',
    )
    writeFileSync(join(legacyDir, 'Local State'), '{"stale":true}', 'utf8')

    const first = migrateLegacyDesktopPrefsIfNeeded({
      appDataDir,
      targetUserDataDir: targetDir,
    })
    expect(first.migrated).toBe(true)
    expect(first.reason).toBe('migrated')
    expect(readDesktopPrefs(targetDir)).toEqual({ globalHotkey: 'Ctrl+Alt+A' })

    // ONLY desktop-prefs.json exists in the new Apsis userData directory
    expect(readdirSync(targetDir)).toEqual([DESKTOP_PREFS_FILENAME])
    expect(existsSync(join(targetDir, 'Preferences'))).toBe(false)
    expect(existsSync(join(targetDir, 'Local State'))).toBe(false)

    // Subsequent call is a clean no-op and never overwrites updated Apsis prefs
    writeDesktopPrefsAtomic(targetDir, { globalHotkey: 'Alt+Shift+Z' })
    const second = migrateLegacyDesktopPrefsIfNeeded({
      appDataDir,
      targetUserDataDir: targetDir,
    })
    expect(second.migrated).toBe(false)
    expect(second.reason).toBe('target-exists')
    expect(readDesktopPrefs(targetDir)).toEqual({ globalHotkey: 'Alt+Shift+Z' })
  })

  it('handles explicit null globalHotkey, missing legacy prefs, corrupt legacy JSON, and same-dir guards safely', () => {
    const appDataDir = makeTempDir('apsis-migrate-edge-')
    const legacyDir = join(appDataDir, 'Electron')
    const targetDir = join(appDataDir, DESKTOP_APP_NAME)
    mkdirSync(legacyDir, { recursive: true })

    // Same-dir guard (including Windows case-insensitivity)
    expect(
      migrateLegacyDesktopPrefsIfNeeded({
        appDataDir,
        targetUserDataDir: join(appDataDir, 'electron'),
        platform: 'win32',
      }),
    ).toMatchObject({ migrated: false, reason: 'same-dir' })

    // Missing legacy desktop-prefs.json (even when Preferences exists) -> no-op
    writeFileSync(join(legacyDir, 'Preferences'), '{"zoom":-0.8}', 'utf8')
    expect(
      migrateLegacyDesktopPrefsIfNeeded({ appDataDir, targetUserDataDir: targetDir }),
    ).toMatchObject({ migrated: false, reason: 'legacy-missing' })
    expect(existsSync(getDesktopPrefsPath(targetDir))).toBe(false)

    // Corrupt legacy JSON -> skipped without writing corrupt target
    writeFileSync(join(legacyDir, DESKTOP_PREFS_FILENAME), '{not-valid-json', 'utf8')
    expect(
      migrateLegacyDesktopPrefsIfNeeded({ appDataDir, targetUserDataDir: targetDir }),
    ).toMatchObject({ migrated: false, reason: 'invalid-legacy-prefs' })
    expect(existsSync(getDesktopPrefsPath(targetDir))).toBe(false)

    // Non-object JSON -> skipped
    writeFileSync(join(legacyDir, DESKTOP_PREFS_FILENAME), '["array"]', 'utf8')
    expect(
      migrateLegacyDesktopPrefsIfNeeded({ appDataDir, targetUserDataDir: targetDir }),
    ).toMatchObject({ migrated: false, reason: 'invalid-legacy-prefs' })

    // Explicitly disabled hotkey (`globalHotkey: null`) migrates faithfully
    writeFileSync(
      join(legacyDir, DESKTOP_PREFS_FILENAME),
      JSON.stringify({ globalHotkey: null }),
      'utf8',
    )
    expect(
      migrateLegacyDesktopPrefsIfNeeded({ appDataDir, targetUserDataDir: targetDir }),
    ).toMatchObject({ migrated: true, reason: 'migrated' })
    expect(readDesktopPrefs(targetDir)).toEqual({ globalHotkey: null })
  })
})

describe('W-11 desktop zoom keyboard shortcuts & step clamping', () => {
  it('computes exact 0.1 zoom steps clamped to [0.5, 2.0] and resets cleanly to 1.0', () => {
    expect(DEFAULT_DESKTOP_ZOOM_FACTOR).toBe(1.0)
    expect(MIN_DESKTOP_ZOOM_FACTOR).toBe(0.5)
    expect(MAX_DESKTOP_ZOOM_FACTOR).toBe(2.0)

    let zoom = DEFAULT_DESKTOP_ZOOM_FACTOR
    const expectedUp = [1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2.0, 2.0]
    for (const expected of expectedUp) {
      zoom = computeNextZoomFactor(zoom, 'in')
      expect(zoom).toBe(expected)
    }

    expect(computeNextZoomFactor(zoom, 'reset')).toBe(1.0)

    zoom = 1.0
    const expectedDown = [0.9, 0.8, 0.7, 0.6, 0.5, 0.5]
    for (const expected of expectedDown) {
      zoom = computeNextZoomFactor(zoom, 'out')
      expect(zoom).toBe(expected)
    }

    // Recovers cleanly from non-finite or non-positive zoom inputs
    expect(computeNextZoomFactor(Number.NaN, 'in')).toBe(1.1)
    expect(computeNextZoomFactor(0, 'out')).toBe(0.9)
    expect(computeNextZoomFactor(-1, 'reset')).toBe(1.0)
  })

  it('maps Ctrl/Cmd + = / + / numadd / - / numsub / 0 / num0 while ignoring Alt, keyUp, and Shift+0', () => {
    // Windows / Linux Ctrl shortcuts
    expect(
      resolveZoomActionFromInput({ type: 'keyDown', key: '=', code: 'Equal', control: true }, 'win32'),
    ).toBe('in')
    expect(
      resolveZoomActionFromInput(
        { type: 'keyDown', key: '+', code: 'Equal', control: true, shift: true },
        'win32',
      ),
    ).toBe('in')
    expect(
      resolveZoomActionFromInput({ type: 'keyDown', key: '+', code: 'NumpadAdd', control: true }, 'linux'),
    ).toBe('in')
    expect(
      resolveZoomActionFromInput({ type: 'keyDown', key: 'numadd', control: true }, 'win32'),
    ).toBe('in')
    // Active IME (e.g. Chinese Pinyin) may report key: 'Process' with physical code 'Equal'
    expect(
      resolveZoomActionFromInput(
        { type: 'keyDown', key: 'Process', code: 'Equal', control: true },
        'win32',
      ),
    ).toBe('in')

    expect(
      resolveZoomActionFromInput({ type: 'keyDown', key: '-', code: 'Minus', control: true }, 'win32'),
    ).toBe('out')
    expect(
      resolveZoomActionFromInput(
        { type: 'keyDown', key: '_', code: 'Minus', control: true, shift: true },
        'win32',
      ),
    ).toBe('out')
    expect(
      resolveZoomActionFromInput(
        { type: 'keyDown', key: '-', code: 'NumpadSubtract', control: true },
        'linux',
      ),
    ).toBe('out')
    expect(
      resolveZoomActionFromInput({ type: 'keyDown', key: 'numsub', control: true }, 'win32'),
    ).toBe('out')

    expect(
      resolveZoomActionFromInput({ type: 'keyDown', key: '0', code: 'Digit0', control: true }, 'win32'),
    ).toBe('reset')
    expect(
      resolveZoomActionFromInput({ type: 'keyDown', key: '0', code: 'Numpad0', control: true }, 'win32'),
    ).toBe('reset')
    expect(
      resolveZoomActionFromInput({ type: 'keyDown', key: 'num0', control: true }, 'win32'),
    ).toBe('reset')

    // macOS Cmd shortcuts
    expect(
      resolveZoomActionFromInput({ type: 'keyDown', key: '=', code: 'Equal', meta: true }, 'darwin'),
    ).toBe('in')
    expect(
      resolveZoomActionFromInput({ type: 'keyDown', key: '-', code: 'Minus', meta: true }, 'darwin'),
    ).toBe('out')
    expect(
      resolveZoomActionFromInput({ type: 'keyDown', key: '0', code: 'Digit0', meta: true }, 'darwin'),
    ).toBe('reset')
    // Wrong OS primary modifier is ignored
    expect(
      resolveZoomActionFromInput({ type: 'keyDown', key: '=', code: 'Equal', control: true }, 'darwin'),
    ).toBeNull()
    expect(
      resolveZoomActionFromInput({ type: 'keyDown', key: '=', code: 'Equal', meta: true }, 'win32'),
    ).toBeNull()

    // Alt modifier, keyUp, Shift+0, and plain keys are ignored
    expect(
      resolveZoomActionFromInput(
        { type: 'keyDown', key: '=', code: 'Equal', control: true, alt: true },
        'win32',
      ),
    ).toBeNull()
    expect(
      resolveZoomActionFromInput(
        { type: 'keyDown', key: '0', code: 'Digit0', meta: true, alt: true },
        'darwin',
      ),
    ).toBeNull()
    expect(
      resolveZoomActionFromInput({ type: 'keyUp', key: '=', code: 'Equal', control: true }, 'win32'),
    ).toBeNull()
    expect(
      resolveZoomActionFromInput(
        { type: 'keyDown', key: ')', code: 'Digit0', control: true, shift: true },
        'win32',
      ),
    ).toBeNull()
    expect(
      resolveZoomActionFromInput({ type: 'keyDown', key: '=', code: 'Equal' }, 'win32'),
    ).toBeNull()
  })
})

describe('Step 5B desktop OS notification IPC normalizer & pending navigation bridge', () => {
  it('validates, strips control chars, and bounds host desktop-notify payloads safely', () => {
    expect(DESKTOP_APP_USER_MODEL_ID).toBe('com.apsis.desktop')
    expect(DESKTOP_DEV_APP_USER_MODEL_ID).toBe('com.apsis.desktop.dev')
    expect(DESKTOP_CLEAN_APP_USER_MODEL_ID).toBe('com.apsis.desktop.clean')
    expect(DESKTOP_CUSTOM_APP_USER_MODEL_ID).toBe('com.apsis.desktop.custom')
    expect(DESKTOP_NOTIFY_IPC_TYPE).toBe('apsis:desktop:notify')
    expect(DESKTOP_NAVIGATE_SESSION_CHANNEL).toBe('apsis:desktop:navigate-session')
    expect(DESKTOP_CONSUME_NAV_CHANNEL).toBe('apsis:desktop:consume-pending-navigation')
    expect(DESKTOP_PEEK_NAV_CHANNEL).toBe('apsis:desktop:peek-pending-navigation')
    expect(DESKTOP_ACK_NAV_CHANNEL).toBe('apsis:desktop:ack-pending-navigation')

    expect(normalizeDesktopNotificationMessage(null)).toBeNull()
    expect(normalizeDesktopNotificationMessage({ type: 'other', title: 'Hi', sessionId: 's1' })).toBeNull()
    expect(
      normalizeDesktopNotificationMessage({ type: DESKTOP_NOTIFY_IPC_TYPE, title: '   ', sessionId: 's1' }),
    ).toBeNull()
    expect(
      normalizeDesktopNotificationMessage({ type: DESKTOP_NOTIFY_IPC_TYPE, title: 'Hi', sessionId: '' }),
    ).toBeNull()

    const valid = normalizeDesktopNotificationMessage({
      type: DESKTOP_NOTIFY_IPC_TYPE,
      id: 'notif-1',
      title: '  Heartbeat\u0007 Ready  ',
      body: 'Found 2 new PRs\u0000',
      sessionId: 'session-trig-1',
      agentId: 'lyra',
    })
    expect(valid).toEqual({
      id: 'notif-1',
      title: 'Heartbeat Ready',
      body: 'Found 2 new PRs',
      sessionId: 'session-trig-1',
      agentId: 'lyra',
    })

    // Truncates oversized title/body and supplies deterministic id fallback
    const oversized = normalizeDesktopNotificationMessage({
      type: DESKTOP_NOTIFY_IPC_TYPE,
      title: 'T'.repeat(MAX_DESKTOP_NOTIFICATION_TITLE_LENGTH + 20),
      body: 'B'.repeat(MAX_DESKTOP_NOTIFICATION_BODY_LENGTH + 30),
      sessionId: 'session-long',
    })
    expect(oversized?.id).toBe('notif:session-long')
    expect(oversized?.title.length).toBe(MAX_DESKTOP_NOTIFICATION_TITLE_LENGTH)
    expect(oversized?.body.length).toBe(MAX_DESKTOP_NOTIFICATION_BODY_LENGTH)
    expect(oversized?.agentId).toBeUndefined()
  })

  it('retains pending navigation across pre-mount, live clicks, reloads, and crashes until explicit ackPending(id) or consumePending()', () => {
    const delivered: Array<{ id: string; sessionId: string; agentId?: string }> = []
    let windowAvailable = true
    let throwOnSend = false
    const bridge = createDesktopNavigationBridge({
      sendToRenderer: (payload) => {
        if (throwOnSend) throw new Error('webContents destroyed mid-send')
        if (!windowAvailable) return false
        delivered.push(payload)
        return true
      },
    })

    // Click before renderer mounts -> buffered (not dropped!)
    expect(bridge.dispatch({ id: 'n1', sessionId: 's-1', agentId: 'a1' })).toBe(false)
    expect(delivered).toHaveLength(0)
    // Pure diagnostic peek does NOT clear pending and does NOT mark renderer ready
    expect(bridge.peekPending()).toEqual({ id: 'n1', sessionId: 's-1', agentId: 'a1' })
    expect(bridge.dispatch({ id: 'n1b', sessionId: 's-1b', agentId: 'a1' })).toBe(false)
    expect(delivered).toHaveLength(0)

    // Renderer mounts and calls `peekPending({ markReady: true })`: reads without clearing AND marks ready
    expect(bridge.peekPending({ markReady: true })).toEqual({ id: 'n1b', sessionId: 's-1b', agentId: 'a1' })
    // Mismatched / blank ack IDs return false and preserve pending
    expect(bridge.ackPending('wrong-id')).toBe(false)
    expect(bridge.ackPending('   ')).toBe(false)
    expect(bridge.peekPending()).toEqual({ id: 'n1b', sessionId: 's-1b', agentId: 'a1' })
    // Matching ack clears pending and returns true; second ack returns false
    expect(bridge.ackPending('n1b')).toBe(true)
    expect(bridge.peekPending()).toBeNull()
    expect(bridge.ackPending('n1b')).toBe(false)

    // Click after mount -> delivered live AND retained in pending until explicit ackPending(id)
    expect(bridge.dispatch({ id: 'n2', sessionId: 's-2' })).toBe(true)
    expect(delivered).toEqual([{ id: 'n2', sessionId: 's-2' }])
    expect(bridge.peekPending()).toEqual({ id: 'n2', sessionId: 's-2' })

    // Newer live click overwrites pending; stale ack for 'n2' MUST NOT wipe 'n3'
    expect(bridge.dispatch({ id: 'n3', sessionId: 's-3', agentId: 'a3' })).toBe(true)
    expect(bridge.ackPending('n2')).toBe(false)
    expect(bridge.peekPending()).toEqual({ id: 'n3', sessionId: 's-3', agentId: 'a3' })
    expect(bridge.ackPending('n3')).toBe(true)
    expect(bridge.peekPending()).toBeNull()

    // Window unavailable or throwing sendToRenderer still retains pending safely
    windowAvailable = false
    expect(bridge.dispatch({ id: 'n4', sessionId: 's-4' })).toBe(false)
    expect(bridge.peekPending()).toEqual({ id: 'n4', sessionId: 's-4' })
    windowAvailable = true
    throwOnSend = true
    expect(bridge.dispatch({ id: 'n5', sessionId: 's-5' })).toBe(false)
    expect(bridge.peekPending()).toEqual({ id: 'n5', sessionId: 's-5' })
    throwOnSend = false

    // Legacy consumePending() atomically pops pending and keeps renderer ready
    expect(bridge.consumePending()).toEqual({ id: 'n5', sessionId: 's-5' })
    expect(bridge.consumePending()).toBeNull()

    // Top-level navigation reload / render-process-gone resets readiness; clear() empties buffer on shutdown
    bridge.markRendererUnready()
    expect(bridge.dispatch({ id: 'n6', sessionId: 's-6' })).toBe(false)
    expect(bridge.peekPending()).toEqual({ id: 'n6', sessionId: 's-6' })
    bridge.clear()
    expect(bridge.peekPending()).toBeNull()
  })

  it('bounds active OS notifications with FIFO cap, TTL expiry, individual delete, and shutdown close', () => {
    let clock = 1_000_000
    const closed: string[] = []
    const makeNotif = (id: string, throwOnClose = false) => ({
      id,
      close() {
        if (throwOnClose) throw new Error('already closed')
        closed.push(id)
      },
    })

    const tracker = createActiveNotificationTracker<ReturnType<typeof makeNotif>>({
      maxEntries: 2,
      ttlMs: 5_000,
      now: () => clock,
    })

    const n1 = makeNotif('n1')
    const n2 = makeNotif('n2', true)
    const n3 = makeNotif('n3')
    const n4 = makeNotif('n4')

    tracker.add(n1)
    clock += 1_000
    tracker.add(n2)
    expect(tracker.size()).toBe(2)

    // FIFO eviction when maxEntries exceeded (simulating Action Center notifications that never emit 'close')
    clock += 1_000
    tracker.add(n3)
    expect(tracker.size()).toBe(2)
    expect(tracker.has(n1)).toBe(false)
    expect(tracker.has(n2)).toBe(true)
    expect(tracker.has(n3)).toBe(true)

    // Individual deletion (e.g. on 'close', 'failed', or 'click')
    expect(tracker.delete(n3)).toBe(true)
    expect(tracker.size()).toBe(1)

    // TTL pruning evicts expired entries before adding new ones
    clock += 10_000
    expect(tracker.prune()).toBe(1)
    expect(tracker.size()).toBe(0)

    // Shutdown clear(true) closes all live notifications tolerating errors
    tracker.add(n2)
    tracker.add(n4)
    tracker.clear(true)
    expect(tracker.size()).toBe(0)
    expect(closed).toEqual(['n4'])
  })
})

describe('apps/desktop native saveTextFile & writeClipboardText IPC helpers (W-18)', () => {
  it('sanitizes save filenames & options and rejects non-string or oversized content', () => {
    expect(DESKTOP_SAVE_TEXT_FILE_CHANNEL).toBe('apsis:desktop:save-text-file')
    expect(DESKTOP_WRITE_CLIPBOARD_TEXT_CHANNEL).toBe('apsis:desktop:write-clipboard-text')

    expect(sanitizeSaveDefaultFileName('..\\..\\evil/notes:2026?.md')).toBe('notes_2026_.md')
    expect(sanitizeSaveDefaultFileName('...   ')).toBe('session.md')
    expect(normalizeSaveTextFileOptions(null).ok).toBe(false)
    expect(normalizeSaveTextFileOptions({ content: 123 }).ok).toBe(false)
    expect(
      normalizeSaveTextFileOptions({ content: 'a'.repeat(MAX_SAVE_TEXT_FILE_BYTES + 1) }).ok,
    ).toBe(false)

    const valid = normalizeSaveTextFileOptions({
      title: '  Export\u0000 Markdown  ',
      defaultFileName: 'dir/sub/my:chat.md',
      content: '# Hello\n',
      filters: [
        { name: 'Markdown', extensions: ['.MD', 'markdown', '../bad'] },
        { name: 'Empty', extensions: ['!!!'] },
      ],
    })
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.options).toEqual({
        title: 'Export Markdown',
        defaultFileName: 'my_chat.md',
        content: '# Hello\n',
        filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }],
      })
    }
  })

  it('enforces trusted sender, single-flight guard, cancellation, and atomic UTF-8 write', async () => {
    const outDir = makeTempDir('apsis-desktop-save-')
    const targetPath = join(outDir, 'exported-chat.md')
    let releaseDialog!: (val: { canceled: boolean; filePath?: string }) => void

    const handler = createDesktopSaveTextFileIpcHandler({
      isTrustedSender: event => event === 'trusted',
      isWindowAvailable: () => true,
      resolveDefaultDirectory: () => outDir,
      showSaveDialog: () =>
        new Promise(resolve => {
          releaseDialog = resolve
        }),
    })

    // Untrusted sender rejected immediately
    expect(await handler.handle('evil', { content: '# nope' })).toMatchObject({
      ok: false,
      canceled: true,
      error: 'Untrusted sender',
    })

    // Single-flight: second concurrent call rejected while dialog is open
    const firstPromise = handler.handle('trusted', {
      defaultFileName: 'chat.md',
      content: '# Title\n\nBody',
    })
    expect(handler.isBusy()).toBe(true)
    expect(await handler.handle('trusted', { content: '# dup' })).toMatchObject({
      ok: false,
      canceled: true,
    })

    releaseDialog({ canceled: false, filePath: targetPath })
    const saved = await firstPromise
    expect(handler.isBusy()).toBe(false)
    expect(saved).toEqual({ ok: true, canceled: false, path: targetPath })
    expect(readFileSync(targetPath, 'utf8')).toBe('# Title\n\nBody')
    expect(readdirSync(outDir)).toEqual(['exported-chat.md'])

    // Cancellation resolves cleanly without writing
    const cancelHandler = createDesktopSaveTextFileIpcHandler({
      isTrustedSender: () => true,
      showSaveDialog: async () => ({ canceled: true }),
    })
    expect(await cancelHandler.handle('trusted', { content: '# canceled' })).toEqual({
      ok: true,
      canceled: true,
      path: null,
    })
  })

  it('validates writeClipboardText IPC sender, type, and size limit', () => {
    const writes: string[] = []
    const handle = createDesktopWriteClipboardIpcHandler({
      isTrustedSender: event => event === 'trusted',
      writeText: text => writes.push(text),
    })

    expect(handle('evil', 'hi')).toMatchObject({ ok: false })
    expect(handle('trusted', 123)).toMatchObject({ ok: false })
    expect(handle('trusted', 'x'.repeat(MAX_CLIPBOARD_WRITE_BYTES + 1))).toMatchObject({ ok: false })
    expect(handle('trusted', '# Markdown')).toEqual({ ok: true })
    expect(writes).toEqual(['# Markdown'])
  })
})

describe('W-04 frameless immersive titlebar chrome & dynamic overlay sync', () => {
  it('resolves cross-platform titlebar mode and BrowserWindow chrome options cleanly', () => {
    expect(DESKTOP_TITLEBAR_OVERLAY_CHANNEL).toBe('apsis:desktop:titlebar-overlay-set')
    expect(DESKTOP_FULLSCREEN_GET_CHANNEL).toBe('apsis:desktop:fullscreen:get')
    expect(DESKTOP_FULLSCREEN_CHANGE_CHANNEL).toBe('apsis:desktop:fullscreen:change')

    expect(resolveDesktopTitlebarMode('win32')).toEqual({
      mode: 'overlay',
      height: DEFAULT_DESKTOP_TITLEBAR_HEIGHT,
    })
    expect(resolveDesktopTitlebarMode('linux')).toEqual({
      mode: 'overlay',
      height: DEFAULT_DESKTOP_TITLEBAR_HEIGHT,
    })
    expect(resolveDesktopTitlebarMode('darwin')).toEqual({
      mode: 'inset',
      height: DEFAULT_DESKTOP_TITLEBAR_HEIGHT,
    })
    expect(resolveDesktopTitlebarMode('freebsd')).toEqual({
      mode: 'native',
      height: 0,
    })

    expect(buildDesktopWindowChromeOptions('win32')).toEqual({
      titleBarStyle: 'hidden',
      titleBarOverlay: {
        color: DEFAULT_TITLEBAR_OVERLAY_COLOR,
        symbolColor: DEFAULT_TITLEBAR_OVERLAY_DARK_SYMBOL_COLOR,
        height: DEFAULT_DESKTOP_TITLEBAR_HEIGHT,
      },
    })
    expect(buildDesktopWindowChromeOptions('linux', { symbolColor: '#ECEBE6', height: 40 })).toEqual({
      titleBarStyle: 'hidden',
      titleBarOverlay: {
        color: DEFAULT_TITLEBAR_OVERLAY_COLOR,
        symbolColor: '#ecebe6',
        height: 40,
      },
    })
    expect(buildDesktopWindowChromeOptions('darwin')).toEqual({
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: DEFAULT_MACOS_TRAFFIC_LIGHT_POSITION,
    })
    expect(buildDesktopWindowChromeOptions('freebsd')).toEqual({})
  })

  it('validates and normalizes titleBarOverlay IPC payloads while rejecting malformed values', () => {
    expect(normalizeTitleBarOverlayUpdate(null)).toBeNull()
    expect(normalizeTitleBarOverlayUpdate([])).toBeNull()
    expect(normalizeTitleBarOverlayUpdate({})).toBeNull()
    expect(
      normalizeTitleBarOverlayUpdate({
        color: 'javascript:alert(1)',
        symbolColor: 'rgb(255, 0, 0)',
        backgroundColor: '#2e344088',
        height: 12,
      }),
    ).toBeNull()
    expect(
      normalizeTitleBarOverlayUpdate({
        color: ' #00000000 ',
        symbolColor: '#D4D3CE',
        backgroundColor: '#11203A',
        height: 36,
      }),
    ).toEqual({
      color: '#00000000',
      symbolColor: '#d4d3ce',
      backgroundColor: '#11203a',
      height: 36,
    })
    // Rejects out-of-range height and alpha backgroundColor while keeping valid fields
    expect(
      normalizeTitleBarOverlayUpdate({
        symbolColor: '#1f2328',
        backgroundColor: '#fff',
        height: 999,
      }),
    ).toEqual({
      symbolColor: '#1f2328',
    })
  })

  it('enforces trusted sender, deduplicates updates, and gates setTitleBarOverlay by platform', () => {
    const overlayCalls: Array<{ color: string; symbolColor: string; height: number }> = []
    const bgCalls: string[] = []
    let winAlive = true

    const winCtrl = createDesktopTitleBarOverlayIpcHandler({
      platform: 'win32',
      isTrustedSender: event => event === 'trusted',
      isWindowAvailable: () => winAlive,
      setTitleBarOverlay: opts => overlayCalls.push(opts),
      setBackgroundColor: bg => bgCalls.push(bg),
    })

    expect(winCtrl.handle('evil', { symbolColor: '#ffffff' })).toBe(false)
    expect(overlayCalls).toHaveLength(0)

    expect(winCtrl.handle('trusted', { symbolColor: '#ecebe6', backgroundColor: '#11203a' })).toBe(true)
    expect(overlayCalls).toEqual([
      { color: DEFAULT_TITLEBAR_OVERLAY_COLOR, symbolColor: '#ecebe6', height: DEFAULT_DESKTOP_TITLEBAR_HEIGHT },
    ])
    expect(bgCalls).toEqual(['#11203a'])

    // Exact duplicate payload is ignored without touching native window APIs again
    expect(winCtrl.handle('trusted', { symbolColor: '#ecebe6', backgroundColor: '#11203a' })).toBe(false)
    expect(overlayCalls).toHaveLength(1)
    expect(bgCalls).toHaveLength(1)

    // Destroyed window blocks updates safely
    winAlive = false
    expect(winCtrl.handle('trusted', { symbolColor: '#1f2328' })).toBe(false)
    expect(winCtrl.getState()).toEqual({
      overlay: {
        color: DEFAULT_TITLEBAR_OVERLAY_COLOR,
        symbolColor: '#ecebe6',
        height: DEFAULT_DESKTOP_TITLEBAR_HEIGHT,
      },
      backgroundColor: '#11203a',
    })

    // macOS never calls setTitleBarOverlay, but still syncs window backgroundColor
    const macOverlayCalls: unknown[] = []
    const macBgCalls: string[] = []
    const macCtrl = createDesktopTitleBarOverlayIpcHandler({
      platform: 'darwin',
      isTrustedSender: () => true,
      isWindowAvailable: () => true,
      setTitleBarOverlay: opts => macOverlayCalls.push(opts),
      setBackgroundColor: bg => macBgCalls.push(bg),
    })
    expect(macCtrl.handle('trusted', { symbolColor: '#1f2328', backgroundColor: '#1a1920' })).toBe(true)
    expect(macOverlayCalls).toHaveLength(0)
    expect(macBgCalls).toEqual(['#1a1920'])
    expect(macCtrl.getState().backgroundColor).toBe('#1a1920')
    expect(DEFAULT_DESKTOP_WINDOW_BG_COLOR).toBe('#2e3440')
  })
})

describe('apps/desktop native pickFile IPC helper (M5)', () => {
  it('sanitizes file picker options, filters extensions, and enforces sender/single-flight guards', async () => {
    expect(DESKTOP_PICK_FILE_CHANNEL).toBe('apsis:desktop:pick-file')

    const clean = normalizePickFileOptions({
      title: '  Select\u0000 Markdown  ',
      defaultPath: 'D:\\docs\\persona.md',
      buttonLabel: 'Choose',
      filters: [
        { name: 'Markdown', extensions: ['.MD', 'markdown', '../evil'] },
        { name: 'Invalid', extensions: ['!!!'] },
      ],
    })
    expect(clean).toEqual({
      title: 'Select Markdown',
      defaultPath: 'D:\\docs\\persona.md',
      buttonLabel: 'Choose',
      filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }],
    })

    // UNC & scheme defaultPath must be stripped safely
    expect(normalizePickFileOptions({ defaultPath: '\\\\evil\\share\\a.md' })).toEqual({})
    expect(normalizePickFileOptions({ defaultPath: 'file:///C:/a.md' })).toEqual({})

    let resolveDialog: ((v: { canceled: boolean; filePaths: string[] }) => void) | null = null
    const seenOpts: unknown[] = []
    const handler = createDesktopFilePickerIpcHandler({
      isTrustedSender: event => event === 'trusted',
      isWindowAvailable: () => true,
      showOpenDialog: async opts => {
        seenOpts.push(opts)
        return new Promise(resolve => {
          resolveDialog = resolve
        })
      },
    })

    // Untrusted sender rejected
    const denied = await handler.handle('untrusted', {})
    expect(denied.ok).toBe(false)
    expect(denied.error).toBe('Untrusted sender')

    // Single-flight guard blocks concurrent clicks
    const firstPromise = handler.handle('trusted', {
      title: '选择人设文件',
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    })
    expect(handler.isBusy()).toBe(true)
    const secondRes = await handler.handle('trusted', {})
    expect(secondRes.ok).toBe(false)
    expect(secondRes.error).toMatch(/already open/i)

    resolveDialog!({ canceled: false, filePaths: ['D:\\docs\\SOUL.md'] })
    const firstRes = await firstPromise
    expect(firstRes).toEqual({ ok: true, canceled: false, path: 'D:\\docs\\SOUL.md' })
    expect(handler.isBusy()).toBe(false)
    expect(seenOpts).toHaveLength(1)
    expect(seenOpts[0]).toEqual({
      properties: ['openFile'],
      title: '选择人设文件',
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    })
  })
})

describe('P0-3 runtime mode detection, AUMID/hotkey/port isolation & DeepSeek account OAuth desktop helpers', () => {
  it('defaults to prod when packaged and dev when unpackaged, supports both --flag value and --flag=value, and rejects missing/invalid isolation flags', () => {
    expect(extractDesktopCliArgv(['Apsis.exe', '--mode', 'custom'], true)).toEqual(['--mode', 'custom'])
    expect(extractDesktopCliArgv(['electron', './lib/main.js', '--mode', 'prod'], false)).toEqual(['--mode', 'prod'])

    expect(parseDesktopFlags([], { isPackaged: true }).mode).toBe('prod')
    expect(parseDesktopFlags([], { isPackaged: false }).mode).toBe('dev')
    expect(parseDesktopFlags(['--mode', 'dev'], { isPackaged: true }).mode).toBe('dev')
    expect(parseDesktopFlags(['--mode', 'prod'], { isPackaged: false }).mode).toBe('prod')
    expect(parseDesktopFlags(['--mode', 'clean', '--smoke'], { isPackaged: true })).toMatchObject({
      mode: 'clean',
      smoke: true,
    })

    // `--flag=value` syntax works identically across all isolation flags (including packaged builds!)
    expect(
      parseDesktopFlags(
        [
          '--mode=clean',
          '--port=42123',
          '--user-data-dir=/tmp/apsis-eq-ud',
          '--hotkey=Ctrl+Shift+K',
          '--smoke',
        ],
        { isPackaged: true },
      ),
    ).toEqual({
      mode: 'clean',
      home: undefined,
      port: 42123,
      userDataDir: resolve('/tmp/apsis-eq-ud'),
      hotkeyFlag: 'Ctrl+Shift+K',
      disableHotkey: false,
      quitOnClose: false,
      smoke: true,
    })
    expect(
      parseDesktopFlags(['--mode=custom', '--home=/tmp/apsis-custom-home'], { isPackaged: true }),
    ).toMatchObject({
      mode: 'custom',
      home: '/tmp/apsis-custom-home',
    })
    expect(parseDesktopFlags(['--mode=dev'], { isPackaged: true }).mode).toBe('dev')

    // Missing / malformed isolation arguments MUST reject rather than silently booting `prod`
    expect(() => parseDesktopFlags(['--mode', 'invalid'])).toThrow(/Invalid --mode/i)
    expect(() => parseDesktopFlags(['--mode=invalid'], { isPackaged: true })).toThrow(/Invalid --mode/i)
    expect(() => parseDesktopFlags(['--mode='], { isPackaged: true })).toThrow(/Invalid --mode/i)
    expect(() => parseDesktopFlags(['--mode'], { isPackaged: true })).toThrow(/Invalid --mode/i)
    expect(() => parseDesktopFlags(['--mode', '--smoke'], { isPackaged: true })).toThrow(/Invalid --mode/i)
    expect(() => parseDesktopFlags(['--mode=custom'], { isPackaged: true })).toThrow(/--home must be provided/i)
    expect(() => parseDesktopFlags(['--mode', 'custom'], { isPackaged: true })).toThrow(/--home must be provided/i)
    expect(() => parseDesktopFlags(['--home'])).toThrow(/Missing value for --home/i)
    expect(() => parseDesktopFlags(['--home='])).toThrow(/Missing value for --home/i)
    expect(() => parseDesktopFlags(['--home', '--smoke'])).toThrow(/Missing value for --home/i)
    expect(() => parseDesktopFlags(['--port'])).toThrow(/Invalid --port/i)
    expect(() => parseDesktopFlags(['--port='])).toThrow(/Invalid --port/i)
    expect(() => parseDesktopFlags(['--port=3180abc'])).toThrow(/Invalid --port/i)
    expect(() => parseDesktopFlags(['--port=70000'])).toThrow(/Invalid --port/i)
    expect(() => parseDesktopFlags(['--user-data-dir'])).toThrow(/Missing value for --user-data-dir/i)
    expect(() => parseDesktopFlags(['--user-data-dir='])).toThrow(/Missing value for --user-data-dir/i)
    expect(() => parseDesktopFlags(['--hotkey'])).toThrow(/Missing value for --hotkey/i)
    expect(() => parseDesktopFlags(['--hotkey='])).toThrow(/Missing value for --hotkey/i)
    // R2-#15: validate `--hotkey` against accelerator syntax and canonicalize valid accelerators
    expect(() => parseDesktopFlags(['--hotkey=A'])).toThrow(/Invalid --hotkey/i)
    expect(() => parseDesktopFlags(['--hotkey', 'Ctrl++K'])).toThrow(/Invalid --hotkey/i)
    expect(() => parseDesktopFlags(['--hotkey=Alt+NotAKey'])).toThrow(/Invalid --hotkey/i)
    expect(parseDesktopFlags(['--hotkey=ctrl+shift+k']).hotkeyFlag).toBe('Ctrl+Shift+K')
    expect(() => parseDesktopFlags(['--smoke=true'])).toThrow(/does not accept a value/i)
  })

  it('forbids --user-data-dir / APSIS_USER_DATA_DIR targeting personal ~/.dsh or symlink/junction aliases into ~/.dsh (R2-#5)', () => {
    const appDataDir = makeTempDir('apsis-dsh-guard-appdata-')
    const fakeUserHome = makeTempDir('apsis-dsh-guard-userhome-')
    const linkSandbox = makeTempDir('apsis-dsh-guard-links-')

    const upstreamDsh = join(fakeUserHome, '.dsh')
    mkdirSync(upstreamDsh, { recursive: true })
    const dshLink = join(linkSandbox, 'dsh-userdata-alias')
    symlinkSync(upstreamDsh, dshLink, process.platform === 'win32' ? 'junction' : 'dir')

    for (const forbidden of [
      upstreamDsh,
      join(upstreamDsh, 'chromium-cache'),
      dshLink,
      join(dshLink, 'nested-new', 'user-data'),
    ]) {
      expect(() => assertDesktopPathNotUpstreamDshHome(forbidden, fakeUserHome)).toThrow(/strictly off-limits/i)
      expect(() =>
        resolveDesktopUserDataTarget({
          mode: 'prod',
          smoke: false,
          explicitUserDataDir: forbidden,
          appDataDir,
          userHomeDir: fakeUserHome,
        }),
      ).toThrow(/strictly off-limits/i)
    }

    expect(existsSync(join(upstreamDsh, 'nested-new'))).toBe(false)
  })

  it('canonicalizes physical homeDir across junctions/symlinks so identical physical targets share userData & AUMID', () => {
    const appDataDir = makeTempDir('apsis-canon-appdata-')
    const fakeUserHome = makeTempDir('apsis-canon-userhome-')
    const linkSandbox = makeTempDir('apsis-canon-links-')

    const prodHome = join(fakeUserHome, '.apsis')
    const devHome = join(fakeUserHome, '.apsis-dev')
    const customRealHome = join(fakeUserHome, 'real-custom-home')
    mkdirSync(prodHome, { recursive: true })
    mkdirSync(devHome, { recursive: true })
    mkdirSync(customRealHome, { recursive: true })

    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    const prodLink = join(linkSandbox, 'prod-alias')
    const devLink = join(linkSandbox, 'dev-alias')
    const customLink = join(linkSandbox, 'custom-alias')
    symlinkSync(prodHome, prodLink, linkType)
    symlinkSync(devHome, devLink, linkType)
    symlinkSync(customRealHome, customLink, linkType)

    // Ancestor-aware canonicalization handles non-existent child directories under a junction/symlink
    expect(resolveCanonicalDesktopPath(join(customLink, 'nested-new'))).toBe(
      join(resolveCanonicalDesktopPath(customRealHome), 'nested-new'),
    )

    // `--mode custom --home ~/.apsis` (or junction to `~/.apsis`) collapses to `prod` userData & AUMID
    const prodTarget = resolveDesktopUserDataTarget({
      mode: 'prod',
      smoke: false,
      appDataDir,
      userHomeDir: fakeUserHome,
    })
    const customPointingToProd = resolveDesktopUserDataTarget({
      mode: 'custom',
      smoke: false,
      customHome: prodHome,
      appDataDir,
      userHomeDir: fakeUserHome,
    })
    const customViaProdLink = resolveDesktopUserDataTarget({
      mode: 'custom',
      smoke: false,
      customHome: prodLink,
      appDataDir,
      userHomeDir: fakeUserHome,
    })
    expect(customPointingToProd.userDataDir).toBe(prodTarget.userDataDir)
    expect(customViaProdLink.userDataDir).toBe(prodTarget.userDataDir)
    expect(resolveDesktopAppUserModelId('custom', prodHome, process.platform, fakeUserHome)).toBe(
      DESKTOP_APP_USER_MODEL_ID,
    )
    expect(resolveDesktopAppUserModelId('custom', prodLink, process.platform, fakeUserHome)).toBe(
      DESKTOP_APP_USER_MODEL_ID,
    )

    // `--mode custom --home ~/.apsis-dev` (or junction) collapses to `dev` userData & AUMID
    const devTarget = resolveDesktopUserDataTarget({
      mode: 'dev',
      smoke: false,
      appDataDir,
      userHomeDir: fakeUserHome,
    })
    expect(
      resolveDesktopUserDataTarget({
        mode: 'custom',
        smoke: false,
        customHome: devLink,
        appDataDir,
        userHomeDir: fakeUserHome,
      }).userDataDir,
    ).toBe(devTarget.userDataDir)
    expect(resolveDesktopAppUserModelId('custom', devLink, process.platform, fakeUserHome)).toBe(
      DESKTOP_DEV_APP_USER_MODEL_ID,
    )

    // Arbitrary custom home + junction alias (including non-existent subdir) hash to identical userData & AUMID
    const customDirectTarget = resolveDesktopUserDataTarget({
      mode: 'custom',
      smoke: false,
      customHome: join(customRealHome, 'sub-profile'),
      appDataDir,
      userHomeDir: fakeUserHome,
    })
    const customLinkTarget = resolveDesktopUserDataTarget({
      mode: 'custom',
      smoke: false,
      customHome: join(customLink, 'sub-profile'),
      appDataDir,
      userHomeDir: fakeUserHome,
    })
    expect(customLinkTarget.userDataDir).toBe(customDirectTarget.userDataDir)
    expect(
      resolveDesktopAppUserModelId('custom', join(customLink, 'sub-profile'), process.platform, fakeUserHome),
    ).toBe(
      resolveDesktopAppUserModelId('custom', join(customRealHome, 'sub-profile'), process.platform, fakeUserHome),
    )
  })

  it('isolates Windows AppUserModelId, default global hotkey (clean -> null), host port, and display suffix across modes', () => {
    expect(resolveDesktopAppUserModelId('prod')).toBe('com.apsis.desktop')
    expect(resolveDesktopAppUserModelId('dev')).toBe('com.apsis.desktop.dev')
    expect(resolveDesktopAppUserModelId('clean')).toBe('com.apsis.desktop.clean')
    expect(resolveDesktopAppUserModelId('custom')).toBe('com.apsis.desktop.custom')

    const customIdA = resolveDesktopAppUserModelId('custom', '/tmp/apsis-a', 'linux')
    const customIdB = resolveDesktopAppUserModelId('custom', '/tmp/apsis-b', 'linux')
    expect(customIdA).toMatch(/^com\.apsis\.desktop\.custom\.[0-9a-f]{8}$/)
    expect(customIdA).not.toBe(customIdB)

    // Non-colliding global hotkeys: prod keeps Alt+Shift+S, dev/custom use Alt+Shift+D, clean defaults to null
    expect(resolveDefaultDesktopHotkey('prod')).toBe(DEFAULT_DESKTOP_HOTKEY)
    expect(resolveDefaultDesktopHotkey('dev')).toBe(DEFAULT_DESKTOP_DEV_HOTKEY)
    expect(resolveDefaultDesktopHotkey('clean')).toBeNull()
    expect(resolveDefaultDesktopHotkey('custom')).toBe(DEFAULT_DESKTOP_DEV_HOTKEY)
    expect(DEFAULT_DESKTOP_DEV_HOTKEY).not.toBe(DEFAULT_DESKTOP_HOTKEY)

    // Clean mode hotkey manager: unbound by default (zero OS registrations), explicit --hotkey still honored, reset returns to null
    const cleanUd = makeTempDir('apsis-clean-hotkey-')
    const registerSpy = vi.fn(() => true)
    const unregisterSpy = vi.fn()
    const cleanMgr = createDesktopHotkeyManager({
      userDataDir: cleanUd,
      disableHotkey: false,
      defaultHotkey: resolveDefaultDesktopHotkey('clean'),
      platform: 'win32',
      shortcutRegistrar: { register: registerSpy, unregister: unregisterSpy },
      onTrigger: () => {},
    })
    expect(cleanMgr.registerInitial()).toBe(false)
    expect(registerSpy).not.toHaveBeenCalled()
    expect(cleanMgr.getState()).toMatchObject({
      hotkey: null,
      defaultHotkey: null,
      registered: false,
      overriddenByFlag: false,
    })

    const cleanOverrideMgr = createDesktopHotkeyManager({
      userDataDir: cleanUd,
      hotkeyFlag: 'Ctrl+Shift+K',
      disableHotkey: false,
      defaultHotkey: resolveDefaultDesktopHotkey('clean'),
      platform: 'win32',
      shortcutRegistrar: { register: registerSpy, unregister: unregisterSpy },
      onTrigger: () => {},
    })
    expect(cleanOverrideMgr.registerInitial()).toBe(true)
    expect(registerSpy).toHaveBeenCalledWith('Ctrl+Shift+K', expect.any(Function))
    expect(cleanOverrideMgr.getState()).toMatchObject({
      hotkey: 'Ctrl+Shift+K',
      defaultHotkey: null,
      registered: true,
      overriddenByFlag: true,
    })
    const resetClean = cleanOverrideMgr.resetHotkey()
    expect(resetClean.ok).toBe(true)
    expect(resetClean.hotkey).toBeNull()
    expect(resetClean.defaultHotkey).toBeNull()
    expect(resetClean.registered).toBe(false)

    // Host port delegation
    expect(resolveDesktopHostPort({ mode: 'prod', smoke: false })).toBeUndefined()
    expect(resolveDesktopHostPort({ mode: 'dev', smoke: false })).toBeUndefined()
    expect(resolveDesktopHostPort({ mode: 'prod', smoke: true })).toBe(0)
    expect(resolveDesktopHostPort({ mode: 'dev', smoke: true })).toBe(0)
    expect(resolveDesktopHostPort({ mode: 'clean', smoke: false })).toBe(0)
    expect(resolveDesktopHostPort({ mode: 'custom', smoke: false })).toBe(0)
    expect(resolveDesktopHostPort({ mode: 'prod', explicitPort: 45123, smoke: false })).toBe(45123)

    // Display suffixes help distinguish simultaneous tray/windows
    expect(resolveDesktopModeDisplaySuffix('prod')).toBe('')
    expect(resolveDesktopModeDisplaySuffix('dev')).toBe(' (Dev)')
    expect(resolveDesktopModeDisplaySuffix('clean')).toBe(' (Clean)')
    expect(resolveDesktopModeDisplaySuffix('custom')).toBe(' (Custom)')
  })

  it('guards external browser URLs against about:blank/unsafe schemes and validates DeepSeek OAuth IPC payloads', () => {
    expect(isSafeExternalBrowserUrl('https://platform.deepseek.com/dsh/authorize?state=abc')).toBe(true)
    expect(isSafeExternalBrowserUrl('http://127.0.0.1:3180/oauth/callback')).toBe(true)
    expect(isSafeExternalBrowserUrl('about:blank')).toBe(false)
    expect(isSafeExternalBrowserUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeExternalBrowserUrl('file:///C:/Windows/System32/calc.exe')).toBe(false)
    expect(isSafeExternalBrowserUrl('')).toBe(false)

    // Valid DeepSeek OAuth open messages (production HTTPS and loopback HTTP mock)
    expect(
      normalizeDesktopAccountAuthMessage({
        type: DESKTOP_ACCOUNT_AUTH_OPEN_IPC_TYPE,
        attemptId: 'att-1',
        authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?state=s1',
      }),
    ).toEqual({
      type: DESKTOP_ACCOUNT_AUTH_OPEN_IPC_TYPE,
      attemptId: 'att-1',
      authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?state=s1',
    })
    expect(
      normalizeDesktopAccountAuthMessage({
        type: DESKTOP_ACCOUNT_AUTH_OPEN_IPC_TYPE,
        attemptId: 'att-loopback',
        authorizeUrl: 'http://127.0.0.1:43210/dsh/authorize?state=s2',
      }),
    ).toEqual({
      type: DESKTOP_ACCOUNT_AUTH_OPEN_IPC_TYPE,
      attemptId: 'att-loopback',
      authorizeUrl: 'http://127.0.0.1:43210/dsh/authorize?state=s2',
    })

    // Rejects non-authorize path, non-loopback HTTP, credentials, fragments, and invalid focus phases
    expect(
      normalizeDesktopAccountAuthMessage({
        type: DESKTOP_ACCOUNT_AUTH_OPEN_IPC_TYPE,
        attemptId: 'att-bad-path',
        authorizeUrl: 'https://platform.deepseek.com/other',
      }),
    ).toBeNull()
    expect(
      normalizeDesktopAccountAuthMessage({
        type: DESKTOP_ACCOUNT_AUTH_OPEN_IPC_TYPE,
        attemptId: 'att-bad-http',
        authorizeUrl: 'http://evil.example/dsh/authorize',
      }),
    ).toBeNull()
    expect(
      normalizeDesktopAccountAuthMessage({
        type: DESKTOP_ACCOUNT_AUTH_OPEN_IPC_TYPE,
        attemptId: 'att-bad-creds',
        authorizeUrl: 'https://user:pass@platform.deepseek.com/dsh/authorize',
      }),
    ).toBeNull()
    expect(
      normalizeDesktopAccountAuthMessage({
        type: DESKTOP_ACCOUNT_AUTH_OPEN_IPC_TYPE,
        attemptId: 'att-bad-hash',
        authorizeUrl: 'https://platform.deepseek.com/dsh/authorize#frag',
      }),
    ).toBeNull()

    expect(
      normalizeDesktopAccountAuthMessage({
        type: DESKTOP_ACCOUNT_AUTH_FOCUS_IPC_TYPE,
        attemptId: 'att-1',
        phase: 'succeeded',
      }),
    ).toEqual({
      type: DESKTOP_ACCOUNT_AUTH_FOCUS_IPC_TYPE,
      attemptId: 'att-1',
      phase: 'succeeded',
    })
    expect(
      normalizeDesktopAccountAuthMessage({
        type: DESKTOP_ACCOUNT_AUTH_FOCUS_IPC_TYPE,
        attemptId: 'att-1',
        phase: 'waiting-browser',
      }),
    ).toBeNull()

    expect(
      buildDesktopPlatformLoginUrl('https://platform.deepseek.com/dsh/authorize?state=xyz', true),
    ).toBe('https://platform.deepseek.com/dsh/authorize?state=xyz&theme=dark')
    expect(
      buildDesktopPlatformLoginUrl('https://platform.deepseek.com/dsh/authorize?state=xyz&theme=dark', false),
    ).toBe('https://platform.deepseek.com/dsh/authorize?state=xyz&theme=light')
  })
})

describe('Step B Desktop security, partition, lifecycle & i18n regressions (D1-02/D1-05/D1-07/D1-10/D1-12/D1-17/E01/E02)', () => {
  it('[D1-02] strictly denies same-origin popups and attaches WebContents navigation/frame guards idempotently', () => {
    const hostOrigin = 'http://127.0.0.1:3180'
    expect(evaluateDesktopWindowOpen(`${hostOrigin}/chat`, hostOrigin)).toEqual({ action: 'deny' })
    expect(evaluateDesktopWindowOpen('https://example.com/docs', hostOrigin)).toEqual({
      action: 'deny',
      openExternalUrl: 'https://example.com/docs',
    })
    expect(evaluateDesktopWindowOpen('about:blank', hostOrigin)).toEqual({ action: 'deny' })
    expect(evaluateDesktopWindowOpen('javascript:alert(1)', hostOrigin)).toEqual({ action: 'deny' })
    expect(evaluateDesktopWindowOpen('file:///C:/Windows/win.ini', hostOrigin)).toEqual({ action: 'deny' })
    expect(evaluateDesktopWindowOpen('not a url', hostOrigin)).toEqual({ action: 'deny' })

    expect(evaluateDesktopWillNavigate(`${hostOrigin}/settings`, hostOrigin)).toEqual({ allow: true })
    expect(evaluateDesktopWillNavigate('https://external.example/a', hostOrigin)).toEqual({
      allow: false,
      openExternalUrl: 'https://external.example/a',
    })
    expect(evaluateDesktopWillNavigate('file:///etc/passwd', hostOrigin)).toEqual({ allow: false })
    expect(evaluateDesktopWillFrameNavigate('about:srcdoc', false, hostOrigin)).toBe(true)
    expect(evaluateDesktopWillFrameNavigate('about:blank', false, hostOrigin)).toBe(true)
    expect(evaluateDesktopWillFrameNavigate(`${hostOrigin}/frame`, false, hostOrigin)).toBe(true)
    expect(evaluateDesktopWillFrameNavigate('https://evil.example/iframe', false, hostOrigin)).toBe(false)
    expect(evaluateDesktopWillFrameNavigate('https://evil.example/top', true, hostOrigin)).toBe(true)

    const openedExternal: string[] = []
    let windowOpenHandler: ((details: { readonly url: string }) => { readonly action: 'deny' }) | undefined
    const navListeners: Array<(event: { preventDefault(): void }, url: string) => void> = []
    const frameNavListeners: Array<
      (event: { preventDefault(): void; readonly isMainFrame: boolean; readonly url: string }) => void
    > = []
    const fakeWc: GuardableWebContentsLike = {
      setWindowOpenHandler(fn) {
        windowOpenHandler = fn
      },
      on(event: string, listener: (...args: never[]) => void) {
        if (event === 'will-navigate') navListeners.push(listener as never)
        if (event === 'will-frame-navigate') frameNavListeners.push(listener as never)
      },
    }

    expect(
      attachDesktopWebContentsGuards(fakeWc, {
        getHostOrigin: () => hostOrigin,
        openExternal: (url) => openedExternal.push(url),
      }),
    ).toBe(true)
    expect(
      attachDesktopWebContentsGuards(fakeWc, {
        getHostOrigin: () => hostOrigin,
        openExternal: (url) => openedExternal.push(url),
      }),
    ).toBe(false)

    expect(windowOpenHandler?.({ url: `${hostOrigin}/popup` })).toEqual({ action: 'deny' })
    expect(windowOpenHandler?.({ url: 'https://docs.example/page' })).toEqual({ action: 'deny' })
    expect(openedExternal).toEqual(['https://docs.example/page'])

    let prevented = false
    navListeners[0]!({ preventDefault: () => { prevented = true } }, 'https://other.example/')
    expect(prevented).toBe(true)
    expect(openedExternal).toEqual(['https://docs.example/page', 'https://other.example/'])

    let framePrevented = false
    frameNavListeners[0]!({
      preventDefault: () => { framePrevented = true },
      isMainFrame: false,
      url: 'https://evil.example/frame',
    })
    expect(framePrevented).toBe(true)
  })

  it('[E01] partitions userData per canonical --home even in prod and dev modes to prevent cross-directory draft bleed', () => {
    const appDataDir = makeTempDir('apsis-e01-appdata-')
    const fakeUserHome = makeTempDir('apsis-e01-userhome-')
    const linkSandbox = makeTempDir('apsis-e01-links-')

    const prodDefaultHome = join(fakeUserHome, '.apsis')
    const devDefaultHome = join(fakeUserHome, '.apsis-dev')
    const customHomeA = join(fakeUserHome, 'workspace-home-a')
    const customHomeB = join(fakeUserHome, 'workspace-home-b')
    mkdirSync(prodDefaultHome, { recursive: true })
    mkdirSync(devDefaultHome, { recursive: true })
    mkdirSync(customHomeA, { recursive: true })
    mkdirSync(customHomeB, { recursive: true })

    const aliasA = join(linkSandbox, 'alias-home-a')
    symlinkSync(customHomeA, aliasA, process.platform === 'win32' ? 'junction' : 'dir')

    const defaultProd = resolveDesktopUserDataTarget({
      mode: 'prod',
      smoke: false,
      appDataDir,
      userHomeDir: fakeUserHome,
    })
    const defaultDev = resolveDesktopUserDataTarget({
      mode: 'dev',
      smoke: false,
      appDataDir,
      userHomeDir: fakeUserHome,
    })

    const devHomeA = resolveDesktopUserDataTarget({
      mode: 'dev',
      smoke: false,
      customHome: customHomeA,
      appDataDir,
      userHomeDir: fakeUserHome,
    })
    const devHomeB = resolveDesktopUserDataTarget({
      mode: 'dev',
      smoke: false,
      customHome: customHomeB,
      appDataDir,
      userHomeDir: fakeUserHome,
    })
    const prodHomeA = resolveDesktopUserDataTarget({
      mode: 'prod',
      smoke: false,
      customHome: customHomeA,
      appDataDir,
      userHomeDir: fakeUserHome,
    })
    const devAliasA = resolveDesktopUserDataTarget({
      mode: 'dev',
      smoke: false,
      customHome: aliasA,
      appDataDir,
      userHomeDir: fakeUserHome,
    })

    expect(devHomeA.userDataDir).not.toBe(defaultDev.userDataDir)
    expect(devHomeA.userDataDir).not.toBe(defaultProd.userDataDir)
    expect(devHomeA.userDataDir).not.toBe(devHomeB.userDataDir)
    expect(prodHomeA.userDataDir).toBe(devHomeA.userDataDir)
    expect(devAliasA.userDataDir).toBe(devHomeA.userDataDir)
    expect(prodHomeA.shouldMigrateLegacyPrefs).toBe(false)

    const explicitDefaultProd = resolveDesktopUserDataTarget({
      mode: 'prod',
      smoke: false,
      customHome: prodDefaultHome,
      appDataDir,
      userHomeDir: fakeUserHome,
    })
    expect(explicitDefaultProd.userDataDir).toBe(defaultProd.userDataDir)
    expect(explicitDefaultProd.shouldMigrateLegacyPrefs).toBe(true)

    const forbiddenDsh = join(fakeUserHome, '.dsh')
    for (const mode of ['prod', 'dev', 'custom'] as const) {
      expect(() =>
        resolveDesktopUserDataTarget({
          mode,
          smoke: false,
          customHome: forbiddenDsh,
          appDataDir,
          userHomeDir: fakeUserHome,
        }),
      ).toThrow(/strictly off-limits/i)
    }
  })

  it('[E02] enforces global accelerator validation on cold-start read and legacy migration while preserving null disable', () => {
    const appDataDir = makeTempDir('apsis-e02-appdata-')
    const legacyDir = join(appDataDir, 'Electron')
    const targetDir = join(appDataDir, DESKTOP_APP_NAME)
    mkdirSync(legacyDir, { recursive: true })

    writeFileSync(join(legacyDir, DESKTOP_PREFS_FILENAME), JSON.stringify({ globalHotkey: 'Z' }), 'utf8')
    expect(
      migrateLegacyDesktopPrefsIfNeeded({ appDataDir, targetUserDataDir: targetDir }),
    ).toMatchObject({ migrated: false, reason: 'invalid-legacy-prefs' })
    expect(existsSync(getDesktopPrefsPath(targetDir))).toBe(false)

    writeFileSync(
      join(legacyDir, DESKTOP_PREFS_FILENAME),
      JSON.stringify({ globalHotkey: 'ctrl+shift+m' }),
      'utf8',
    )
    expect(
      migrateLegacyDesktopPrefsIfNeeded({ appDataDir, targetUserDataDir: targetDir }),
    ).toMatchObject({ migrated: true, reason: 'migrated' })
    expect(readDesktopPrefs(targetDir)).toEqual({ globalHotkey: 'Ctrl+Shift+M' })

    const coldDir = makeTempDir('apsis-e02-cold-')
    writeFileSync(getDesktopPrefsPath(coldDir), JSON.stringify({ globalHotkey: 'Z' }), 'utf8')
    const warnings: string[] = []
    const registeredKeys: string[] = []
    const mgr = createDesktopHotkeyManager({
      userDataDir: coldDir,
      disableHotkey: false,
      defaultHotkey: DEFAULT_DESKTOP_HOTKEY,
      shortcutRegistrar: {
        register: (acc) => {
          registeredKeys.push(acc)
          return true
        },
        unregister: () => {},
      },
      onTrigger: () => {},
      warn: (msg) => warnings.push(msg),
    })

    expect(mgr.registerInitial()).toBe(true)
    expect(registeredKeys).toEqual([DEFAULT_DESKTOP_HOTKEY])
    expect(warnings.some((w) => w.includes('invalid persisted globalHotkey'))).toBe(true)

    const disabledDir = makeTempDir('apsis-e02-null-')
    writeFileSync(getDesktopPrefsPath(disabledDir), JSON.stringify({ globalHotkey: null }), 'utf8')
    const nullWarnings: string[] = []
    const nullRegs: string[] = []
    const disabledMgr = createDesktopHotkeyManager({
      userDataDir: disabledDir,
      disableHotkey: false,
      defaultHotkey: DEFAULT_DESKTOP_HOTKEY,
      shortcutRegistrar: {
        register: (acc) => {
          nullRegs.push(acc)
          return true
        },
        unregister: () => {},
      },
      onTrigger: () => {},
      warn: (msg) => nullWarnings.push(msg),
    })
    expect(disabledMgr.registerInitial()).toBe(false)
    expect(nullRegs).toEqual([])
    expect(nullWarnings).toEqual([])
    expect(disabledMgr.getState().hotkey).toBeNull()
  })

  it('[D1-05] shutdownManagedHostChild handles signalCode exit, IPC send error fallback to SIGTERM, and SIGKILL timeout', async () => {
    const killedCalls: Array<NodeJS.Signals | number | undefined> = []
    const alreadySignaledChild: ManagedHostChildLike = {
      exitCode: null,
      signalCode: 'SIGKILL',
      connected: false,
      send: () => true,
      kill: (sig) => {
        killedCalls.push(sig)
        return true
      },
      once: () => alreadySignaledChild,
    }
    await shutdownManagedHostChild(alreadySignaledChild, { timeoutMs: 200 })
    expect(killedCalls).toEqual([])

    const ee = new EventEmitter()
    const signals2: Array<NodeJS.Signals | number | undefined> = []
    const throwingSendChild: ManagedHostChildLike = {
      exitCode: null,
      signalCode: null,
      connected: true,
      send: () => {
        throw new Error('ERR_IPC_CHANNEL_CLOSED')
      },
      kill: (sig) => {
        signals2.push(sig)
        queueMicrotask(() => ee.emit('exit', null, 'SIGTERM'))
        return true
      },
      once: (ev, fn) => ee.once(ev, fn),
      off: (ev, fn) => ee.off(ev, fn),
    }
    await shutdownManagedHostChild(throwingSendChild, { timeoutMs: 500 })
    expect(signals2).toEqual(['SIGTERM'])

    const ee3 = new EventEmitter()
    const signals3: Array<NodeJS.Signals | number | undefined> = []
    const hungChild: ManagedHostChildLike = {
      exitCode: null,
      signalCode: null,
      connected: true,
      send: (_msg, cb) => {
        cb?.(null)
        return true
      },
      kill: (sig) => {
        signals3.push(sig)
        if (sig === 'SIGKILL') {
          queueMicrotask(() => ee3.emit('exit', null, 'SIGKILL'))
        }
        return true
      },
      once: (ev, fn) => ee3.once(ev, fn),
      off: (ev, fn) => ee3.off(ev, fn),
    }
    await shutdownManagedHostChild(hungChild, { timeoutMs: 30, postSigkillGraceMs: 50 })
    expect(signals3).toEqual(['SIGKILL'])
  })

  it('[D1-05] pruneStaleEphemeralUserDataDirs deletes only dead-PID verified Apsis dirs and NEVER blind-deletes unmarked or foreign dirs by age', () => {
    const tempRoot = makeTempDir('apsis-d105-prune-')
    const deadDir = join(tempRoot, `${EPHEMERAL_USER_DATA_DIR_PREFIX}dead`)
    const liveDir = join(tempRoot, `${EPHEMERAL_USER_DATA_DIR_PREFIX}live`)
    const currentDir = join(tempRoot, `${EPHEMERAL_USER_DATA_DIR_PREFIX}current`)
    const oldUnmarkedDir = join(tempRoot, `${EPHEMERAL_USER_DATA_DIR_PREFIX}unmarked-ancient`)
    const freshUnmarkedDir = join(tempRoot, `${EPHEMERAL_USER_DATA_DIR_PREFIX}unmarked-fresh`)
    const plainNumberMarkerDir = join(tempRoot, `${EPHEMERAL_USER_DATA_DIR_PREFIX}plain-number`)
    const foreignMarkerDir = join(tempRoot, `${EPHEMERAL_USER_DATA_DIR_PREFIX}foreign-app`)
    const unrelatedDir = join(tempRoot, 'other-unrelated-dir')

    for (const d of [
      deadDir,
      liveDir,
      currentDir,
      oldUnmarkedDir,
      freshUnmarkedDir,
      plainNumberMarkerDir,
      foreignMarkerDir,
      unrelatedDir,
    ]) {
      mkdirSync(d, { recursive: true })
    }
    writeEphemeralUserDataPidMarker(deadDir, 99991)
    writeEphemeralUserDataPidMarker(liveDir, 88881)
    writeEphemeralUserDataPidMarker(currentDir, 99992)

    // Verify marker parser accepts authentic markers and rejects malformed/foreign payloads
    expect(
      parseEphemeralUserDataOwnershipMarker(
        readFileSync(join(deadDir, EPHEMERAL_USER_DATA_PID_MARKER), 'utf8'),
      ),
    ).toMatchObject({ app: 'apsis-desktop', kind: 'ephemeral-clean-userdata', version: 1, pid: 99991 })
    expect(parseEphemeralUserDataOwnershipMarker('99991\n')).toBeNull()
    expect(parseEphemeralUserDataOwnershipMarker('{"app":"other","pid":99991}')).toBeNull()

    // Non-verifiable markers MUST NOT authorize recursive deletion
    writeFileSync(join(plainNumberMarkerDir, EPHEMERAL_USER_DATA_PID_MARKER), '99993\n', 'utf8')
    writeFileSync(
      join(foreignMarkerDir, EPHEMERAL_USER_DATA_PID_MARKER),
      JSON.stringify({ app: 'other-app', kind: 'ephemeral-clean-userdata', version: 1, pid: 99994 }),
      'utf8',
    )

    // Even a 24-hour-old unmarked directory matching the prefix MUST be preserved
    const ancientTime = new Date(Date.now() - 24 * 3600_000)
    utimesSync(oldUnmarkedDir, ancientTime, ancientTime)

    const removed = pruneStaleEphemeralUserDataDirs({
      tempRootDir: tempRoot,
      excludeDir: currentDir,
      isPidAlive: (pid) => pid === 88881,
    })

    expect(removed).toBe(1)
    expect(existsSync(deadDir)).toBe(false)
    expect(existsSync(oldUnmarkedDir)).toBe(true)
    expect(existsSync(freshUnmarkedDir)).toBe(true)
    expect(existsSync(plainNumberMarkerDir)).toBe(true)
    expect(existsSync(foreignMarkerDir)).toBe(true)
    expect(existsSync(liveDir)).toBe(true)
    expect(existsSync(currentDir)).toBe(true)
    expect(existsSync(unrelatedDir)).toBe(true)
  })

  it('[D1-10/D1-12/D1-07/D1-17] retries atomic writes on Windows EBUSY/EPERM, switches window title by locale, emits structured errorCode, resolves compiled host worker, and bounds dedupe sets', () => {
    const outDir = makeTempDir('apsis-d110-retry-')
    let prefRenameAttempts = 0
    writeDesktopPrefsAtomic(
      outDir,
      { globalHotkey: 'Alt+Shift+S' },
      {
        forceRetryOnLock: true,
        backoffScheduleMs: [1, 1, 1],
        renameImpl: (src, dest) => {
          prefRenameAttempts += 1
          if (prefRenameAttempts <= 2) {
            throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
          }
          writeFileSync(dest, readFileSync(src, 'utf8'), 'utf8')
          rmSync(src, { force: true })
        },
      },
    )
    expect(prefRenameAttempts).toBe(3)
    expect(readDesktopPrefs(outDir)).toEqual({ globalHotkey: 'Alt+Shift+S' })
    expect(readdirSync(outDir)).toEqual([DESKTOP_PREFS_FILENAME])

    let textRenameAttempts = 0
    const exportPath = join(outDir, 'export.md')
    writeTextFileAtomic(exportPath, '# Hello', {
      forceRetryOnLock: true,
      backoffScheduleMs: [1, 1],
      renameImpl: (src, dest) => {
        textRenameAttempts += 1
        if (textRenameAttempts === 1) {
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
        }
        writeFileSync(dest, readFileSync(src, 'utf8'), 'utf8')
        rmSync(src, { force: true })
      },
    })
    expect(textRenameAttempts).toBe(2)
    expect(readFileSync(exportPath, 'utf8')).toBe('# Hello')

    expect(resolveDesktopWindowTitle('zh-CN', 'prod')).toBe('Apsis · 星回')
    expect(resolveDesktopWindowTitle('zh-TW', 'dev')).toBe('Apsis · 星回 (Dev)')
    expect(resolveDesktopWindowTitle('en-US', 'prod')).toBe('Apsis')
    expect(resolveDesktopWindowTitle('en-GB', 'clean')).toBe('Apsis (Clean)')

    const hotkeyMgr = createDesktopHotkeyManager({
      userDataDir: outDir,
      disableHotkey: false,
      shortcutRegistrar: { register: () => false, unregister: () => {} },
      onTrigger: () => {},
    })
    const conflict = hotkeyMgr.setHotkey('Ctrl+Shift+Y')
    expect(conflict.ok).toBe(false)
    expect(conflict.errorCode).toBe('HOTKEY_CONFLICT')
    const invalid = hotkeyMgr.setHotkey('Z')
    expect(invalid.ok).toBe(false)
    expect(invalid.errorCode).toBe('HOTKEY_INVALID')

    const compiledPlan = resolveManagedHostWorkerLaunch({
      resolveModule: (id) => {
        if (id === '@apsis-ai/host/ipc-worker') return '/app/host/lib/ipc-worker.js'
        throw new Error(`Unexpected resolve ${id}`)
      },
      exists: (p) => p === '/app/host/lib/ipc-worker.js',
    })
    expect(compiledPlan).toEqual({
      workerScriptPath: '/app/host/lib/ipc-worker.js',
      execArgs: ['/app/host/lib/ipc-worker.js'],
      usesTsx: false,
    })

    const fallbackPlan = resolveManagedHostWorkerLaunch({
      resolveModule: (id) => {
        if (id === '@apsis-ai/host/ipc-worker') return '/app/host/lib/ipc-worker.js'
        if (id === '@apsis-ai/host/package.json') return '/app/host/package.json'
        if (id === 'tsx') return '/app/node_modules/tsx/dist/loader.mjs'
        throw new Error(`Unexpected resolve ${id}`)
      },
      exists: (p) => p.endsWith('src\\ipc-worker.ts') || p.endsWith('src/ipc-worker.ts'),
    })
    expect(fallbackPlan.usesTsx).toBe(true)
    expect(fallbackPlan.execArgs[0]).toBe('--import')
    expect(fallbackPlan.workerScriptPath).toMatch(/ipc-worker\.ts$/)

    const dedupe = createBoundedDedupeSet<string>(2)
    dedupe.add('a')
    dedupe.add('b')
    dedupe.add('c')
    expect(dedupe.size()).toBe(2)
    expect(dedupe.has('a')).toBe(false)
    expect(dedupe.has('b')).toBe(true)
    expect(dedupe.has('c')).toBe(true)
  })
})
