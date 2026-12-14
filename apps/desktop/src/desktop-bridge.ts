import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const DESKTOP_APP_NAME = 'Apsis'
export const DESKTOP_APP_USER_MODEL_ID = 'ai.apsis.desktop'
export const LEGACY_ELECTRON_DIR_NAME = 'Electron'

export const DEFAULT_DESKTOP_HOTKEY = 'Alt+Shift+S'
export const DESKTOP_PREFS_FILENAME = 'desktop-prefs.json'

export const DEFAULT_DESKTOP_ZOOM_FACTOR = 1.0
export const MIN_DESKTOP_ZOOM_FACTOR = 0.5
export const MAX_DESKTOP_ZOOM_FACTOR = 2.0
export const DESKTOP_ZOOM_STEP = 0.1

export const DEFAULT_DESKTOP_TITLEBAR_HEIGHT = 36
export const MIN_DESKTOP_TITLEBAR_HEIGHT = 24
export const MAX_DESKTOP_TITLEBAR_HEIGHT = 64
export const DEFAULT_TITLEBAR_OVERLAY_COLOR = '#00000000'
export const DEFAULT_TITLEBAR_OVERLAY_DARK_SYMBOL_COLOR = '#d4d3ce'
export const DEFAULT_TITLEBAR_OVERLAY_LIGHT_SYMBOL_COLOR = '#1f2328'
export const DEFAULT_DESKTOP_WINDOW_BG_COLOR = '#2e3440'
export const DEFAULT_MACOS_TRAFFIC_LIGHT_POSITION = Object.freeze({ x: 14, y: 12 })

export const DESKTOP_TITLEBAR_OVERLAY_CHANNEL = 'apsis:desktop:titlebar-overlay-set'
export const DESKTOP_FULLSCREEN_GET_CHANNEL = 'apsis:desktop:fullscreen:get'
export const DESKTOP_FULLSCREEN_CHANGE_CHANNEL = 'apsis:desktop:fullscreen:change'

export const DESKTOP_HOTKEY_GET_CHANNEL = 'apsis:desktop:hotkey:get'
export const DESKTOP_HOTKEY_SET_CHANNEL = 'apsis:desktop:hotkey:set'
export const DESKTOP_HOTKEY_RESET_CHANNEL = 'apsis:desktop:hotkey:reset'
export const DESKTOP_PICK_DIRECTORY_CHANNEL = 'apsis:desktop:pick-directory'
export const DESKTOP_PICK_FILE_CHANNEL = 'apsis:desktop:pick-file'
export const DESKTOP_SAVE_TEXT_FILE_CHANNEL = 'apsis:desktop:save-text-file'
export const DESKTOP_WRITE_CLIPBOARD_TEXT_CHANNEL = 'apsis:desktop:write-clipboard-text'
export const DESKTOP_NOTIFY_IPC_TYPE = 'apsis:desktop:notify'
export const DESKTOP_NAVIGATE_SESSION_CHANNEL = 'apsis:desktop:navigate-session'
export const DESKTOP_CONSUME_NAV_CHANNEL = 'apsis:desktop:consume-pending-navigation'
export const DESKTOP_PEEK_NAV_CHANNEL = 'apsis:desktop:peek-pending-navigation'
export const DESKTOP_ACK_NAV_CHANNEL = 'apsis:desktop:ack-pending-navigation'

export const DEFAULT_MAX_ACTIVE_NOTIFICATIONS = 32
export const DEFAULT_ACTIVE_NOTIFICATION_TTL_MS = 15 * 60_000

export const MAX_DESKTOP_NOTIFICATION_TITLE_LENGTH = 160
export const MAX_DESKTOP_NOTIFICATION_BODY_LENGTH = 400
export const MAX_DESKTOP_NOTIFICATION_ID_LENGTH = 128
export const MAX_DESKTOP_SESSION_ID_LENGTH = 160
export const MAX_DESKTOP_AGENT_ID_LENGTH = 80

export const MAX_PICK_DIRECTORY_TITLE_LENGTH = 120
export const MAX_PICK_DIRECTORY_BUTTON_LABEL_LENGTH = 48
export const MAX_PICK_DIRECTORY_DEFAULT_PATH_LENGTH = 1024

export const MAX_SAVE_TEXT_FILE_BYTES = 20 * 1024 * 1024
export const MAX_SAVE_TEXT_FILENAME_LENGTH = 180
export const MAX_CLIPBOARD_WRITE_BYTES = 10 * 1024 * 1024

export interface DesktopSaveFileFilter {
  readonly name: string
  readonly extensions: readonly string[]
}

export interface DesktopSaveTextFileOptions {
  readonly title?: string
  readonly defaultFileName?: string
  readonly content: string
  readonly filters?: readonly DesktopSaveFileFilter[]
}

export interface DesktopSaveTextFileResult {
  readonly ok: boolean
  readonly canceled: boolean
  readonly path: string | null
  readonly error?: string
}

export interface DesktopWriteClipboardTextResult {
  readonly ok: boolean
  readonly error?: string
}

export interface DesktopPickDirectoryOptions {
  readonly title?: string
  readonly defaultPath?: string
  readonly buttonLabel?: string
}

export interface DesktopPickDirectoryResult {
  readonly ok: boolean
  readonly canceled: boolean
  readonly path: string | null
  readonly error?: string
}

export interface DesktopPickFileOptions {
  readonly title?: string
  readonly defaultPath?: string
  readonly buttonLabel?: string
  readonly filters?: readonly DesktopSaveFileFilter[]
}

export type DesktopPickFileResult = DesktopPickDirectoryResult

export interface DesktopPrefs {
  readonly globalHotkey?: string | null
}

export interface DesktopHotkeyState {
  readonly hotkey: string | null
  readonly registered: boolean
  readonly defaultHotkey: string
  readonly overriddenByFlag: boolean
  readonly platform: NodeJS.Platform
}

export interface DesktopHotkeyMutationResult extends DesktopHotkeyState {
  readonly ok: boolean
  readonly error?: string
}

export interface GlobalShortcutRegistrarLike {
  register(accelerator: string, callback: () => void): boolean
  unregister(accelerator: string): void
}

const CANONICAL_MODIFIERS = new Map<string, string>([
  ['command', 'Command'],
  ['cmd', 'Cmd'],
  ['control', 'Control'],
  ['ctrl', 'Ctrl'],
  ['commandorcontrol', 'CommandOrControl'],
  ['cmdorctrl', 'CmdOrCtrl'],
  ['alt', 'Alt'],
  ['option', 'Option'],
  ['altgr', 'AltGr'],
  ['shift', 'Shift'],
  ['super', 'Super'],
  ['meta', 'Meta'],
])

const MODIFIER_CANONICAL_FAMILY = new Map<string, string>([
  ['Command', 'meta'],
  ['Cmd', 'meta'],
  ['Super', 'meta'],
  ['Meta', 'meta'],
  ['Control', 'ctrl'],
  ['Ctrl', 'ctrl'],
  ['CommandOrControl', 'cmdorctrl'],
  ['CmdOrCtrl', 'cmdorctrl'],
  ['Alt', 'alt'],
  ['Option', 'alt'],
  ['AltGr', 'altgr'],
  ['Shift', 'shift'],
])

const CANONICAL_NAMED_KEYS = new Map<string, string>([
  ['space', 'Space'],
  ['tab', 'Tab'],
  ['capslock', 'Capslock'],
  ['numlock', 'Numlock'],
  ['scrolllock', 'Scrolllock'],
  ['backspace', 'Backspace'],
  ['delete', 'Delete'],
  ['insert', 'Insert'],
  ['return', 'Return'],
  ['enter', 'Enter'],
  ['up', 'Up'],
  ['down', 'Down'],
  ['left', 'Left'],
  ['right', 'Right'],
  ['home', 'Home'],
  ['end', 'End'],
  ['pageup', 'PageUp'],
  ['pagedown', 'PageDown'],
  ['escape', 'Escape'],
  ['esc', 'Esc'],
  ['volumeup', 'VolumeUp'],
  ['volumedown', 'VolumeDown'],
  ['volumemute', 'VolumeMute'],
  ['medianexttrack', 'MediaNextTrack'],
  ['mediaprevioustrack', 'MediaPreviousTrack'],
  ['mediastop', 'MediaStop'],
  ['mediaplaypause', 'MediaPlayPause'],
  ['printscreen', 'PrintScreen'],
  ['plus', 'Plus'],
  ['minus', '-'],
  ['equal', '='],
  ['comma', ','],
  ['period', '.'],
  ['slash', '/'],
  ['backslash', '\\'],
  ['bracketleft', '['],
  ['bracketright', ']'],
  ['semicolon', ';'],
  ['quote', "'"],
  ['backquote', '`'],
  ['numdec', 'numdec'],
  ['numadd', 'numadd'],
  ['numsub', 'numsub'],
  ['nummult', 'nummult'],
  ['numdiv', 'numdiv'],
])

