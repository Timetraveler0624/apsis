import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDesktopUpdateSource, type DesktopUpdateSource } from './update-source.js'

export const DESKTOP_APP_NAME = 'Apsis'
export const DESKTOP_DEV_USER_DATA_DIR_NAME = 'Apsis-Dev'
export const DESKTOP_CUSTOM_USER_DATA_DIR_PREFIX = 'Apsis-Custom'
export const DESKTOP_APP_USER_MODEL_ID = 'com.apsis.desktop'
export const DESKTOP_DEV_APP_USER_MODEL_ID = 'com.apsis.desktop.dev'
export const DESKTOP_CLEAN_APP_USER_MODEL_ID = 'com.apsis.desktop.clean'
export const DESKTOP_CUSTOM_APP_USER_MODEL_ID = 'com.apsis.desktop.custom'
export const LEGACY_ELECTRON_DIR_NAME = 'Electron'

export const DEFAULT_DESKTOP_HOTKEY = 'Alt+Shift+S'
export const DEFAULT_DESKTOP_DEV_HOTKEY = 'Alt+Shift+D'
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
export const DESKTOP_ACCOUNT_AUTH_OPEN_IPC_TYPE = 'apsis:desktop:account-auth-open'
export const DESKTOP_ACCOUNT_AUTH_FOCUS_IPC_TYPE = 'apsis:desktop:account-auth-focus'
export const DESKTOP_NAVIGATE_SESSION_CHANNEL = 'apsis:desktop:navigate-session'
export const DESKTOP_CONSUME_NAV_CHANNEL = 'apsis:desktop:consume-pending-navigation'
export const DESKTOP_PEEK_NAV_CHANNEL = 'apsis:desktop:peek-pending-navigation'
export const DESKTOP_ACK_NAV_CHANNEL = 'apsis:desktop:ack-pending-navigation'
export const DESKTOP_FLUSH_STORAGE_CHANNEL = 'apsis:desktop:flush-storage'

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

export const EPHEMERAL_USER_DATA_DIR_PREFIX = 'apsis-desktop-clean-userdata-'
export const EPHEMERAL_USER_DATA_PID_MARKER = '.apsis-desktop-ephemeral.pid'
export const EPHEMERAL_USER_DATA_MARKER_APP = 'apsis-desktop'
export const EPHEMERAL_USER_DATA_MARKER_KIND = 'ephemeral-clean-userdata'
export const EPHEMERAL_USER_DATA_MARKER_VERSION = 1

export type DesktopBridgeErrorCode =
  | 'UNTRUSTED_SENDER'
  | 'WINDOW_UNAVAILABLE'
  | 'DIALOG_ALREADY_OPEN'
  | 'DIALOG_FAILED'
  | 'INVALID_OPTIONS'
  | 'INVALID_CONTENT'
  | 'CONTENT_TOO_LARGE'
  | 'SAVE_FAILED'
  | 'CLIPBOARD_FAILED'
  | 'HOTKEY_INVALID'
  | 'HOTKEY_CONFLICT'
  | 'HOTKEY_REGISTER_FAILED'
  | 'PREFS_SAVE_FAILED'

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
  readonly errorCode?: DesktopBridgeErrorCode
}

export interface DesktopWriteClipboardTextResult {
  readonly ok: boolean
  readonly error?: string
  readonly errorCode?: DesktopBridgeErrorCode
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
  readonly errorCode?: DesktopBridgeErrorCode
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
  readonly autoCheckUpdates?: boolean
  readonly updateSource?: DesktopUpdateSource
}

export interface DesktopHotkeyState {
  readonly hotkey: string | null
  readonly registered: boolean
  readonly defaultHotkey: string | null
  readonly overriddenByFlag: boolean
  readonly platform: NodeJS.Platform
}

export interface DesktopHotkeyMutationResult extends DesktopHotkeyState {
  readonly ok: boolean
  readonly error?: string
  readonly errorCode?: DesktopBridgeErrorCode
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

const WIN32_RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const DEFAULT_ATOMIC_RENAME_BACKOFF_MS = [15, 30, 60, 120, 240, 480] as const
const sharedAtomicSleepBuf = new Int32Array(new SharedArrayBuffer(4))

function sleepSyncDesktop(ms: number): void {
  if (ms <= 0) return
  try {
    Atomics.wait(sharedAtomicSleepBuf, 0, 0, ms)
  } catch {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      // Fallback spin if Atomics.wait is restricted
    }
  }
}

function isTransientDesktopRenameError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' && WIN32_RETRYABLE_RENAME_CODES.has(code)
}

export interface AtomicFileWriteOptions {
  /** Force Windows `EBUSY`/`EPERM`/`EACCES` rename retries on any platform for deterministic tests. */
  readonly forceRetryOnLock?: boolean
  readonly backoffScheduleMs?: readonly number[]
  readonly renameImpl?: (src: string, dest: string) => void
  readonly mode?: number
}

function writeUtf8AtomicWithRetry(
  filePath: string,
  content: string,
  options: AtomicFileWriteOptions = {},
): void {
  const dir = dirname(filePath)
  const nonce = randomBytes(8).toString('hex')
  const tmpPath = `${filePath}.tmp.${String(process.pid)}.${nonce}`
  const doRename = options.renameImpl ?? renameSync
  const shouldRetry = options.forceRetryOnLock ?? process.platform === 'win32'
  const schedule = options.backoffScheduleMs ?? DEFAULT_ATOMIC_RENAME_BACKOFF_MS

  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(tmpPath, content, {
      encoding: 'utf8',
      flag: 'wx',
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
    })
    if (options.mode !== undefined && process.platform !== 'win32') {
      try {
        chmodSync(tmpPath, options.mode)
      } catch {
        // Best-effort POSIX permission preservation
      }
    }

    let attempt = 0
    while (true) {
      try {
        doRename(tmpPath, filePath)
        return
      } catch (err) {
        if (!shouldRetry || !isTransientDesktopRenameError(err) || attempt >= schedule.length) {
          throw err
        }
        sleepSyncDesktop(schedule[attempt]!)
        attempt += 1
      }
    }
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup errors
    }
    throw err
  }
}

interface ExtractedDesktopPrefsResult {
  readonly prefs: DesktopPrefs
  readonly invalidHotkey?: { readonly raw: unknown; readonly reason: string }
}

/**
 * Extract & validate `desktop-prefs.json` fields using the exact same accelerator validator
 * as interactive hotkey configuration (E02): preserves `null` (disabled), canonicalizes valid
 * modifier+key accelerators, and rejects bare keys or malformed values.
 */
