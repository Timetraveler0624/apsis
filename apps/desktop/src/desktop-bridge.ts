import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const DEFAULT_DESKTOP_HOTKEY = 'Alt+Shift+S'
export const DESKTOP_PREFS_FILENAME = 'desktop-prefs.json'

export const DESKTOP_HOTKEY_GET_CHANNEL = 'apsis:desktop:hotkey:get'
export const DESKTOP_HOTKEY_SET_CHANNEL = 'apsis:desktop:hotkey:set'
export const DESKTOP_HOTKEY_RESET_CHANNEL = 'apsis:desktop:hotkey:reset'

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

export function readDesktopPrefs(userDataDir: string): DesktopPrefs {
  const filePath = getDesktopPrefsPath(userDataDir)
  if (!existsSync(filePath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const obj = parsed as Record<string, unknown>
    if (obj.globalHotkey === null) {
      return { globalHotkey: null }
    }
    if (typeof obj.globalHotkey === 'string') {
      const trimmed = obj.globalHotkey.trim()
      return trimmed.length > 0 ? { globalHotkey: trimmed } : {}
    }
    return {}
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

/**
 * Create strict Electron permission check & request handlers that grant ONLY `'local-fonts'`
 * from the exact trusted local `hostOrigin` AND main `webContents` (and mainFrame when provided).
 * Never falls back to `webContents.getURL()` when the requesting origin is missing (`P2-8`).
 * All other permissions and origins are denied cleanly.
 */
export function createLocalFontsPermissionHandlers(options: {
  readonly getHostOrigin: () => string
  readonly getMainWebContents?: () => PermissionWebContentsLike | null
}) {
  const isAllowed = (
    webContents: PermissionWebContentsLike | null,
    permission: string,
    explicitOriginOrUrl: string | undefined,
    details?: PermissionCheckDetailsLike,
  ): boolean => {
    if (permission !== 'local-fonts') return false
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