const SINGLE_CHAR_KEY_RE = /^[A-Za-z0-9,./\\;'`[\]=\-]$/
const FUNCTION_KEY_RE = /^F([1-9]|1[0-9]|2[0-4])$/i
const NUMPAD_DIGIT_RE = /^num([0-9])$/i
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001f\u007f]/g

/**
 * Validate and normalize an Electron Accelerator string for a global summon hotkey.
 * Requires at least one modifier key plus exactly one primary key (preventing bare global keys).
 */
export function normalizeAndValidateAccelerator(
  raw: string,
): { readonly ok: true; readonly accelerator: string } | { readonly ok: false; readonly error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Hotkey must be a string or null.' }
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return { ok: false, error: 'Hotkey cannot be empty.' }
  }
  if (trimmed.length > 64 || CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, error: 'Hotkey contains invalid characters or exceeds length limit.' }
  }

  const parts = trimmed.split('+')
  if (parts.length < 2) {
    return { ok: false, error: 'Global hotkey must include at least one modifier and a key (e.g. Alt+Shift+S).' }
  }

  const modifiers: string[] = []
  const seenFamilies = new Set<string>()
  let primaryKey: string | null = null

  for (const rawPart of parts) {
    const token = rawPart.trim()
    if (!token) {
      return { ok: false, error: 'Hotkey contains an empty key token.' }
    }
    const lower = token.toLowerCase()
    const mod = CANONICAL_MODIFIERS.get(lower)
    if (mod) {
      if (primaryKey !== null) {
        return { ok: false, error: 'Modifiers must appear before the primary key.' }
      }
      const family = MODIFIER_CANONICAL_FAMILY.get(mod) ?? lower
      if (seenFamilies.has(family)) {
        return { ok: false, error: `Duplicate modifier "${mod}" in hotkey.` }
      }
      seenFamilies.add(family)
      modifiers.push(mod)
      continue
    }

    if (primaryKey !== null) {
      return { ok: false, error: 'Global hotkey can only contain one non-modifier key.' }
    }

    const named = CANONICAL_NAMED_KEYS.get(lower)
    if (named) {
      primaryKey = named
      continue
    }
    const fnMatch = FUNCTION_KEY_RE.exec(token)
    if (fnMatch) {
      primaryKey = `F${fnMatch[1]}`
      continue
    }
    const numMatch = NUMPAD_DIGIT_RE.exec(token)
    if (numMatch) {
      primaryKey = `num${numMatch[1]}`
      continue
    }
    if (SINGLE_CHAR_KEY_RE.test(token)) {
      primaryKey = token.toUpperCase()
      continue
    }

    return { ok: false, error: `Unsupported key "${token}" in hotkey.` }
  }

  if (modifiers.length === 0 || primaryKey === null) {
    return { ok: false, error: 'Global hotkey must include at least one modifier and a primary key.' }
  }

  return {
    ok: true,
    accelerator: `${modifiers.join('+')}+${primaryKey}`,
  }
}

export function getDesktopPrefsPath(userDataDir: string): string {
  return join(userDataDir, DESKTOP_PREFS_FILENAME)
}

function extractDesktopPrefsFromObject(obj: Record<string, unknown>): DesktopPrefs {
  if (obj.globalHotkey === null) {
    return { globalHotkey: null }
  }
  if (typeof obj.globalHotkey === 'string') {
    const trimmed = obj.globalHotkey.trim()
    return trimmed.length > 0 ? { globalHotkey: trimmed } : {}
  }
  return {}
}

export function readDesktopPrefs(userDataDir: string): DesktopPrefs {
  const filePath = getDesktopPrefsPath(userDataDir)
  if (!existsSync(filePath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return extractDesktopPrefsFromObject(parsed as Record<string, unknown>)
  } catch {
    return {}
  }
}

export function writeDesktopPrefsAtomic(userDataDir: string, prefs: DesktopPrefs): void {
  const filePath = getDesktopPrefsPath(userDataDir)
  const tmpPath = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 10)}`
  try {
    mkdirSync(userDataDir, { recursive: true })
    writeFileSync(tmpPath, JSON.stringify(prefs, null, 2), 'utf8')
    renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup errors
    }
    throw err
  }
}

export function resolveInitialDesktopHotkey(input: {
  readonly hotkeyFlag?: string
  readonly disableHotkey: boolean
  readonly persistedPrefs: DesktopPrefs
  readonly defaultHotkey?: string
}): { readonly hotkey: string | null; readonly overriddenByFlag: boolean } {
  const defaultHotkey = input.defaultHotkey ?? DEFAULT_DESKTOP_HOTKEY
  if (input.disableHotkey) {
    return { hotkey: null, overriddenByFlag: true }
  }
  if (input.hotkeyFlag !== undefined) {
    const trimmed = input.hotkeyFlag.trim()
    return { hotkey: trimmed.length > 0 ? trimmed : null, overriddenByFlag: true }
  }
  if (input.persistedPrefs.globalHotkey !== undefined) {
    return { hotkey: input.persistedPrefs.globalHotkey, overriddenByFlag: false }
  }
  return { hotkey: defaultHotkey, overriddenByFlag: false }
}

export interface CreateDesktopHotkeyManagerOptions {
  readonly userDataDir: string
  readonly hotkeyFlag?: string
  readonly disableHotkey: boolean
  readonly defaultHotkey?: string
  readonly platform?: NodeJS.Platform
  readonly shortcutRegistrar: GlobalShortcutRegistrarLike
  readonly onTrigger: () => void
  readonly warn?: (message: string, err?: unknown) => void
  /** Injectable atomic persistence writer (primarily for failure-rollback tests). */
  readonly writePrefs?: (userDataDir: string, prefs: DesktopPrefs) => void
}

export interface DesktopHotkeyManager {
  getState(): DesktopHotkeyState
  registerInitial(): boolean
  setHotkey(rawNext: unknown): DesktopHotkeyMutationResult
  resetHotkey(): DesktopHotkeyMutationResult
}

export function createDesktopHotkeyManager(
  options: CreateDesktopHotkeyManagerOptions,
): DesktopHotkeyManager {
  const defaultHotkey = options.defaultHotkey ?? DEFAULT_DESKTOP_HOTKEY
  const platform = options.platform ?? process.platform
  const writePrefs = options.writePrefs ?? writeDesktopPrefsAtomic
  const persisted = readDesktopPrefs(options.userDataDir)
  const initial = resolveInitialDesktopHotkey({
    ...(options.hotkeyFlag !== undefined ? { hotkeyFlag: options.hotkeyFlag } : {}),
    disableHotkey: options.disableHotkey,
    persistedPrefs: persisted,
    defaultHotkey,
  })

  let currentHotkey: string | null = initial.hotkey
  let overriddenByFlag = initial.overriddenByFlag
  let registered = false

  const getState = (): DesktopHotkeyState => ({
    hotkey: currentHotkey,
    registered,
    defaultHotkey,
    overriddenByFlag,
    platform,
  })

  const tryRegister = (accelerator: string): { readonly ok: boolean; readonly error?: string } => {
    try {
      const ok = Boolean(options.shortcutRegistrar.register(accelerator, options.onTrigger))
      if (!ok) {
        return { ok: false, error: `Global shortcut "${accelerator}" is already in use or rejected by OS.` }
      }
      return { ok: true }
    } catch (err) {
      return {
        ok: false,
        error: `Global shortcut "${accelerator}" registration failed: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  const safeUnregister = (accelerator: string): void => {
    try {
      options.shortcutRegistrar.unregister(accelerator)
    } catch {
      // Ignore unregister errors
    }
  }

  const registerInitial = (): boolean => {
    if (currentHotkey === null) {
      registered = false
      return false
    }
    const res = tryRegister(currentHotkey)
    registered = res.ok
    if (!res.ok) {
      options.warn?.(`[apsis-desktop] ${res.error ?? 'Global shortcut registration failed.'}`)
    }
    return registered
  }

  const setHotkey = (rawNext: unknown): DesktopHotkeyMutationResult => {
    let target: string | null
    if (rawNext === null) {
      target = null
    } else if (typeof rawNext === 'string') {
      const validated = normalizeAndValidateAccelerator(rawNext)
      if (!validated.ok) {
        return { ok: false, ...getState(), error: validated.error }
      }
      target = validated.accelerator
    } else {
      return { ok: false, ...getState(), error: 'Global hotkey must be a non-empty string or null.' }
    }

    const prevHotkey = currentHotkey
    const prevRegistered = registered
    const prevOverriddenByFlag = overriddenByFlag

    const restorePreviousState = (): void => {
      currentHotkey = prevHotkey
      overriddenByFlag = prevOverriddenByFlag
      if (prevRegistered && prevHotkey !== null) {
        const rollback = tryRegister(prevHotkey)
        registered = rollback.ok
      } else {
        registered = false
      }
    }

    // No-op re-registration if already active with the same accelerator; only clear flag override AFTER disk write succeeds (`P2-9`).
    if (target === prevHotkey && (target === null || prevRegistered)) {
      try {
        writePrefs(options.userDataDir, { globalHotkey: target })
      } catch (err) {
        return {
          ok: false,
          ...getState(),
          error: `Failed to save desktop preferences: ${err instanceof Error ? err.message : String(err)}`,
        }
      }
      overriddenByFlag = false
      return { ok: true, ...getState() }
    }

    if (prevRegistered && prevHotkey !== null) {
      safeUnregister(prevHotkey)
    }

    if (target === null) {
      try {
        writePrefs(options.userDataDir, { globalHotkey: null })
      } catch (err) {
        // Restore exact previous hotkey, registration, and `overriddenByFlag` if persistence failed (`P2-9`).
        restorePreviousState()
        return {
          ok: false,
          ...getState(),
          error: `Failed to save desktop preferences: ${err instanceof Error ? err.message : String(err)}`,
        }
      }
      currentHotkey = null
      registered = false
      overriddenByFlag = false
      return { ok: true, ...getState() }
    }

    const attempt = tryRegister(target)
    if (!attempt.ok) {
      // Rollback cleanly to previous hotkey when OS rejects/conflicts with the requested accelerator
      restorePreviousState()
      return {
        ok: false,
        ...getState(),
        error: attempt.error ?? 'Failed to register global hotkey.',
      }
    }

    try {
      writePrefs(options.userDataDir, { globalHotkey: target })
    } catch (err) {
      safeUnregister(target)
      restorePreviousState()
      return {
        ok: false,
        ...getState(),
        error: `Failed to save desktop preferences: ${err instanceof Error ? err.message : String(err)}`,
      }
    }

    currentHotkey = target
    registered = true
    overriddenByFlag = false
    return { ok: true, ...getState() }
  }

  const resetHotkey = (): DesktopHotkeyMutationResult => {
    return setHotkey(defaultHotkey)
  }

  return {
    getState,
    registerInitial,
    setHotkey,
    resetHotkey,
  }
}