function extractValidatedDesktopPrefsFromObject(
  obj: Record<string, unknown>,
): ExtractedDesktopPrefsResult {
  const prefs: DesktopPrefs = {
    ...(typeof obj.autoCheckUpdates === 'boolean' ? { autoCheckUpdates: obj.autoCheckUpdates } : {}),
    ...(isDesktopUpdateSource(obj.updateSource) ? { updateSource: obj.updateSource } : {}),
  }
  if (!Object.prototype.hasOwnProperty.call(obj, 'globalHotkey') || obj.globalHotkey === undefined) {
    return { prefs }
  }
  if (obj.globalHotkey === null) {
    return { prefs: { ...prefs, globalHotkey: null } }
  }
  if (typeof obj.globalHotkey === 'string') {
    const validated = normalizeAndValidateAccelerator(obj.globalHotkey)
    if (validated.ok) {
      return { prefs: { ...prefs, globalHotkey: validated.accelerator } }
    }
    return {
      prefs,
      invalidHotkey: { raw: obj.globalHotkey, reason: validated.error },
    }
  }
  return {
    prefs,
    invalidHotkey: {
      raw: obj.globalHotkey,
      reason: 'Global hotkey must be a non-empty string or null.',
    },
  }
}

export function readDesktopPrefs(
  userDataDir: string,
  options?: { readonly onInvalidHotkey?: (raw: unknown, reason: string) => void },
): DesktopPrefs {
  const filePath = getDesktopPrefsPath(userDataDir)
  if (!existsSync(filePath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const extracted = extractValidatedDesktopPrefsFromObject(parsed as Record<string, unknown>)
    if (extracted.invalidHotkey) {
      options?.onInvalidHotkey?.(extracted.invalidHotkey.raw, extracted.invalidHotkey.reason)
    }
    return extracted.prefs
  } catch {
    return {}
  }
}

export function writeDesktopPrefsAtomic(
  userDataDir: string,
  prefs: DesktopPrefs,
  options: AtomicFileWriteOptions = {},
): void {
  const filePath = getDesktopPrefsPath(userDataDir)
  writeUtf8AtomicWithRetry(filePath, JSON.stringify(prefs, null, 2), {
    mode: 0o600,
    ...options,
  })
}

/** Each preference owner updates only its own field. Re-read synchronously to avoid stale snapshots. */
export function patchDesktopPrefs(userDataDir: string, patch: DesktopPrefs): void {
  writeDesktopPrefsAtomic(userDataDir, { ...readDesktopPrefs(userDataDir), ...patch })
}

export function resolveInitialDesktopHotkey(input: {
  readonly hotkeyFlag?: string
  readonly disableHotkey: boolean
  readonly persistedPrefs: DesktopPrefs
  readonly defaultHotkey?: string | null
  readonly onInvalidHotkey?: (source: 'flag' | 'prefs', raw: string, reason: string) => void
}): { readonly hotkey: string | null; readonly overriddenByFlag: boolean } {
  const defaultHotkey = input.defaultHotkey === undefined ? DEFAULT_DESKTOP_HOTKEY : input.defaultHotkey
  if (input.disableHotkey) {
    return { hotkey: null, overriddenByFlag: true }
  }
  if (input.hotkeyFlag !== undefined) {
    const trimmed = input.hotkeyFlag.trim()
    if (trimmed.length === 0) {
      return { hotkey: null, overriddenByFlag: true }
    }
    const validated = normalizeAndValidateAccelerator(trimmed)
    if (validated.ok) {
      return { hotkey: validated.accelerator, overriddenByFlag: true }
    }
    input.onInvalidHotkey?.('flag', trimmed, validated.error)
  }
  if (input.persistedPrefs.globalHotkey !== undefined) {
    if (input.persistedPrefs.globalHotkey === null) {
      return { hotkey: null, overriddenByFlag: false }
    }
    const validated = normalizeAndValidateAccelerator(input.persistedPrefs.globalHotkey)
    if (validated.ok) {
      return { hotkey: validated.accelerator, overriddenByFlag: false }
    }
    input.onInvalidHotkey?.('prefs', input.persistedPrefs.globalHotkey, validated.error)
  }
  return { hotkey: defaultHotkey, overriddenByFlag: false }
}

export interface CreateDesktopHotkeyManagerOptions {
  readonly userDataDir: string
  readonly hotkeyFlag?: string
  readonly disableHotkey: boolean
  readonly defaultHotkey?: string | null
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
  const defaultHotkey = options.defaultHotkey === undefined ? DEFAULT_DESKTOP_HOTKEY : options.defaultHotkey
  const platform = options.platform ?? process.platform
  const writePrefs = options.writePrefs ?? patchDesktopPrefs
  const persisted = readDesktopPrefs(options.userDataDir, {
    onInvalidHotkey: (raw, reason) => {
      options.warn?.(
        `[apsis-desktop] Ignoring invalid persisted globalHotkey (${JSON.stringify(raw)}): ${reason} Falling back to default hotkey.`,
      )
    },
  })
  const initial = resolveInitialDesktopHotkey({
    ...(options.hotkeyFlag !== undefined ? { hotkeyFlag: options.hotkeyFlag } : {}),
    disableHotkey: options.disableHotkey,
    persistedPrefs: persisted,
    defaultHotkey,
    onInvalidHotkey: (source, raw, reason) => {
      options.warn?.(
        `[apsis-desktop] Ignoring invalid globalHotkey from ${source} (${JSON.stringify(raw)}): ${reason}`,
      )
    },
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

  const tryRegister = (
    accelerator: string,
  ): { readonly ok: boolean; readonly error?: string; readonly errorCode?: DesktopBridgeErrorCode } => {
    try {
      const ok = Boolean(options.shortcutRegistrar.register(accelerator, options.onTrigger))
      if (!ok) {
        return {
          ok: false,
          error: `Global shortcut "${accelerator}" is already in use or rejected by OS.`,
          errorCode: 'HOTKEY_CONFLICT',
        }
      }
      return { ok: true }
    } catch (err) {
      return {
        ok: false,
        error: `Global shortcut "${accelerator}" registration failed: ${err instanceof Error ? err.message : String(err)}`,
        errorCode: 'HOTKEY_REGISTER_FAILED',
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
        return { ok: false, ...getState(), error: validated.error, errorCode: 'HOTKEY_INVALID' }
      }
      target = validated.accelerator
    } else {
      return {
        ok: false,
        ...getState(),
        error: 'Global hotkey must be a non-empty string or null.',
        errorCode: 'HOTKEY_INVALID',
      }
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
          errorCode: 'PREFS_SAVE_FAILED',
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
          errorCode: 'PREFS_SAVE_FAILED',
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
        errorCode: attempt.errorCode ?? 'HOTKEY_REGISTER_FAILED',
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
        errorCode: 'PREFS_SAVE_FAILED',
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
        errorCode: 'DIALOG_ALREADY_OPEN',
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
        errorCode: 'DIALOG_FAILED',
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
        errorCode: 'UNTRUSTED_SENDER',
      }
    }
    if (options.isWindowAvailable && !options.isWindowAvailable()) {
      return {
        ok: false,
        canceled: true,
        path: null,
        error: 'Main window is not available.',
        errorCode: 'WINDOW_UNAVAILABLE',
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
        errorCode: 'DIALOG_ALREADY_OPEN',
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
        errorCode: 'DIALOG_FAILED',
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
        errorCode: 'UNTRUSTED_SENDER',
      }
    }
    if (options.isWindowAvailable && !options.isWindowAvailable()) {
      return {
        ok: false,
        canceled: true,
        path: null,
        error: 'Main window is not available.',
        errorCode: 'WINDOW_UNAVAILABLE',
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
):
  | { readonly ok: true; readonly options: DesktopSaveTextFileOptions }
  | { readonly ok: false; readonly error: string; readonly errorCode: DesktopBridgeErrorCode } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Save options must be an object.', errorCode: 'INVALID_OPTIONS' }
  }
  const rec = raw as Record<string, unknown>
  if (typeof rec.content !== 'string') {
    return { ok: false, error: 'File content must be a string.', errorCode: 'INVALID_CONTENT' }
  }
  if (Buffer.byteLength(rec.content, 'utf8') > MAX_SAVE_TEXT_FILE_BYTES) {
    return { ok: false, error: 'File content exceeds size limit.', errorCode: 'CONTENT_TOO_LARGE' }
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

export function writeTextFileAtomic(
  filePath: string,
  content: string,
  options: AtomicFileWriteOptions = {},
): void {
  writeUtf8AtomicWithRetry(filePath, content, options)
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
        errorCode: 'UNTRUSTED_SENDER',
      }
    }
    if (options.isWindowAvailable && !options.isWindowAvailable()) {
      return {
        ok: false,
        canceled: true,
        path: null,
        error: 'Main window is not available.',
        errorCode: 'WINDOW_UNAVAILABLE',
      }
    }
    if (inFlight) {
      return {
        ok: false,
        canceled: true,
        path: null,
        error: 'Save dialog is already open.',
        errorCode: 'DIALOG_ALREADY_OPEN',
      }
    }

    const parsed = normalizeSaveTextFileOptions(rawOptions)
    if (!parsed.ok) {
      return {
        ok: false,
        canceled: true,
        path: null,
        error: parsed.error,
        errorCode: parsed.errorCode,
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
        errorCode: 'SAVE_FAILED',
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
      return { ok: false, error: 'Untrusted sender', errorCode: 'UNTRUSTED_SENDER' }
    }
    if (typeof rawText !== 'string') {
      return { ok: false, error: 'Clipboard text must be a string.', errorCode: 'INVALID_CONTENT' }
    }
    if (Buffer.byteLength(rawText, 'utf8') > MAX_CLIPBOARD_WRITE_BYTES) {
      return { ok: false, error: 'Clipboard text exceeds size limit.', errorCode: 'CONTENT_TOO_LARGE' }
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
        errorCode: 'CLIPBOARD_FAILED',
      }
    }
  }
}

export type DesktopRunMode = 'prod' | 'dev' | 'clean' | 'custom'
export type DesktopZoomAction = 'in' | 'out' | 'reset'

export interface DesktopFlags {
  readonly mode: DesktopRunMode
  readonly home?: string
  readonly port?: number
  readonly userDataDir?: string
  readonly hotkeyFlag?: string
  readonly disableHotkey: boolean
  readonly quitOnClose: boolean
  readonly smoke: boolean
}

export function isDesktopRunMode(value: unknown): value is DesktopRunMode {
  return value === 'prod' || value === 'dev' || value === 'clean' || value === 'custom'
}

/**
 * Extract CLI arguments from `process.argv` cleanly across packaged (`app.isPackaged === true`,
 * where `argv[1]` is already the first user flag) and unpackaged Electron launches
 * (`electron ./lib/main.js ...`, where `argv[2]` is the first user flag).
 */
export function extractDesktopCliArgv(
  argv: readonly string[],
  isPackaged: boolean,
): readonly string[] {
  return isPackaged ? argv.slice(1) : argv.slice(2)
}

const MAX_DESKTOP_DANGLING_SYMLINK_HOPS = 40

function stripDesktopNativeExtendedPrefix(nativePath: string): string {
  if (/^\\\\\?\\UNC\\/i.test(nativePath)) {
    return `\\\\${nativePath.slice(8)}`
  }
  if (/^\\\\\?\\[a-zA-Z]:\\/.test(nativePath)) {
    return nativePath.slice(4)
  }
  return nativePath
}

function realpathDesktopNative(targetPath: string): string {
  const raw =
    typeof realpathSync.native === 'function' ? realpathSync.native(targetPath) : realpathSync(targetPath)
  return stripDesktopNativeExtendedPrefix(raw)
}

/**
 * Resolve a filesystem path to its canonical physical location by walking up to the nearest
 * existing ancestor (handling symlinks, Windows junctions, 8.3 short names, and dangling symlinks).
 */
export function resolveCanonicalDesktopPath(targetPath: string): string {
  let current = resolve(targetPath)
  const tailSegments: string[] = []
  let symlinkHops = 0

  while (true) {
    try {
      const real = realpathDesktopNative(current)
      return tailSegments.length > 0 ? join(real, ...tailSegments.reverse()) : real
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return tailSegments.length > 0 ? join(current, ...tailSegments.reverse()) : current
      }

      if (symlinkHops < MAX_DESKTOP_DANGLING_SYMLINK_HOPS) {
        try {
          if (lstatSync(current).isSymbolicLink()) {
            const linkTarget = readlinkSync(current)
            current = resolve(dirname(current), linkTarget)
            symlinkHops += 1
            continue
          }
        } catch {
          // Not a readable symlink; walk upward.
        }
      }

      const parent = dirname(current)
      if (parent === current) {
        return tailSegments.length > 0 ? join(current, ...tailSegments.reverse()) : current
      }
      tailSegments.push(basename(current))
      current = parent
    }
  }
}

function normalizeDesktopComparisonPath(
  resolvedPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const stripped = resolvedPath.replace(/[\\/]+$/, '')
  return platform === 'win32' || platform === 'darwin' ? stripped.toLowerCase() : stripped
}

function normalizeCanonicalDesktopPath(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return normalizeDesktopComparisonPath(resolveCanonicalDesktopPath(targetPath), platform)
}

function isSameOrSubpathDesktop(candidate: string, base: string, sep: string): boolean {
  return candidate === base || candidate.startsWith(`${base}${sep}`)
}

/**
 * Guardrail: strictly forbid Desktop `userData` overrides (`--user-data-dir`, `APSIS_USER_DATA_DIR`,
 * or derived paths) from targeting the user's personal upstream `~/.dsh` directory or any descendant
 * (checking both logical resolved paths and ancestor-canonicalized physical paths).
 */
export function assertDesktopPathNotUpstreamDshHome(
  candidatePath: string,
  userHomeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): void {
  const upstreamDshHome = join(userHomeDir, '.dsh')
  const logicalCandidate = normalizeDesktopComparisonPath(resolve(candidatePath), platform)
  const logicalUpstream = normalizeDesktopComparisonPath(resolve(upstreamDshHome), platform)
  const canonicalCandidate = normalizeCanonicalDesktopPath(candidatePath, platform)
  const canonicalUpstream = normalizeCanonicalDesktopPath(upstreamDshHome, platform)
  const sep = platform === 'win32' ? '\\' : '/'
  if (
    isSameOrSubpathDesktop(logicalCandidate, logicalUpstream, sep) ||
    isSameOrSubpathDesktop(canonicalCandidate, canonicalUpstream, sep) ||
    isSameOrSubpathDesktop(canonicalCandidate, logicalUpstream, sep)
  ) {
    throw new Error(
      `[apsis-desktop] Refusing to use "${candidatePath}" as Desktop userData directory: upstream personal "~/.dsh" is strictly off-limits.`,
    )
  }
}

function resolveCanonicalHomeAliasMode(
  customHome: string,
  userHomeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): 'prod' | 'dev' | null {
  const canonicalCandidate = normalizeCanonicalDesktopPath(customHome, platform)
  if (canonicalCandidate === normalizeCanonicalDesktopPath(join(userHomeDir, '.apsis'), platform)) {
    return 'prod'
  }
  if (canonicalCandidate === normalizeCanonicalDesktopPath(join(userHomeDir, '.apsis-dev'), platform)) {
    return 'dev'
  }
  return null
}

function parseDesktopFlagValue(
  argv: readonly string[],
  index: number,
  flagName: string,
): { readonly matched: false } | { readonly matched: true; readonly value: string | undefined; readonly nextIndex: number } {
  const arg = argv[index]!
  if (arg === flagName) {
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) {
      return { matched: true, value: undefined, nextIndex: index }
    }
    return { matched: true, value: next, nextIndex: index + 1 }
  }
  const eqPrefix = `${flagName}=`
  if (arg.startsWith(eqPrefix)) {
    return { matched: true, value: arg.slice(eqPrefix.length), nextIndex: index }
  }
  return { matched: false }
}