export function isTrustedOrigin(rawOriginOrUrl: string | null | undefined, hostOrigin: string): boolean {
  if (!rawOriginOrUrl || !hostOrigin) return false
  try {
    return new URL(rawOriginOrUrl).origin === hostOrigin
  } catch {
    return false
  }
}

export interface PermissionWebContentsLike {
  getURL(): string
}

export interface PermissionCheckDetailsLike {
  readonly securityOrigin?: string
  readonly requestingUrl?: string
  readonly isMainFrame?: boolean
}

export const TRUSTED_MAIN_FRAME_PERMISSIONS: ReadonlySet<string> = new Set([
  'local-fonts',
  'clipboard-sanitized-write',
])

/**
 * Create strict Electron permission check & request handlers that grant ONLY
 * `'local-fonts'` and `'clipboard-sanitized-write'` from the exact trusted local
 * `hostOrigin` AND main `webContents` (and mainFrame when provided).
 * Never falls back to `webContents.getURL()` when the requesting origin is missing (`P2-8`).
 * All other permissions (including `clipboard-read`, `notifications`, `media`, `geolocation`)
 * and untrusted origins/subframes are denied cleanly.
 */
export function createTrustedOriginPermissionHandlers(options: {
  readonly getHostOrigin: () => string
  readonly getMainWebContents?: () => PermissionWebContentsLike | null
}) {
  const isAllowed = (
    webContents: PermissionWebContentsLike | null,
    permission: string,
    explicitOriginOrUrl: string | undefined,
    details?: PermissionCheckDetailsLike,
  ): boolean => {
    if (!TRUSTED_MAIN_FRAME_PERMISSIONS.has(permission)) return false
    const hostOrigin = options.getHostOrigin()
    if (!hostOrigin) return false

    if (details?.isMainFrame === false) return false

    if (!webContents) return false
    if (options.getMainWebContents) {
      const expectedWc = options.getMainWebContents()
      if (expectedWc === null || webContents !== expectedWc) {
        return false
      }
    }

    if (!isTrustedOrigin(webContents.getURL(), hostOrigin)) {
      return false
    }

    // Require an explicit, non-empty requesting origin/URL matching exact `hostOrigin` — never fall back to `webContents.getURL()`.
    if (!explicitOriginOrUrl || explicitOriginOrUrl.trim().length === 0) {
      return false
    }
    return isTrustedOrigin(explicitOriginOrUrl, hostOrigin)
  }

  const permissionCheckHandler = (
    webContents: PermissionWebContentsLike | null,
    permission: string,
    requestingOrigin: string,
    details?: PermissionCheckDetailsLike,
  ): boolean => {
    const candidate = requestingOrigin || details?.securityOrigin || details?.requestingUrl
    return isAllowed(webContents, permission, candidate, details)
  }

  const permissionRequestHandler = (
    webContents: PermissionWebContentsLike,
    permission: string,
    callback: (permissionGranted: boolean) => void,
    details?: PermissionCheckDetailsLike,
  ): void => {
    const candidate = details?.requestingUrl || details?.securityOrigin
    callback(isAllowed(webContents, permission, candidate, details))
  }

  return {
    permissionCheckHandler,
    permissionRequestHandler,
  }
}

/** Backward-compatible alias for `createTrustedOriginPermissionHandlers`. */
export const createLocalFontsPermissionHandlers = createTrustedOriginPermissionHandlers

export interface MainFrameSenderWindowLike {
  isDestroyed(): boolean
  readonly webContents: {
    readonly mainFrame: unknown
    getURL(): string
  }
}

export interface IpcSenderEventLike {
  readonly sender?: {
    getURL(): string
  } | null
  readonly senderFrame?: {
    readonly url?: string
  } | null
}

/**
 * Verify that an Electron IPC event originated strictly from the non-destroyed
 * main window's mainFrame at the exact trusted local `hostOrigin`.
 */
export function isTrustedMainFrameIpcSender(input: {
  readonly event: IpcSenderEventLike | null | undefined
  readonly mainWindow: MainFrameSenderWindowLike | null | undefined
  readonly hostOrigin: string
}): boolean {
  const { event, mainWindow, hostOrigin } = input
  if (!event || !mainWindow || mainWindow.isDestroyed()) return false
  if (event.sender !== mainWindow.webContents) return false
  if (!event.senderFrame || event.senderFrame !== mainWindow.webContents.mainFrame) return false
  const senderUrl = event.senderFrame.url ?? event.sender.getURL()
  return isTrustedOrigin(senderUrl, hostOrigin)
}

function sanitizeOptionalDialogText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(CONTROL_CHAR_GLOBAL_RE, '').trim()
  if (cleaned.length === 0) return undefined
  const bounded = cleaned.length > maxLength ? cleaned.slice(0, maxLength).trim() : cleaned
  return bounded.length > 0 ? bounded : undefined
}

const WIN32_LOCAL_DRIVE_ABSOLUTE_RE = /^[a-zA-Z]:[\\/]/
const POSIX_LOCAL_ABSOLUTE_RE = /^\/(?![\\/])/
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const NT_OBJECT_OR_DEVICE_PATH_RE = /^(?:[\\/]{2}[?.][\\/]|[\\/]\?\?(?:[\\/]|$)|[\\/]Device(?:[\\/]|$)|[\\/]Global\?\?(?:[\\/]|$))/i

/**
 * Filter `defaultPath` before handing it to Electron `dialog.showOpenDialog`:
 * drops UNC paths (`\\server\share`, `//server/share`), Windows device/NT paths
 * (`\\?\`, `\\.\`, `\??\`, `/??/`), relative / drive-relative paths (`foo`, `./foo`, `C:rel`, `\foo`),
 * and URI/shell schemes (`file://`, `smb://`, `http://`, `shell:Desktop`) so Windows never
 * auto-probes remote SMB shares before user confirmation. Keeps valid local absolute paths.
 */
function sanitizeOptionalDefaultDirectoryPath(value: unknown): string | undefined {
  const cleaned = sanitizeOptionalDialogText(value, MAX_PICK_DIRECTORY_DEFAULT_PATH_LENGTH)
  if (!cleaned) return undefined

  // Reject any UNC prefix (`\\`, `//`, `/\`, `\/`) or leading backslash (`\??\`, `\foo`)
  if (cleaned.startsWith('\\') || /^[\\/]{2}/.test(cleaned)) {
    return undefined
  }
  if (NT_OBJECT_OR_DEVICE_PATH_RE.test(cleaned)) {
    return undefined
  }
  // Allow valid local Windows drive absolute paths (`C:\...` or `C:/...`)
  if (WIN32_LOCAL_DRIVE_ABSOLUTE_RE.test(cleaned)) {
    return cleaned
  }
  // Reject any URI/shell scheme (`file:`, `smb:`, `http:`, `shell:`, etc.) or drive-relative `C:foo`
  if (SCHEME_PREFIX_RE.test(cleaned)) {
    return undefined
  }
  // Allow valid local POSIX absolute paths (`/` or `/path/...` without double-slash/NT prefix)
  if (cleaned === '/' || POSIX_LOCAL_ABSOLUTE_RE.test(cleaned)) {
    return cleaned
  }
  return undefined
}

/**
 * Sanitize optional native directory picker dialog options received over IPC:
 * strips NUL/ASCII control characters, trims whitespace, ignores non-strings,
 * bounds lengths (`title <= 120`, `buttonLabel <= 48`, `defaultPath <= 1024`),
 * and restricts `defaultPath` strictly to valid local absolute paths.
 */
export function normalizePickDirectoryOptions(raw: unknown): DesktopPickDirectoryOptions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }
  const record = raw as Record<string, unknown>
  const title = sanitizeOptionalDialogText(record.title, MAX_PICK_DIRECTORY_TITLE_LENGTH)
  const defaultPath = sanitizeOptionalDefaultDirectoryPath(record.defaultPath)
  const buttonLabel = sanitizeOptionalDialogText(
    record.buttonLabel,
    MAX_PICK_DIRECTORY_BUTTON_LABEL_LENGTH,
  )
  return {
    ...(title !== undefined ? { title } : {}),
    ...(defaultPath !== undefined ? { defaultPath } : {}),
    ...(buttonLabel !== undefined ? { buttonLabel } : {}),
  }
}

export interface OpenDirectoryDialogOptions extends DesktopPickDirectoryOptions {
  readonly properties: readonly ('openDirectory' | 'createDirectory')[]
}

export interface OpenDirectoryDialogReturnValue {
  readonly canceled: boolean
  readonly filePaths: readonly string[]
}

export interface CreateDesktopDirectoryPickerOptions {
  readonly showOpenDialog: (
    options: OpenDirectoryDialogOptions,
  ) => Promise<OpenDirectoryDialogReturnValue>
}

export interface DesktopDirectoryPicker {
  pickDirectory(rawOptions?: unknown): Promise<DesktopPickDirectoryResult>
  isBusy(): boolean
}

/**
 * Create a single-flight native directory picker wrapper that normalizes untrusted
 * renderer options, prevents stacked OS dialogs on rapid clicks, and maps
 * cancel/selection/error outcomes into a structured result.
 */
export function createDesktopDirectoryPicker(
  options: CreateDesktopDirectoryPickerOptions,
): DesktopDirectoryPicker {
  let inFlight = false

  const pickDirectory = async (rawOptions?: unknown): Promise<DesktopPickDirectoryResult> => {
    if (inFlight) {
      return {
        ok: false,
        canceled: true,
        path: null,
        error: 'Directory picker is already open.',
      }
    }

    const normalized = normalizePickDirectoryOptions(rawOptions)
    inFlight = true
    try {
      const dialogResult = await options.showOpenDialog({
        properties: ['openDirectory', 'createDirectory'],
        ...normalized,
      })
      const firstPath =
        !dialogResult.canceled &&
        Array.isArray(dialogResult.filePaths) &&
        typeof dialogResult.filePaths[0] === 'string' &&
        dialogResult.filePaths[0].trim().length > 0
          ? dialogResult.filePaths[0]
          : null

      if (dialogResult.canceled || firstPath === null) {
        return {
          ok: true,
          canceled: true,
          path: null,
        }
      }

      return {
        ok: true,
        canceled: false,
        path: firstPath,
      }
    } catch (err) {
      return {
        ok: false,
        canceled: true,
        path: null,
        error:
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : String(err || 'Failed to open directory picker.'),
      }
    } finally {
      inFlight = false
    }
  }

  return {
    pickDirectory,
    isBusy: () => inFlight,
  }
}

export interface CreateDesktopDirectoryPickerIpcHandlerOptions
  extends CreateDesktopDirectoryPickerOptions {
  readonly isTrustedSender: (event: unknown) => boolean
  readonly isWindowAvailable?: () => boolean
}

export function createDesktopDirectoryPickerIpcHandler(
  options: CreateDesktopDirectoryPickerIpcHandlerOptions,
): {
  readonly handle: (event: unknown, rawOptions?: unknown) => Promise<DesktopPickDirectoryResult>
  readonly isBusy: () => boolean
} {
  const picker = createDesktopDirectoryPicker({
    showOpenDialog: options.showOpenDialog,
  })

  const handle = async (
    event: unknown,
    rawOptions?: unknown,
  ): Promise<DesktopPickDirectoryResult> => {
    if (!options.isTrustedSender(event)) {
      return {
        ok: false,
        canceled: true,
        path: null,
        error: 'Untrusted sender',
      }
    }
    if (options.isWindowAvailable && !options.isWindowAvailable()) {
      return {
        ok: false,
        canceled: true,
        path: null,
        error: 'Main window is not available.',
      }
    }
    return picker.pickDirectory(rawOptions)
  }

  return {
    handle,
    isBusy: picker.isBusy,
  }
}

export function normalizePickFileOptions(raw: unknown): DesktopPickFileOptions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }
  const record = raw as Record<string, unknown>
  const title = sanitizeOptionalDialogText(record.title, MAX_PICK_DIRECTORY_TITLE_LENGTH)
  const defaultPath = sanitizeOptionalDefaultDirectoryPath(record.defaultPath)
  const buttonLabel = sanitizeOptionalDialogText(
    record.buttonLabel,
    MAX_PICK_DIRECTORY_BUTTON_LABEL_LENGTH,
  )
  const filters = normalizeSaveFileFilters(record.filters)
  return {
    ...(title !== undefined ? { title } : {}),
    ...(defaultPath !== undefined ? { defaultPath } : {}),
    ...(buttonLabel !== undefined ? { buttonLabel } : {}),
    ...(filters !== undefined ? { filters } : {}),
  }
}

export interface OpenFileDialogOptions extends DesktopPickFileOptions {
  readonly properties: readonly ('openFile')[]
}

export interface CreateDesktopFilePickerOptions {
  readonly showOpenDialog: (
    options: OpenFileDialogOptions,
  ) => Promise<OpenDirectoryDialogReturnValue>
}

export interface DesktopFilePicker {
  pickFile(rawOptions?: unknown): Promise<DesktopPickFileResult>
  isBusy(): boolean
}