/**
 * Parse Desktop CLI flags with automatic packaged-mode detection:
 * - Supports both `--flag value` and `--flag=value` for `--mode`, `--home`, `--port`, `--user-data-dir`, and `--hotkey`.
 * - Rejects missing or invalid isolation arguments instead of silently falling back to `prod`.
 * - When `--mode` is omitted, packaged builds default to `'prod'` and unpackaged builds default to `'dev'`.
 */
export function parseDesktopFlags(
  argv: readonly string[],
  options?: { readonly isPackaged?: boolean },
): DesktopFlags {
  let mode: DesktopRunMode = options?.isPackaged === true ? 'prod' : 'dev'
  let home: string | undefined
  let port: number | undefined
  let userDataDir: string | undefined
  let hotkeyFlag: string | undefined
  let disableHotkey = false
  let quitOnClose = false
  let smoke = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') {
      break
    }

    const modeMatch = parseDesktopFlagValue(argv, i, '--mode')
    if (modeMatch.matched) {
      i = modeMatch.nextIndex
      if (!isDesktopRunMode(modeMatch.value)) {
        throw new Error(
          `[apsis-desktop] Invalid --mode "${String(modeMatch.value ?? '')}". Expected "prod", "dev", "clean", or "custom".`,
        )
      }
      mode = modeMatch.value
      continue
    }

    const homeMatch = parseDesktopFlagValue(argv, i, '--home')
    if (homeMatch.matched) {
      i = homeMatch.nextIndex
      const trimmed = typeof homeMatch.value === 'string' ? homeMatch.value.trim() : ''
      if (trimmed.length === 0) {
        throw new Error('[apsis-desktop] Missing value for --home.')
      }
      home = trimmed
      continue
    }

    const portMatch = parseDesktopFlagValue(argv, i, '--port')
    if (portMatch.matched) {
      i = portMatch.nextIndex
      const rawPort = typeof portMatch.value === 'string' ? portMatch.value.trim() : ''
      const parsed = /^\d+$/.test(rawPort) ? Number.parseInt(rawPort, 10) : Number.NaN
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`[apsis-desktop] Invalid --port "${String(portMatch.value ?? '')}".`)
      }
      port = parsed
      continue
    }

    const userDataMatch = parseDesktopFlagValue(argv, i, '--user-data-dir')
    if (userDataMatch.matched) {
      i = userDataMatch.nextIndex
      const trimmed = typeof userDataMatch.value === 'string' ? userDataMatch.value.trim() : ''
      if (trimmed.length === 0) {
        throw new Error('[apsis-desktop] Missing value for --user-data-dir.')
      }
      userDataDir = resolve(trimmed)
      continue
    }

    const hotkeyMatch = parseDesktopFlagValue(argv, i, '--hotkey')
    if (hotkeyMatch.matched) {
      i = hotkeyMatch.nextIndex
      const trimmed = typeof hotkeyMatch.value === 'string' ? hotkeyMatch.value.trim() : ''
      if (trimmed.length === 0) {
        throw new Error('[apsis-desktop] Missing value for --hotkey (use --no-hotkey to disable).')
      }
      const validated = normalizeAndValidateAccelerator(trimmed)
      if (!validated.ok) {
        throw new Error(`[apsis-desktop] Invalid --hotkey "${trimmed}": ${validated.error}`)
      }
      hotkeyFlag = validated.accelerator
      continue
    }

    if (arg === '--no-hotkey') {
      disableHotkey = true
    } else if (arg === '--quit-on-close') {
      quitOnClose = true
    } else if (arg === '--smoke') {
      smoke = true
    } else if (
      arg.startsWith('--no-hotkey=') ||
      arg.startsWith('--quit-on-close=') ||
      arg.startsWith('--smoke=')
    ) {
      const flagName = arg.slice(0, arg.indexOf('='))
      throw new Error(`[apsis-desktop] Flag "${flagName}" does not accept a value.`)
    }
  }

  if (mode === 'custom' && (home === undefined || home.trim().length === 0)) {
    throw new Error('[apsis-desktop] --home must be provided when --mode is "custom".')
  }

  return { mode, home, port, userDataDir, hotkeyFlag, disableHotkey, quitOnClose, smoke }
}