export function createDesktopFilePicker(
  options: CreateDesktopFilePickerOptions,
): DesktopFilePicker {
  let inFlight = false

  const pickFile = async (rawOptions?: unknown): Promise<DesktopPickFileResult> => {
    if (inFlight) {
      return {
        ok: false,
        canceled: true,
        path: null,
        error: 'File picker is already open.',
      }
    }

    const normalized = normalizePickFileOptions(rawOptions)
    inFlight = true
    try {
      const dialogResult = await options.showOpenDialog({
        properties: ['openFile'],
        ...normalized,
      })
      const firstPath =
        !dialogResult.canceled &&
        Array.isArray(dialogResult.filePaths) &&
        typeof dialogResult.filePaths[0] === 'string' &&
        dialogResult.filePaths[0].trim().length > 0
          ? dialogResult.filePaths[0]
          : null

      if (dialogResult.canceled || firstPath === null) {
        return {
          ok: true,
          canceled: true,
          path: null,
        }
      }

      return {
        ok: true,
        canceled: false,
        path: firstPath,
      }
    } catch (err) {
      return {
        ok: false,
        canceled: true,
        path: null,
        error:
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : String(err || 'Failed to open file picker.'),
      }
    } finally {
      inFlight = false
    }
  }

  return {
    pickFile,
    isBusy: () => inFlight,
  }
}

export interface CreateDesktopFilePickerIpcHandlerOptions
  extends CreateDesktopFilePickerOptions {
  readonly isTrustedSender: (event: unknown) => boolean
  readonly isWindowAvailable?: () => boolean
}

export function createDesktopFilePickerIpcHandler(
  options: CreateDesktopFilePickerIpcHandlerOptions,
): {
  readonly handle: (event: unknown, rawOptions?: unknown) => Promise<DesktopPickFileResult>
  readonly isBusy: () => boolean
} {
  const picker = createDesktopFilePicker({
    showOpenDialog: options.showOpenDialog,
  })

  const handle = async (
    event: unknown,
    rawOptions?: unknown,
  ): Promise<DesktopPickFileResult> => {
    if (!options.isTrustedSender(event)) {
      return {
        ok: false,
        canceled: true,
        path: null,
        error: 'Untrusted sender',
      }
    }
    if (options.isWindowAvailable && !options.isWindowAvailable()) {
      return {
        ok: false,
        canceled: true,
        path: null,
        error: 'Main window is not available.',
      }
    }
    return picker.pickFile(rawOptions)
  }

  return {
    handle,
    isBusy: picker.isBusy,
  }
}

const INVALID_FILENAME_CHARS_RE = /[<>:"/\\|?*\u0000-\u001f\u007f]/g
const SAFE_FILTER_EXT_RE = /^[a-zA-Z0-9]{1,12}$/

export function sanitizeSaveDefaultFileName(raw: unknown, fallback = 'session.md'): string {
  if (typeof raw !== 'string') return fallback
  const leaf = raw.replace(/\\/g, '/').split('/').pop() ?? ''
  const cleaned = leaf
    .replace(INVALID_FILENAME_CHARS_RE, '_')
    .replace(/^\.+/, '')
    .trim()
  if (cleaned.length === 0) return fallback
  const bounded =
    cleaned.length > MAX_SAVE_TEXT_FILENAME_LENGTH
      ? cleaned.slice(0, MAX_SAVE_TEXT_FILENAME_LENGTH).trim()
      : cleaned
  return bounded.length > 0 ? bounded : fallback
}

function normalizeSaveFileFilters(raw: unknown): readonly DesktopSaveFileFilter[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: DesktopSaveFileFilter[] = []
  for (const entry of raw.slice(0, 6)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    const name = sanitizeOptionalDialogText(rec.name, 64)
    if (!name || !Array.isArray(rec.extensions)) continue
    const extensions = rec.extensions
      .filter((ext): ext is string => typeof ext === 'string')
      .map(ext => ext.trim().replace(/^\.+/, '').toLowerCase())
      .filter(ext => SAFE_FILTER_EXT_RE.test(ext))
      .slice(0, 8)
    if (extensions.length > 0) {
      out.push({ name, extensions })
    }
  }
  return out.length > 0 ? out : undefined
}

export function normalizeSaveTextFileOptions(
  raw: unknown,
): { readonly ok: true; readonly options: DesktopSaveTextFileOptions } | { readonly ok: false; readonly error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Save options must be an object.' }
  }
  const rec = raw as Record<string, unknown>
  if (typeof rec.content !== 'string') {
    return { ok: false, error: 'File content must be a string.' }
  }
  if (Buffer.byteLength(rec.content, 'utf8') > MAX_SAVE_TEXT_FILE_BYTES) {
    return { ok: false, error: 'File content exceeds size limit.' }
  }
  const title = sanitizeOptionalDialogText(rec.title, MAX_PICK_DIRECTORY_TITLE_LENGTH)
  const defaultFileName = sanitizeSaveDefaultFileName(rec.defaultFileName, 'session.md')
  const filters = normalizeSaveFileFilters(rec.filters)
  return {
    ok: true,
    options: {
      ...(title !== undefined ? { title } : {}),
      defaultFileName,
      content: rec.content,
      ...(filters !== undefined ? { filters } : {}),
    },
  }
}

export function writeTextFileAtomic(filePath: string, content: string): void {
  const dir = dirname(filePath)
  const tmpPath = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 10)}`
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(tmpPath, content, 'utf8')
    renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup errors
    }
    throw err
  }
}

export interface SaveTextDialogOptions {
  readonly title?: string
  readonly defaultPath: string
  readonly filters?: readonly DesktopSaveFileFilter[]
}

export interface SaveTextDialogReturnValue {
  readonly canceled: boolean
  readonly filePath?: string
}

export interface CreateDesktopSaveTextFileIpcHandlerOptions {
  readonly isTrustedSender: (event: unknown) => boolean
  readonly isWindowAvailable?: () => boolean
  readonly resolveDefaultDirectory?: () => string
  readonly showSaveDialog: (options: SaveTextDialogOptions) => Promise<SaveTextDialogReturnValue>
  readonly writeFile?: (filePath: string, content: string) => void
}

/**
 * Single-flight native UTF-8 text file save dialog IPC handler (`apsis:desktop:save-text-file`).
 * Validates trusted mainFrame sender, sanitizes filename/filters, enforces 20 MiB cap,
 * prevents overlapping OS dialogs, and writes atomically.
 */
export function createDesktopSaveTextFileIpcHandler(
  options: CreateDesktopSaveTextFileIpcHandlerOptions,
): {
  readonly handle: (event: unknown, rawOptions?: unknown) => Promise<DesktopSaveTextFileResult>
  readonly isBusy: () => boolean
} {
  let inFlight = false
  const writeFile = options.writeFile ?? writeTextFileAtomic

  const handle = async (
    event: unknown,
    rawOptions?: unknown,
  ): Promise<DesktopSaveTextFileResult> => {
    if (!options.isTrustedSender(event)) {
      return {
        ok: false,
        canceled: true,
        path: null,
        error: 'Untrusted sender',
      }
    }
    if (options.isWindowAvailable && !options.isWindowAvailable()) {
      return {
        ok: false,
        canceled: true,
        path: null,
        error: 'Main window is not available.',
      }
    }
    if (inFlight) {
      return {
        ok: false,
        canceled: true,
        path: null,
        error: 'Save dialog is already open.',
      }
    }

    const parsed = normalizeSaveTextFileOptions(rawOptions)
    if (!parsed.ok) {
      return {
        ok: false,
        canceled: true,
        path: null,
        error: parsed.error,
      }
    }

    const defaultDir = options.resolveDefaultDirectory?.()?.trim() || ''
    const defaultFileName = parsed.options.defaultFileName ?? 'session.md'
    const defaultPath = defaultDir.length > 0 ? join(defaultDir, defaultFileName) : defaultFileName

    inFlight = true
    try {
      const dialogResult = await options.showSaveDialog({
        ...(parsed.options.title !== undefined ? { title: parsed.options.title } : {}),
        defaultPath,
        ...(parsed.options.filters !== undefined ? { filters: parsed.options.filters } : {}),
      })
      const targetPath =
        !dialogResult.canceled &&
        typeof dialogResult.filePath === 'string' &&
        dialogResult.filePath.trim().length > 0
          ? dialogResult.filePath
          : null

      if (dialogResult.canceled || targetPath === null) {
        return {
          ok: true,
          canceled: true,
          path: null,
        }
      }

      writeFile(targetPath, parsed.options.content)
      return {
        ok: true,
        canceled: false,
        path: targetPath,
      }
    } catch (err) {
      return {
        ok: false,
        canceled: false,
        path: null,
        error:
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : String(err || 'Failed to save file.'),
      }
    } finally {
      inFlight = false
    }
  }

  return {
    handle,
    isBusy: () => inFlight,
  }
}

export interface CreateDesktopWriteClipboardIpcHandlerOptions {
  readonly isTrustedSender: (event: unknown) => boolean
  readonly writeText: (text: string) => void
}

/**
 * Trusted mainFrame IPC fallback for writing plain text to the OS clipboard
 * (`apsis:desktop:write-clipboard-text`), strictly bounded to 10 MiB.
 */
export function createDesktopWriteClipboardIpcHandler(
  options: CreateDesktopWriteClipboardIpcHandlerOptions,
): (event: unknown, rawText: unknown) => DesktopWriteClipboardTextResult {
  return (event: unknown, rawText: unknown): DesktopWriteClipboardTextResult => {
    if (!options.isTrustedSender(event)) {
      return { ok: false, error: 'Untrusted sender' }
    }
    if (typeof rawText !== 'string') {
      return { ok: false, error: 'Clipboard text must be a string.' }
    }
    if (Buffer.byteLength(rawText, 'utf8') > MAX_CLIPBOARD_WRITE_BYTES) {
      return { ok: false, error: 'Clipboard text exceeds size limit.' }
    }
    try {
      options.writeText(rawText)
      return { ok: true }
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : 'Failed to write clipboard.',
      }
    }
  }
}

export type DesktopRunMode = 'dev' | 'clean' | 'custom'
export type DesktopZoomAction = 'in' | 'out' | 'reset'

export interface ResolveDesktopUserDataTargetInput {
  readonly mode: DesktopRunMode
  readonly smoke: boolean
  readonly explicitUserDataDir?: string | undefined
  readonly appDataDir: string
  readonly appName?: string
  readonly tempRootDir?: string
  readonly createEphemeralDir?: (prefix: string) => string
}

export interface DesktopUserDataTarget {
  readonly userDataDir: string
  readonly source: 'explicit' | 'apsis' | 'ephemeral'
  readonly isEphemeral: boolean
  readonly shouldMigrateLegacyPrefs: boolean
}

/**
 * Resolve an isolated `userData` directory for Apsis Desktop so dev/runtime
 * sessions never share Electron's generic `%APPDATA%/Electron` profile (and any
 * stale Chromium `Preferences` / `per_host_zoom_levels` stored there).
 */
export function resolveDesktopUserDataTarget(
  input: ResolveDesktopUserDataTargetInput,
): DesktopUserDataTarget {
  const explicitTrimmed =
    typeof input.explicitUserDataDir === 'string' ? input.explicitUserDataDir.trim() : ''
  if (explicitTrimmed.length > 0) {
    return {
      userDataDir: resolve(explicitTrimmed),
      source: 'explicit',
      isEphemeral: false,
      shouldMigrateLegacyPrefs: false,
    }
  }

  if (input.mode === 'clean' || input.smoke) {
    const prefix = join(input.tempRootDir ?? tmpdir(), 'apsis-desktop-clean-userdata-')
    const ephemeralDir = input.createEphemeralDir
      ? input.createEphemeralDir(prefix)
      : mkdtempSync(prefix)
    return {
      userDataDir: resolve(ephemeralDir),
      source: 'ephemeral',
      isEphemeral: true,
      shouldMigrateLegacyPrefs: false,
    }
  }

  const appName = input.appName?.trim() || DESKTOP_APP_NAME
  return {
    userDataDir: resolve(input.appDataDir, appName),
    source: 'apsis',
    isEphemeral: false,
    shouldMigrateLegacyPrefs: true,
  }
}

export interface MigrateLegacyDesktopPrefsInput {
  readonly appDataDir: string
  readonly targetUserDataDir: string
  readonly legacyDirName?: string
  readonly platform?: NodeJS.Platform
}

export type LegacyDesktopPrefsMigrationReason =
  | 'migrated'
  | 'same-dir'
  | 'target-exists'
  | 'legacy-missing'
  | 'read-failed'
  | 'invalid-legacy-prefs'
  | 'write-failed'

export interface LegacyDesktopPrefsMigrationResult {
  readonly migrated: boolean
  readonly reason: LegacyDesktopPrefsMigrationReason
  readonly sourcePath: string
  readonly targetPath: string
}

/**
 * One-time safe migration from legacy `%APPDATA%/Electron/desktop-prefs.json`
 * into Apsis's dedicated `userData` directory. Copies ONLY validated
 * `desktop-prefs.json` fields and NEVER touches Chromium `Preferences` or
 * stale zoom-level state.
 */
export function migrateLegacyDesktopPrefsIfNeeded(
  input: MigrateLegacyDesktopPrefsInput,
): LegacyDesktopPrefsMigrationResult {
  const legacyDir = resolve(input.appDataDir, input.legacyDirName ?? LEGACY_ELECTRON_DIR_NAME)
  const targetDir = resolve(input.targetUserDataDir)
  const sourcePath = getDesktopPrefsPath(legacyDir)
  const targetPath = getDesktopPrefsPath(targetDir)
  const platform = input.platform ?? process.platform

  const isSameDir =
    platform === 'win32'
      ? legacyDir.toLowerCase() === targetDir.toLowerCase()
      : legacyDir === targetDir
  if (isSameDir) {
    return { migrated: false, reason: 'same-dir', sourcePath, targetPath }
  }

  if (existsSync(targetPath)) {
    return { migrated: false, reason: 'target-exists', sourcePath, targetPath }
  }

  if (!existsSync(sourcePath)) {
    return { migrated: false, reason: 'legacy-missing', sourcePath, targetPath }
  }

  let raw: string
  try {
    raw = readFileSync(sourcePath, 'utf8')
  } catch {
    return { migrated: false, reason: 'read-failed', sourcePath, targetPath }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return { migrated: false, reason: 'invalid-legacy-prefs', sourcePath, targetPath }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { migrated: false, reason: 'invalid-legacy-prefs', sourcePath, targetPath }
  }

  const sanitizedPrefs = extractDesktopPrefsFromObject(parsed as Record<string, unknown>)
  try {
    writeDesktopPrefsAtomic(targetDir, sanitizedPrefs)
  } catch {
    return { migrated: false, reason: 'write-failed', sourcePath, targetPath }
  }

  return { migrated: true, reason: 'migrated', sourcePath, targetPath }
}

export interface DesktopKeyboardInputLike {
  readonly type?: string
  readonly key?: string
  readonly code?: string
  readonly control?: boolean
  readonly meta?: boolean
  readonly alt?: boolean
  readonly shift?: boolean
}

/**
 * Map an Electron `before-input-event` keyboard payload to a standard zoom
 * action (`Ctrl/Cmd` + `=`/`+`/`numadd`, `-`/`numsub`, `0`/`num0`, ignoring `Alt`).
 */
export function resolveZoomActionFromInput(
  input: DesktopKeyboardInputLike,
  platform: NodeJS.Platform = process.platform,
): DesktopZoomAction | null {
  if (input.type !== 'keyDown') return null
  if (input.alt) return null

  const hasPrimaryModifier =
    platform === 'darwin'
      ? Boolean(input.meta) && !input.control
      : Boolean(input.control) && !input.meta
  if (!hasPrimaryModifier) return null

  const key = typeof input.key === 'string' ? input.key : ''
  const keyLower = key.toLowerCase()
  const code = typeof input.code === 'string' ? input.code : ''

  if (
    key === '=' ||
    key === '+' ||
    keyLower === 'numadd' ||
    code === 'Equal' ||
    code === 'NumpadAdd'
  ) {
    return 'in'
  }

  if (
    key === '-' ||
    key === '_' ||
    keyLower === 'numsub' ||
    code === 'Minus' ||
    code === 'NumpadSubtract'
  ) {
    return 'out'
  }

  if (
    key === '0' ||
    keyLower === 'num0' ||
    (!input.shift && (code === 'Digit0' || code === 'Numpad0'))
  ) {
    return 'reset'
  }

  return null
}

/**
 * Compute the next webContents zoom factor in 0.1 increments clamped to
 * `[0.5, 2.0]`, with `'reset'` returning `1.0`.
 */
export function computeNextZoomFactor(
  currentFactor: number,
  action: DesktopZoomAction,
): number {
  if (action === 'reset') {
    return DEFAULT_DESKTOP_ZOOM_FACTOR
  }
  const base =
    Number.isFinite(currentFactor) && currentFactor > 0
      ? currentFactor
      : DEFAULT_DESKTOP_ZOOM_FACTOR
  const delta = action === 'in' ? DESKTOP_ZOOM_STEP : -DESKTOP_ZOOM_STEP
  const rounded = Math.round((base + delta) * 10) / 10
  return Math.min(MAX_DESKTOP_ZOOM_FACTOR, Math.max(MIN_DESKTOP_ZOOM_FACTOR, rounded))
}

export interface DesktopNotificationPayload {
  readonly id: string
  readonly title: string
  readonly body: string
  readonly sessionId: string
  readonly agentId?: string
}

export interface DesktopNavigateSessionPayload {
  readonly id: string
  readonly sessionId: string
  readonly agentId?: string
}

function sanitizeBoundedNotificationText(raw: unknown, maxLength: number): string {
  if (typeof raw !== 'string') return ''
  const cleaned = raw.replace(CONTROL_CHAR_GLOBAL_RE, '').trim()
  if (cleaned.length <= maxLength) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxLength - 1))}…`
}