function hashCustomHomeTag(
  customHome: string,
  platform: NodeJS.Platform = process.platform,
  length = 12,
): string {
  const canonical = normalizeCanonicalDesktopPath(customHome, platform)
  return createHash('sha256').update(canonical).digest('hex').slice(0, length)
}

/**
 * Resolve a mode-isolated Windows AppUserModelId so `prod`, `dev`, `clean`, and `custom`
 * instances maintain separate taskbar grouping, jump lists, and OS notification identities.
 * Custom homes canonicalizing to `~/.apsis` or `~/.apsis-dev` share the corresponding identity,
 * and symlink/junction aliases hash to the same canonical physical target.
 */
export function resolveDesktopAppUserModelId(
  mode: DesktopRunMode,
  customHome?: string,
  platform: NodeJS.Platform = process.platform,
  userHomeDir: string = homedir(),
): string {
  switch (mode) {
    case 'prod':
      return DESKTOP_APP_USER_MODEL_ID
    case 'dev':
      return DESKTOP_DEV_APP_USER_MODEL_ID
    case 'clean':
      return DESKTOP_CLEAN_APP_USER_MODEL_ID
    case 'custom': {
      const trimmed = typeof customHome === 'string' ? customHome.trim() : ''
      if (trimmed.length > 0) {
        const aliasMode = resolveCanonicalHomeAliasMode(trimmed, userHomeDir, platform)
        if (aliasMode === 'prod') return DESKTOP_APP_USER_MODEL_ID
        if (aliasMode === 'dev') return DESKTOP_DEV_APP_USER_MODEL_ID
        return `${DESKTOP_CUSTOM_APP_USER_MODEL_ID}.${hashCustomHomeTag(trimmed, platform, 8)}`
      }
      return DESKTOP_CUSTOM_APP_USER_MODEL_ID
    }
  }
}