/**
 * Validate and sanitize an IPC message sent from the managed Node Host worker
 * (`{ type: 'apsis:desktop:notify', id, title, body, sessionId, agentId? }`)
 * before displaying a native OS Notification.
 */
export function normalizeDesktopNotificationMessage(
  raw: unknown,
): DesktopNotificationPayload | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (record.type !== DESKTOP_NOTIFY_IPC_TYPE) return null

  const title = sanitizeBoundedNotificationText(record.title, MAX_DESKTOP_NOTIFICATION_TITLE_LENGTH)
  const sessionId = sanitizeBoundedNotificationText(
    record.sessionId,
    MAX_DESKTOP_SESSION_ID_LENGTH,
  )
  if (title.length === 0 || sessionId.length === 0) return null

  const body = sanitizeBoundedNotificationText(record.body, MAX_DESKTOP_NOTIFICATION_BODY_LENGTH)
  const rawId = sanitizeBoundedNotificationText(record.id, MAX_DESKTOP_NOTIFICATION_ID_LENGTH)
  const id = rawId.length > 0 ? rawId : `notif:${sessionId}`
  const agentId = sanitizeBoundedNotificationText(record.agentId, MAX_DESKTOP_AGENT_ID_LENGTH)

  return {
    id,
    title,
    body,
    sessionId,
    ...(agentId.length > 0 ? { agentId } : {}),
  }
}

export interface DesktopNavigationBridge {
  /**
   * Store the latest click target as pending and, if the renderer has mounted,
   * also push it live over IPC. Pending state is retained until the renderer
   * explicitly calls `ackPending(id)` (or legacy `consumePending()`).
   */
  dispatch(payload: DesktopNavigateSessionPayload): boolean
  /** Mark renderer ready and atomically pop any buffered navigation target (legacy helper). */
  consumePending(): DesktopNavigateSessionPayload | null
  /**
   * Read the currently pending navigation target without clearing it.
   * Passing `{ markReady: true }` (used by the renderer IPC handler on mount)
   * also marks the renderer ready for live `dispatch()` pushes.
   */
  peekPending(options?: { readonly markReady?: boolean }): DesktopNavigateSessionPayload | null
  /**
   * Clear the pending navigation target ONLY when `pending.id === id`.
   * Returns `true` if the matching pending target was acknowledged and cleared.
   */
  ackPending(id: string): boolean
  /** Mark renderer ready to receive live IPC pushes. */
  markRendererReady(): void
  /** Reset readiness across top-level page reloads or renderer crashes so clicks are never lost. */
  markRendererUnready(): void
  /** Clear buffered navigation target and readiness state on shutdown. */
  clear(): void
}

/**
 * Zero-race bridge between Electron native notification clicks and the
 * renderer navigation listener:
 * - Always stores the latest click target in `pending` until explicitly
 *   acknowledged via `ackPending(id)` (or legacy `consumePending()`).
 * - If the renderer is ready, also pushes the click live via `sendToRenderer`.
 * - Survives pre-mount clicks, top-level reloads, renderer crashes, and slow
 *   session-list hydration without dropping or prematurely clearing targets.
 */
export function createDesktopNavigationBridge(options: {
  readonly sendToRenderer: (payload: DesktopNavigateSessionPayload) => boolean
}): DesktopNavigationBridge {
  let rendererReady = false
  let pending: DesktopNavigateSessionPayload | null = null

  return {
    dispatch(payload: DesktopNavigateSessionPayload): boolean {
      const normalized: DesktopNavigateSessionPayload = {
        id: payload.id,
        sessionId: payload.sessionId,
        ...(payload.agentId ? { agentId: payload.agentId } : {}),
      }
      pending = normalized
      if (rendererReady) {
        try {
          return Boolean(options.sendToRenderer(normalized))
        } catch {
          return false
        }
      }
      return false
    },
    consumePending(): DesktopNavigateSessionPayload | null {
      rendererReady = true
      const current = pending
      pending = null
      return current
    },
    peekPending(peekOptions?: { readonly markReady?: boolean }): DesktopNavigateSessionPayload | null {
      if (peekOptions?.markReady === true) {
        rendererReady = true
      }
      return pending
    },
    ackPending(id: string): boolean {
      if (typeof id !== 'string') return false
      const normalizedId = id.trim()
      if (normalizedId.length === 0) return false
      if (pending !== null && pending.id === normalizedId) {
        pending = null
        return true
      }
      return false
    },
    markRendererReady(): void {
      rendererReady = true
    },
    markRendererUnready(): void {
      rendererReady = false
    },
    clear(): void {
      rendererReady = false
      pending = null
    },
  }
}

export interface ClosableNotificationLike {
  close(): void
}

export interface ActiveNotificationTrackerOptions {
  readonly maxEntries?: number
  readonly ttlMs?: number
  readonly now?: () => number
}

export interface ActiveNotificationTracker<T extends ClosableNotificationLike> {
  add(notification: T): void
  delete(notification: T): boolean
  has(notification: T): boolean
  prune(): number
  clear(closeAll?: boolean): void
  size(): number
}

/**
 * Bounded retention tracker for active Electron OS `Notification` instances.
 * Prevents premature GC while visible, yet guarantees stale/missed `'close'`
 * events (e.g. Windows Action Center toasts) cannot leak unbounded references
 * by enforcing both a TTL and FIFO entry cap.
 */
export function createActiveNotificationTracker<T extends ClosableNotificationLike>(
  options?: ActiveNotificationTrackerOptions,
): ActiveNotificationTracker<T> {
  const maxEntries = Math.max(1, Math.floor(options?.maxEntries ?? DEFAULT_MAX_ACTIVE_NOTIFICATIONS))
  const ttlMs = Math.max(1, Math.floor(options?.ttlMs ?? DEFAULT_ACTIVE_NOTIFICATION_TTL_MS))
  const now = options?.now ?? (() => Date.now())
  const entries = new Map<T, number>()

  const prune = (): number => {
    const cutoff = now() - ttlMs
    let removed = 0
    for (const [item, createdAt] of entries) {
      if (createdAt <= cutoff) {
        entries.delete(item)
        removed += 1
      }
    }
    return removed
  }

  return {
    add(notification: T): void {
      prune()
      if (entries.has(notification)) {
        entries.delete(notification)
      }
      while (entries.size >= maxEntries) {
        const oldestKey = entries.keys().next().value
        if (oldestKey === undefined) break
        entries.delete(oldestKey)
      }
      entries.set(notification, now())
    },
    delete(notification: T): boolean {
      return entries.delete(notification)
    },
    has(notification: T): boolean {
      return entries.has(notification)
    },
    prune,
    clear(closeAll = false): void {
      if (closeAll) {
        for (const notification of entries.keys()) {
          try {
            notification.close()
          } catch {
            // Ignore OS notification teardown errors
          }
        }
      }
      entries.clear()
    },
    size(): number {
      return entries.size
    },
  }
}

export type DesktopTitlebarMode = 'overlay' | 'inset' | 'native'

export interface DesktopTitlebarDescriptor {
  readonly mode: DesktopTitlebarMode
  readonly height: number
}

export interface DesktopTitleBarOverlayOptions {
  readonly color: string
  readonly symbolColor: string
  readonly height: number
}