/**
 * Resolve the mode-specific default global summon hotkey so concurrent modes never collide:
 * - `prod`: `Alt+Shift+S`
 * - `dev` / `custom`: `Alt+Shift+D`
 * - `clean`: `null` (unbound by default so clean sandboxes never steal `dev`'s hotkey; explicit `--hotkey` still honored)
 */
export function resolveDefaultDesktopHotkey(mode: DesktopRunMode): string | null {
  switch (mode) {
    case 'prod':
      return DEFAULT_DESKTOP_HOTKEY
    case 'clean':
      return null
    case 'dev':
    case 'custom':
      return DEFAULT_DESKTOP_DEV_HOTKEY
  }
}

/**
 * Resolve the optional `--port` argument passed to the managed Host worker:
 * - Explicit `--port` always wins.
 * - `smoke`, `clean`, and `custom` force ephemeral port `0` to prevent collisions.
 * - `prod` and `dev` return `undefined` so `@apsis-ai/host` resolves its own isolated default
 *   (`3181` with busy fallback for `prod`, fixed `3180` for `dev`).
 */
export function resolveDesktopHostPort(input: {
  readonly mode: DesktopRunMode
  readonly explicitPort?: number
  readonly smoke: boolean
}): number | undefined {
  if (input.explicitPort !== undefined) {
    return input.explicitPort
  }
  if (input.smoke || input.mode === 'clean' || input.mode === 'custom') {
    return 0
  }
  return undefined
}

export function resolveDesktopModeDisplaySuffix(mode: DesktopRunMode): string {
  switch (mode) {
    case 'prod':
      return ''
    case 'dev':
      return ' (Dev)'
    case 'clean':
      return ' (Clean)'
    case 'custom':
      return ' (Custom)'
  }
}

/**
 * Resolve the locale-aware main window title matching the OS tray tooltip (`D1-12`):
 * Chinese locales use `Apsis · 星回`, English/other locales use `Apsis`.
 */
export function resolveDesktopWindowTitle(locale: string, mode: DesktopRunMode): string {
  const baseTitle = locale.trim().toLowerCase().startsWith('zh') ? 'Apsis · 星回' : 'Apsis'
  return `${baseTitle}${resolveDesktopModeDisplaySuffix(mode)}`
}

export interface ResolveDesktopUserDataTargetInput {
  readonly mode: DesktopRunMode
  readonly smoke: boolean
  readonly explicitUserDataDir?: string | undefined
  readonly customHome?: string | undefined
  readonly appDataDir: string
  readonly appName?: string
  readonly tempRootDir?: string
  readonly userHomeDir?: string
  readonly platform?: NodeJS.Platform
  readonly createEphemeralDir?: (prefix: string) => string
}

export interface DesktopUserDataTarget {
  readonly userDataDir: string
  readonly source: 'explicit' | 'apsis' | 'ephemeral'
  readonly isEphemeral: boolean
  readonly shouldMigrateLegacyPrefs: boolean
}

/**
 * Resolve an isolated `userData` directory per Apsis Desktop mode BEFORE
 * `app.requestSingleInstanceLock()` so `prod`, `dev`, `clean`, and `custom`
 * run simultaneously with zero lock, cache, localStorage, or prefs collision:
 * - `prod`: `appData/Apsis` (eligible for one-time legacy `Electron/desktop-prefs.json` migration)
 * - `dev`: `appData/Apsis-Dev`
 * - `clean` (or `--smoke`): ephemeral temp directory
 * - `custom`: canonical physical `customHome` matching `~/.apsis` / `~/.apsis-dev` shares the
 *   corresponding `Apsis` / `Apsis-Dev` single-instance lock; other targets resolve to
 *   `appData/Apsis-Custom-<canonicalHash12>` so real paths and junctions/symlinks share one lock.
 */
export function resolveDesktopUserDataTarget(
  input: ResolveDesktopUserDataTargetInput,
): DesktopUserDataTarget {
  const platform = input.platform ?? process.platform
  const userHomeDir = input.userHomeDir ?? homedir()

  const explicitTrimmed =
    typeof input.explicitUserDataDir === 'string' ? input.explicitUserDataDir.trim() : ''
  if (explicitTrimmed.length > 0) {
    const resolvedExplicit = resolve(explicitTrimmed)
    assertDesktopPathNotUpstreamDshHome(resolvedExplicit, userHomeDir, platform)
    return {
      userDataDir: resolvedExplicit,
      source: 'explicit',
      isEphemeral: false,
      shouldMigrateLegacyPrefs: false,
    }
  }

  if (input.mode === 'clean' || input.smoke) {
    const prefix = join(input.tempRootDir ?? tmpdir(), EPHEMERAL_USER_DATA_DIR_PREFIX)
    const ephemeralDir = input.createEphemeralDir
      ? input.createEphemeralDir(prefix)
      : mkdtempSync(prefix)
    const resolvedEphemeral = resolve(ephemeralDir)
    assertDesktopPathNotUpstreamDshHome(resolvedEphemeral, userHomeDir, platform)
    return {
      userDataDir: resolvedEphemeral,
      source: 'ephemeral',
      isEphemeral: true,
      shouldMigrateLegacyPrefs: false,
    }
  }

  const appName = input.appName?.trim() || DESKTOP_APP_NAME
  const devDirName =
    appName === DESKTOP_APP_NAME ? DESKTOP_DEV_USER_DATA_DIR_NAME : `${appName}-Dev`
  const customPrefix =
    appName === DESKTOP_APP_NAME ? DESKTOP_CUSTOM_USER_DATA_DIR_PREFIX : `${appName}-Custom`
  const customHomeTrimmed = typeof input.customHome === 'string' ? input.customHome.trim() : ''

  // Partition `userData` by canonical physical data directory (E01):
  // Whenever `prod`, `dev`, or `custom` supplies an explicit `--home` differing from the
  // canonical default `~/.apsis` / `~/.apsis-dev`, derive a distinct hash-partitioned userData
  // directory so two `--home` directories never share Chromium `localStorage` drafts.
  if (customHomeTrimmed.length > 0) {
    assertDesktopPathNotUpstreamDshHome(customHomeTrimmed, userHomeDir, platform)
    const aliasMode = resolveCanonicalHomeAliasMode(customHomeTrimmed, userHomeDir, platform)
    if (aliasMode === 'prod') {
      const prodDir = resolve(input.appDataDir, appName)
      assertDesktopPathNotUpstreamDshHome(prodDir, userHomeDir, platform)
      return {
        userDataDir: prodDir,
        source: 'apsis',
        isEphemeral: false,
        shouldMigrateLegacyPrefs: input.mode === 'prod',
      }
    }
    if (aliasMode === 'dev') {
      const devDir = resolve(input.appDataDir, devDirName)
      assertDesktopPathNotUpstreamDshHome(devDir, userHomeDir, platform)
      return {
        userDataDir: devDir,
        source: 'apsis',
        isEphemeral: false,
        shouldMigrateLegacyPrefs: false,
      }
    }
    const partitionedDir = resolve(
      input.appDataDir,
      `${customPrefix}-${hashCustomHomeTag(customHomeTrimmed, platform, 12)}`,
    )
    assertDesktopPathNotUpstreamDshHome(partitionedDir, userHomeDir, platform)
    return {
      userDataDir: partitionedDir,
      source: 'apsis',
      isEphemeral: false,
      shouldMigrateLegacyPrefs: false,
    }
  }

  if (input.mode === 'prod') {
    const prodDir = resolve(input.appDataDir, appName)
    assertDesktopPathNotUpstreamDshHome(prodDir, userHomeDir, platform)
    return {
      userDataDir: prodDir,
      source: 'apsis',
      isEphemeral: false,
      shouldMigrateLegacyPrefs: true,
    }
  }

  if (input.mode === 'dev') {
    const devDir = resolve(input.appDataDir, devDirName)
    assertDesktopPathNotUpstreamDshHome(devDir, userHomeDir, platform)
    return {
      userDataDir: devDir,
      source: 'apsis',
      isEphemeral: false,
      shouldMigrateLegacyPrefs: false,
    }
  }

  const customDir = resolve(input.appDataDir, customPrefix)
  assertDesktopPathNotUpstreamDshHome(customDir, userHomeDir, platform)
  return {
    userDataDir: customDir,
    source: 'apsis',
    isEphemeral: false,
    shouldMigrateLegacyPrefs: false,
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

  const extracted = extractValidatedDesktopPrefsFromObject(parsed as Record<string, unknown>)
  if (extracted.invalidHotkey) {
    return { migrated: false, reason: 'invalid-legacy-prefs', sourcePath, targetPath }
  }
  const sanitizedPrefs = extracted.prefs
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

export type DesktopAccountAuthMessage =
  | {
      readonly type: typeof DESKTOP_ACCOUNT_AUTH_OPEN_IPC_TYPE
      readonly attemptId: string
      readonly authorizeUrl: string
    }
  | {
      readonly type: typeof DESKTOP_ACCOUNT_AUTH_FOCUS_IPC_TYPE
      readonly attemptId: string
      readonly phase: 'succeeded' | 'failed' | 'expired'
    }

const MAX_ACCOUNT_AUTH_URL_LENGTH = 2048
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Allow only `http:` or `https:` URLs to be forwarded to `shell.openExternal(...)`,
 * blocking `about:blank`, `javascript:`, `file:`, and malformed schemes.
 */
export function isSafeExternalBrowserUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_ACCOUNT_AUTH_URL_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    return false
  }
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

/**
 * Validate a Host-to-Desktop IPC message for DeepSeek official account OAuth browser
 * launch and window refocus. Restricts `authorizeUrl` strictly to HTTPS (or loopback HTTP
 * for local development mocks) with the fixed `/dsh/authorize` path and no credentials/fragment.
 */
export function normalizeDesktopAccountAuthMessage(raw: unknown): DesktopAccountAuthMessage | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const attemptId = sanitizeBoundedNotificationText(record.attemptId, MAX_DESKTOP_NOTIFICATION_ID_LENGTH)
  if (attemptId.length === 0) return null

  if (record.type === DESKTOP_ACCOUNT_AUTH_OPEN_IPC_TYPE) {
    if (typeof record.authorizeUrl !== 'string') return null
    const trimmedUrl = record.authorizeUrl.trim()
    if (
      trimmedUrl.length === 0 ||
      trimmedUrl.length > MAX_ACCOUNT_AUTH_URL_LENGTH ||
      CONTROL_CHAR_RE.test(trimmedUrl)
    ) {
      return null
    }
    let parsed: URL
    try {
      parsed = new URL(trimmedUrl)
    } catch {
      return null
    }
    const isAllowedScheme =
      parsed.protocol === 'https:' ||
      (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname))
    if (
      !isAllowedScheme ||
      parsed.pathname !== '/dsh/authorize' ||
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.hash.length > 0
    ) {
      return null
    }
    return {
      type: DESKTOP_ACCOUNT_AUTH_OPEN_IPC_TYPE,
      attemptId,
      authorizeUrl: parsed.href,
    }
  }

  if (record.type === DESKTOP_ACCOUNT_AUTH_FOCUS_IPC_TYPE) {
    if (record.phase !== 'succeeded' && record.phase !== 'failed' && record.phase !== 'expired') {
      return null
    }
    return {
      type: DESKTOP_ACCOUNT_AUTH_FOCUS_IPC_TYPE,
      attemptId,
      phase: record.phase,
    }
  }

  return null
}

/**
 * Append the effective Desktop color scheme (`theme=dark|light`) to a validated
 * DeepSeek Platform authorization URL before opening it in the system browser.
 */