export interface DesktopWindowChromeOptions {
  readonly titleBarStyle?: 'hidden' | 'hiddenInset'
  readonly titleBarOverlay?: DesktopTitleBarOverlayOptions
  readonly trafficLightPosition?: { readonly x: number; readonly y: number }
}

export interface DesktopTitleBarOverlayUpdate {
  readonly color?: string
  readonly symbolColor?: string
  readonly backgroundColor?: string
  readonly height?: number
}

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const OPAQUE_HEX6_COLOR_RE = /^#[0-9a-fA-F]{6}$/

/**
 * Resolve the frameless titlebar presentation mode for a given OS platform.
 * Windows & Linux use Chromium Window Controls Overlay (`overlay`);
 * macOS uses inset traffic lights (`inset`).
 */
export function resolveDesktopTitlebarMode(
  platform: NodeJS.Platform = process.platform,
): DesktopTitlebarDescriptor {
  if (platform === 'win32' || platform === 'linux') {
    return { mode: 'overlay', height: DEFAULT_DESKTOP_TITLEBAR_HEIGHT }
  }
  if (platform === 'darwin') {
    return { mode: 'inset', height: DEFAULT_DESKTOP_TITLEBAR_HEIGHT }
  }
  return { mode: 'native', height: 0 }
}

/**
 * Build cross-platform `BrowserWindow` frameless chrome options (`W-04`):
 * - Windows / Linux: `titleBarStyle: 'hidden'` + transparent `titleBarOverlay`
 *   so Apsis rain glass, 3D cosmos, and dark themes bleed cleanly to `y = 0`.
 * - macOS: `titleBarStyle: 'hiddenInset'` with centered `trafficLightPosition`
 *   inside the 36px translucent top drag band.
 */
export function buildDesktopWindowChromeOptions(
  platform: NodeJS.Platform = process.platform,
  overrides?: {
    readonly color?: string
    readonly symbolColor?: string
    readonly height?: number
  },
): DesktopWindowChromeOptions {
  const descriptor = resolveDesktopTitlebarMode(platform)
  if (descriptor.mode === 'overlay') {
    const height =
      typeof overrides?.height === 'number' &&
      Number.isInteger(overrides.height) &&
      overrides.height >= MIN_DESKTOP_TITLEBAR_HEIGHT &&
      overrides.height <= MAX_DESKTOP_TITLEBAR_HEIGHT
        ? overrides.height
        : descriptor.height
    const color =
      typeof overrides?.color === 'string' && HEX_COLOR_RE.test(overrides.color.trim())
        ? overrides.color.trim().toLowerCase()
        : DEFAULT_TITLEBAR_OVERLAY_COLOR
    const symbolColor =
      typeof overrides?.symbolColor === 'string' && HEX_COLOR_RE.test(overrides.symbolColor.trim())
        ? overrides.symbolColor.trim().toLowerCase()
        : DEFAULT_TITLEBAR_OVERLAY_DARK_SYMBOL_COLOR
    return {
      titleBarStyle: 'hidden',
      titleBarOverlay: {
        color,
        symbolColor,
        height,
      },
    }
  }
  if (descriptor.mode === 'inset') {
    return {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { ...DEFAULT_MACOS_TRAFFIC_LIGHT_POSITION },
    }
  }
  return {}
}

/**
 * Validate and normalize an untrusted IPC payload for dynamic titlebar overlay
 * and native window background updates. Accepts strictly hex color values and
 * bounded integer heights.
 */
export function normalizeTitleBarOverlayUpdate(raw: unknown): DesktopTitleBarOverlayUpdate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>

  let color: string | undefined
  if (typeof record.color === 'string') {
    const trimmed = record.color.trim()
    if (HEX_COLOR_RE.test(trimmed)) {
      color = trimmed.toLowerCase()
    }
  }

  let symbolColor: string | undefined
  if (typeof record.symbolColor === 'string') {
    const trimmed = record.symbolColor.trim()
    if (HEX_COLOR_RE.test(trimmed)) {
      symbolColor = trimmed.toLowerCase()
    }
  }

  let backgroundColor: string | undefined
  if (typeof record.backgroundColor === 'string') {
    const trimmed = record.backgroundColor.trim()
    if (OPAQUE_HEX6_COLOR_RE.test(trimmed)) {
      backgroundColor = trimmed.toLowerCase()
    }
  }

  let height: number | undefined
  if (
    typeof record.height === 'number' &&
    Number.isInteger(record.height) &&
    record.height >= MIN_DESKTOP_TITLEBAR_HEIGHT &&
    record.height <= MAX_DESKTOP_TITLEBAR_HEIGHT
  ) {
    height = record.height
  }

  if (
    color === undefined &&
    symbolColor === undefined &&
    backgroundColor === undefined &&
    height === undefined
  ) {
    return null
  }

  return {
    ...(color !== undefined ? { color } : {}),
    ...(symbolColor !== undefined ? { symbolColor } : {}),
    ...(backgroundColor !== undefined ? { backgroundColor } : {}),
    ...(height !== undefined ? { height } : {}),
  }
}

export interface CreateDesktopTitleBarOverlayIpcHandlerOptions {
  readonly platform?: NodeJS.Platform
  readonly isTrustedSender: (event: unknown) => boolean
  readonly isWindowAvailable: () => boolean
  readonly setTitleBarOverlay: (options: DesktopTitleBarOverlayOptions) => void
  readonly setBackgroundColor?: (color: string) => void
  readonly initialOverlay?: Partial<DesktopTitleBarOverlayOptions>
  readonly initialBackgroundColor?: string
}

export interface DesktopTitleBarOverlayController {
  readonly handle: (event: unknown, rawPayload: unknown) => boolean
  readonly getState: () => {
    readonly overlay: DesktopTitleBarOverlayOptions
    readonly backgroundColor: string
  }
}

/**
 * Trusted mainFrame IPC handler for dynamic `setTitleBarOverlay` & window
 * background synchronization across Apsis's 10 dark themes and Native DSH
 * light/dark fallback (`W-04`).
 */
export function createDesktopTitleBarOverlayIpcHandler(
  options: CreateDesktopTitleBarOverlayIpcHandlerOptions,
): DesktopTitleBarOverlayController {
  const platform = options.platform ?? process.platform
  const supportsOverlay = resolveDesktopTitlebarMode(platform).mode === 'overlay'
  let currentOverlay: DesktopTitleBarOverlayOptions = {
    color: options.initialOverlay?.color ?? DEFAULT_TITLEBAR_OVERLAY_COLOR,
    symbolColor: options.initialOverlay?.symbolColor ?? DEFAULT_TITLEBAR_OVERLAY_DARK_SYMBOL_COLOR,
    height: options.initialOverlay?.height ?? DEFAULT_DESKTOP_TITLEBAR_HEIGHT,
  }
  let currentBackgroundColor = options.initialBackgroundColor ?? DEFAULT_DESKTOP_WINDOW_BG_COLOR

  const handle = (event: unknown, rawPayload: unknown): boolean => {
    if (!options.isTrustedSender(event)) return false
    if (!options.isWindowAvailable()) return false
    const parsed = normalizeTitleBarOverlayUpdate(rawPayload)
    if (!parsed) return false

    let applied = false

    if (supportsOverlay) {
      const nextOverlay: DesktopTitleBarOverlayOptions = {
        color: parsed.color ?? currentOverlay.color,
        symbolColor: parsed.symbolColor ?? currentOverlay.symbolColor,
        height: parsed.height ?? currentOverlay.height,
      }
      if (
        nextOverlay.color !== currentOverlay.color ||
        nextOverlay.symbolColor !== currentOverlay.symbolColor ||
        nextOverlay.height !== currentOverlay.height
      ) {
        try {
          options.setTitleBarOverlay(nextOverlay)
          currentOverlay = nextOverlay
          applied = true
        } catch {
          // Ignore unsupported OS/WM titlebar overlay mutations
        }
      }
    }

    if (
      parsed.backgroundColor !== undefined &&
      parsed.backgroundColor !== currentBackgroundColor &&
      options.setBackgroundColor
    ) {
      try {
        options.setBackgroundColor(parsed.backgroundColor)
        currentBackgroundColor = parsed.backgroundColor
        applied = true
      } catch {
        // Ignore transient window teardown errors
      }
    }

    return applied
  }

  return {
    handle,
    getState: () => ({
      overlay: { ...currentOverlay },
      backgroundColor: currentBackgroundColor,
    }),
  }
}