export function buildDesktopPlatformLoginUrl(
  authorizeUrl: string,
  shouldUseDarkColors: boolean,
): string {
  const url = new URL(authorizeUrl)
  url.searchParams.set('theme', shouldUseDarkColors ? 'dark' : 'light')
  return url.href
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

export interface DesktopWindowOpenDecision {
  readonly action: 'deny'
  readonly openExternalUrl?: string
}

/**
 * Evaluate `webContents.setWindowOpenHandler` strictly (`D1-02`):
 * NEVER returns bare `{ action: 'allow' }` (which would spawn an unguarded child
 * BrowserWindow inheriting `preload.cjs`). Cross-origin safe HTTP(S) URLs are forwarded
 * to the system browser while denying Electron popup creation; same-origin and unsafe/malformed
 * URLs are cleanly denied.
 */
export function evaluateDesktopWindowOpen(
  rawUrl: string,
  hostOrigin: string,
): DesktopWindowOpenDecision {
  try {
    if (new URL(rawUrl).origin !== hostOrigin) {
      if (isSafeExternalBrowserUrl(rawUrl)) {
        return { action: 'deny', openExternalUrl: rawUrl }
      }
      return { action: 'deny' }
    }
  } catch {
    return { action: 'deny' }
  }
  return { action: 'deny' }
}

export interface DesktopWillNavigateDecision {
  readonly allow: boolean
  readonly openExternalUrl?: string
}

/** Evaluate top-level `will-navigate`: allow only exact `hostOrigin`; open safe external HTTP(S) in OS browser. */
export function evaluateDesktopWillNavigate(
  rawUrl: string,
  hostOrigin: string,
): DesktopWillNavigateDecision {
  try {
    if (new URL(rawUrl).origin === hostOrigin) {
      return { allow: true }
    }
    if (isSafeExternalBrowserUrl(rawUrl)) {
      return { allow: false, openExternalUrl: rawUrl }
    }
  } catch {
    // Malformed URL blocked
  }
  return { allow: false }
}

/** Evaluate child-frame `will-frame-navigate`: allow `about:srcdoc`, `about:blank`, or exact `hostOrigin`. */
export function evaluateDesktopWillFrameNavigate(
  rawUrl: string,
  isMainFrame: boolean,
  hostOrigin: string,
): boolean {
  if (isMainFrame) return true
  if (rawUrl === 'about:srcdoc' || rawUrl === 'about:blank') return true
  try {
    return new URL(rawUrl).origin === hostOrigin
  } catch {
    return false
  }
}

export interface GuardableWebContentsLike {
  setWindowOpenHandler(
    handler: (details: { readonly url: string }) => { readonly action: 'deny' },
  ): void
  on(
    event: 'will-navigate',
    listener: (event: { preventDefault(): void }, navigationUrl: string) => void,
  ): void
  on(
    event: 'will-frame-navigate',
    listener: (event: { preventDefault(): void; readonly isMainFrame: boolean; readonly url: string }) => void,
  ): void
}

const guardedWebContents = new WeakSet<object>()

/**
 * Idempotently attach navigation, child-frame, and window-open guards to any Electron `WebContents`
 * (`mainWindow.webContents` plus every `web-contents-created` child for defense in depth, `D1-02`).
 */
export function attachDesktopWebContentsGuards(
  contents: GuardableWebContentsLike,
  options: {
    readonly getHostOrigin: () => string
    readonly openExternal: (url: string) => void
  },
): boolean {
  if (guardedWebContents.has(contents)) return false
  guardedWebContents.add(contents)

  contents.setWindowOpenHandler(({ url }) => {
    const decision = evaluateDesktopWindowOpen(url, options.getHostOrigin())
    if (decision.openExternalUrl) {
      options.openExternal(decision.openExternalUrl)
    }
    return { action: 'deny' }
  })

  contents.on('will-navigate', (event, navigationUrl) => {
    const decision = evaluateDesktopWillNavigate(navigationUrl, options.getHostOrigin())
    if (!decision.allow) {
      event.preventDefault()
      if (decision.openExternalUrl) {
        options.openExternal(decision.openExternalUrl)
      }
    }
  })

  contents.on('will-frame-navigate', (event) => {
    if (!evaluateDesktopWillFrameNavigate(event.url, event.isMainFrame, options.getHostOrigin())) {
      event.preventDefault()
    }
  })

  return true
}

export interface ManagedHostWorkerLaunchPlan {
  readonly workerScriptPath: string
  readonly execArgs: readonly string[]
  readonly usesTsx: boolean
}

/**
 * Resolve how Desktop launches `@apsis-ai/host/ipc-worker` (`D1-07`):
 * 1. Prefer the compiled JavaScript artifact (`lib/ipc-worker.js`) run directly by system `node`
 *    with zero runtime dependency on `devDependencies` (`tsx`).
 * 2. Fall back to `--import <tsx> src/ipc-worker.ts` ONLY in unbuilt source checkouts when the
 *    compiled worker file does not exist yet.
 */
export function resolveManagedHostWorkerLaunch(options?: {
  /** Packaged workers must never fall back to workspace resolution. */
  readonly resourcesPath?: string
  readonly resolveModule?: (specifier: string) => string
  readonly exists?: (filePath: string) => boolean
}): ManagedHostWorkerLaunchPlan {
  if (options?.resourcesPath !== undefined) {
    const workerScriptPath = join(options.resourcesPath, 'app.asar', 'host', 'lib', 'ipc-worker.js')
    return { workerScriptPath, execArgs: [workerScriptPath], usesTsx: false }
  }
  const defaultRequire = createRequire(import.meta.url)
  const resolveModule = options?.resolveModule ?? ((id: string) => defaultRequire.resolve(id))
  const fileExists = options?.exists ?? existsSync

  let resolvedWorkerPath: string | undefined
  try {
    resolvedWorkerPath = resolveModule('@apsis-ai/host/ipc-worker')
  } catch {
    resolvedWorkerPath = undefined
  }

  if (resolvedWorkerPath && /\.(?:mjs|cjs|js)$/i.test(resolvedWorkerPath) && fileExists(resolvedWorkerPath)) {
    return {
      workerScriptPath: resolvedWorkerPath,
      execArgs: [resolvedWorkerPath],
      usesTsx: false,
    }
  }

  // Fallback for unbuilt source development trees
  let sourceWorkerPath =
    resolvedWorkerPath && /\.tsx?$/i.test(resolvedWorkerPath) && fileExists(resolvedWorkerPath)
      ? resolvedWorkerPath
      : undefined
  if (!sourceWorkerPath) {
    const hostPkgJson = resolveModule('@apsis-ai/host/package.json')
    const candidateSrc = join(dirname(hostPkgJson), 'src', 'ipc-worker.ts')
    if (fileExists(candidateSrc)) {
      sourceWorkerPath = candidateSrc
    }
  }

  if (!sourceWorkerPath) {
    throw new Error(
      `[apsis-desktop] Could not locate compiled "@apsis-ai/host/ipc-worker" (${String(resolvedWorkerPath ?? 'unresolved')}) or source fallback. Run "pnpm --filter @apsis-ai/host run build".`,
    )
  }

  const tsxLoaderUrl = pathToFileURL(resolveModule('tsx')).href
  return {
    workerScriptPath: sourceWorkerPath,
    execArgs: ['--import', tsxLoaderUrl, sourceWorkerPath],
    usesTsx: true,
  }
}

export interface ManagedHostChildLike {
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  readonly connected: boolean
  send(message: object, callback?: (error: Error | null) => void): boolean
  kill(signal?: NodeJS.Signals | number): boolean
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  off?(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
}

/**
 * Gracefully terminate a managed Host child process (`D1-05`):
 * - Immediately resolves when `exitCode !== null || signalCode !== null` (never misclassifies
 *   externally signal-killed processes as alive).
 * - Wraps `child.send({ type: 'shutdown' })` in `try/catch` + callback error check, falling back
 *   to `SIGTERM` on IPC pipe errors.
 * - Escalates to `SIGKILL` after `timeoutMs` and waits briefly for OS exit before resolving.
 */
export function shutdownManagedHostChild(
  child: ManagedHostChildLike,
  options?: {
    readonly timeoutMs?: number
    readonly postSigkillGraceMs?: number
  },
): Promise<void> {
  const timeoutMs = options?.timeoutMs ?? 4000
  const postSigkillGraceMs = options?.postSigkillGraceMs ?? 500

  return new Promise<void>((resolveShutdown) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveShutdown()
      return
    }

    let settled = false
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined
    let postKillTimer: ReturnType<typeof setTimeout> | undefined

    const finish = (): void => {
      if (settled) return
      settled = true
      if (forceKillTimer !== undefined) clearTimeout(forceKillTimer)
      if (postKillTimer !== undefined) clearTimeout(postKillTimer)
      child.off?.('exit', onExit)
      resolveShutdown()
    }

    const onExit = (): void => {
      finish()
    }

    const sendSigtermFallback = (): void => {
      if (settled || child.exitCode !== null || child.signalCode !== null) {
        finish()
        return
      }
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore ESRCH / already exited
      }
    }

    child.once('exit', onExit)

    forceKillTimer = setTimeout(() => {
      if (settled || child.exitCode !== null || child.signalCode !== null) {
        finish()
        return
      }
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore ESRCH / already exited
      }
      postKillTimer = setTimeout(finish, postSigkillGraceMs)
      postKillTimer.unref?.()
    }, timeoutMs)
    forceKillTimer.unref?.()

    if (child.connected) {
      try {
        const sent = child.send({ type: 'shutdown' }, (err) => {
          if (err) {
            sendSigtermFallback()
          }
        })
        if (sent === false) {
          sendSigtermFallback()
        }
      } catch {
        sendSigtermFallback()
      }
    } else {
      sendSigtermFallback()
    }
  })
}

export interface EphemeralUserDataOwnershipMarker {
  readonly app: typeof EPHEMERAL_USER_DATA_MARKER_APP
  readonly kind: typeof EPHEMERAL_USER_DATA_MARKER_KIND
  readonly version: typeof EPHEMERAL_USER_DATA_MARKER_VERSION
  readonly pid: number
}

export function writeEphemeralUserDataPidMarker(userDataDir: string, pid = process.pid): void {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return
  try {
    mkdirSync(userDataDir, { recursive: true })
    const payload: EphemeralUserDataOwnershipMarker = {
      app: EPHEMERAL_USER_DATA_MARKER_APP,
      kind: EPHEMERAL_USER_DATA_MARKER_KIND,
      version: EPHEMERAL_USER_DATA_MARKER_VERSION,
      pid,
    }
    writeFileSync(
      join(userDataDir, EPHEMERAL_USER_DATA_PID_MARKER),
      `${JSON.stringify(payload)}\n`,
      'utf8',
    )
  } catch {
    // Best-effort marker write
  }
}

/**
 * Parse and validate an Apsis desktop ephemeral userData ownership marker.
 * Returns `null` for any missing, malformed, or foreign marker so startup cleanup
 * never deletes unverified directories (`D1-05`).
 */
export function parseEphemeralUserDataOwnershipMarker(
  raw: string,
): EphemeralUserDataOwnershipMarker | null {
  try {
    const parsed: unknown = JSON.parse(raw.trim())
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    if (
      rec.app !== EPHEMERAL_USER_DATA_MARKER_APP ||
      rec.kind !== EPHEMERAL_USER_DATA_MARKER_KIND ||
      rec.version !== EPHEMERAL_USER_DATA_MARKER_VERSION
    ) {
      return null
    }
    const pid = rec.pid
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
      return null
    }
    return {
      app: EPHEMERAL_USER_DATA_MARKER_APP,
      kind: EPHEMERAL_USER_DATA_MARKER_KIND,
      version: EPHEMERAL_USER_DATA_MARKER_VERSION,
      pid,
    }
  } catch {
    return null
  }
}

export function removeEphemeralUserDataDir(
  userDataDir: string,
  options?: { readonly maxRetries?: number; readonly retryDelay?: number },
): boolean {
  try {
    rmSync(userDataDir, {
      recursive: true,
      force: true,
      maxRetries: options?.maxRetries ?? 6,
      retryDelay: options?.retryDelay ?? 40,
    })
    return !existsSync(userDataDir)
  } catch {
    return false
  }
}

function defaultIsDesktopPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code !== 'ESRCH'
  }
}

/**
 * Reclaim stale `apsis-desktop-clean-userdata-*` directories left behind by previous clean runs
 * (e.g., on Windows where Chromium releases LevelDB/Cache handles only after process exit, `D1-05`).
 *
 * Security / safety invariant: ONLY directories carrying a verifiable regular (non-symlink)
 * Apsis ownership marker whose recorded PID has exited are deleted. Live instances and any
 * unknown/unmarked directories sharing the prefix are ALWAYS preserved regardless of age.
 */
export function pruneStaleEphemeralUserDataDirs(options?: {
  readonly tempRootDir?: string
  readonly excludeDir?: string
  readonly isPidAlive?: (pid: number) => boolean
  readonly platform?: NodeJS.Platform
}): number {
  const tempRootDir = options?.tempRootDir ?? tmpdir()
  const platform = options?.platform ?? process.platform
  const excludeComparable = options?.excludeDir
    ? normalizeDesktopComparisonPath(resolve(options.excludeDir), platform)
    : undefined
  const checkPidAlive = options?.isPidAlive ?? defaultIsDesktopPidAlive

  let entries: string[]
  try {
    entries = readdirSync(tempRootDir)
  } catch {
    return 0
  }

  let removedCount = 0
  for (const name of entries) {
    if (!name.startsWith(EPHEMERAL_USER_DATA_DIR_PREFIX)) continue
    const candidateDir = resolve(tempRootDir, name)
    if (
      excludeComparable !== undefined &&
      normalizeDesktopComparisonPath(candidateDir, platform) === excludeComparable
    ) {
      continue
    }

    let st
    try {
      st = lstatSync(candidateDir)
    } catch {
      continue
    }
    if (!st.isDirectory() || st.isSymbolicLink()) continue

    const markerPath = join(candidateDir, EPHEMERAL_USER_DATA_PID_MARKER)
    let markerStat
    try {
      markerStat = lstatSync(markerPath)
    } catch {
      // Missing ownership marker: NEVER blind-delete unknown directories by age.
      continue
    }
    if (!markerStat.isFile() || markerStat.isSymbolicLink()) continue

    let marker: EphemeralUserDataOwnershipMarker | null = null
    try {
      marker = parseEphemeralUserDataOwnershipMarker(readFileSync(markerPath, 'utf8'))
    } catch {
      // Leave locked/unreadable markers untouched
      continue
    }
    if (!marker || checkPidAlive(marker.pid)) {
      continue
    }

    if (removeEphemeralUserDataDir(candidateDir, { maxRetries: 2, retryDelay: 20 })) {
      removedCount += 1
    }
  }
  return removedCount
}

export interface BoundedDedupeSet<T> {
  has(value: T): boolean
  add(value: T): void
  size(): number
  clear(): void
}

/** FIFO-bounded deduplication set preventing unbounded growth in long-lived desktop sessions (`D1-17`). */
export function createBoundedDedupeSet<T>(maxEntries = 128): BoundedDedupeSet<T> {
  const cap = Math.max(1, Math.floor(maxEntries))
  const entries = new Set<T>()
  return {
    has: (value) => entries.has(value),
    add(value) {
      if (entries.has(value)) {
        entries.delete(value)
      }
      while (entries.size >= cap) {
        const oldest = entries.values().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
      entries.add(value)
    },
    size: () => entries.size,
    clear: () => entries.clear(),
  }
}
