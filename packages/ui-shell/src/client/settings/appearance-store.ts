import {
  createContext,
  createElement,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import type { HostObservable, StorageLike } from '../shell/layout-store.js'
import { APSIS_THEME_ATTRIBUTE } from '../theme/theme-presenter.js'
import type {
  ApsisAppearanceState,
  ApsisAppearanceStore,
  ApsisAppearanceStoreOptions,
  ApsisFontPresetMeta,
  ApsisMonoFontId,
  ApsisSansFontId,
  ApsisThemeId,
  ApsisThemeMeta,
  ApsisTypographySettings,
  LocalFontsLoadResult,
  LocalFontsLoadStatus,
  QueryLocalFontsFn,
  StartupLandingMode,
} from './types.js'

// ---------------------------------------------------------------------------
// Storage keys, CSS override hooks & bounds
// ---------------------------------------------------------------------------

export const APSIS_THEME_STORAGE_KEY = 'apsis.ui-shell.theme.v1'
export const APSIS_TYPOGRAPHY_STORAGE_KEY = 'apsis.ui-shell.typography.v1'
export const APSIS_STARTUP_LANDING_STORAGE_KEY = 'apsis.ui-shell.startupLanding.v1'
export const APSIS_STARTUP_HANDLED_SESSION_KEY = 'apsis.ui-shell.startupHandled.v1'

export const FONT_SANS_OVERRIDE_VAR = '--apsis-font-sans-override'
export const FONT_MONO_OVERRIDE_VAR = '--apsis-font-mono-override'
export const BODY_FONT_SIZE_OVERRIDE_VAR = '--apsis-body-font-size-override'
export const CODE_FONT_SIZE_OVERRIDE_VAR = '--apsis-code-font-size-override'

export const DEFAULT_APSIS_THEME_ID: ApsisThemeId = 'nord'
export const DEFAULT_STARTUP_LANDING: StartupLandingMode = 'home'

export const BODY_FONT_SIZE_MIN = 12
export const BODY_FONT_SIZE_MAX = 22
export const DEFAULT_BODY_FONT_SIZE = 16

export const CODE_FONT_SIZE_MIN = 10
export const CODE_FONT_SIZE_MAX = 18
export const DEFAULT_CODE_FONT_SIZE = 13

// DSH `ui-theme` clamps `code` font size strictly to 10..16 and `text` to 10..22.
const DSH_TEXT_FONT_SIZE_MIN = 10
const DSH_TEXT_FONT_SIZE_MAX = 22
const DSH_CODE_FONT_SIZE_MIN = 10
const DSH_CODE_FONT_SIZE_MAX = 16

// ---------------------------------------------------------------------------
// 10 Apsis Themes Catalog (zero hex colors; swatches mount data-apsis-theme)
// ---------------------------------------------------------------------------

export const APSIS_THEME_CATALOG: readonly ApsisThemeMeta[] = Object.freeze([
  // Soft dusk group (6)
  Object.freeze({
    id: 'nord',
    group: 'soft',
    labelKey: 'settings.appearance.theme.nord.label',
    descKey: 'settings.appearance.theme.nord.desc',
  }),
  Object.freeze({
    id: 'neutral-gray',
    group: 'soft',
    labelKey: 'settings.appearance.theme.neutral-gray.label',
    descKey: 'settings.appearance.theme.neutral-gray.desc',
  }),
  Object.freeze({
    id: 'graphite',
    group: 'soft',
    labelKey: 'settings.appearance.theme.graphite.label',
    descKey: 'settings.appearance.theme.graphite.desc',
  }),
  Object.freeze({
    id: 'warm-charcoal',
    group: 'soft',
    labelKey: 'settings.appearance.theme.warm-charcoal.label',
    descKey: 'settings.appearance.theme.warm-charcoal.desc',
  }),
  Object.freeze({
    id: 'slate-teal',
    group: 'soft',
    labelKey: 'settings.appearance.theme.slate-teal.label',
    descKey: 'settings.appearance.theme.slate-teal.desc',
  }),
  Object.freeze({
    id: 'mist-violet',
    group: 'soft',
    labelKey: 'settings.appearance.theme.mist-violet.label',
    descKey: 'settings.appearance.theme.mist-violet.desc',
  }),
  // Deep night group (4)
  Object.freeze({
    id: 'night',
    group: 'deep',
    labelKey: 'settings.appearance.theme.night.label',
    descKey: 'settings.appearance.theme.night.desc',
  }),
  Object.freeze({
    id: 'blue-hour',
    group: 'deep',
    labelKey: 'settings.appearance.theme.blue-hour.label',
    descKey: 'settings.appearance.theme.blue-hour.desc',
  }),
  Object.freeze({
    id: 'misty-rain',
    group: 'deep',
    labelKey: 'settings.appearance.theme.misty-rain.label',
    descKey: 'settings.appearance.theme.misty-rain.desc',
  }),
  Object.freeze({
    id: 'ink-teal',
    group: 'deep',
    labelKey: 'settings.appearance.theme.ink-teal.label',
    descKey: 'settings.appearance.theme.ink-teal.desc',
  }),
])

const VALID_THEME_IDS = new Set<ApsisThemeId>(APSIS_THEME_CATALOG.map(item => item.id))

export function isApsisThemeId(value: unknown): value is ApsisThemeId {
  return typeof value === 'string' && VALID_THEME_IDS.has(value as ApsisThemeId)
}

// ---------------------------------------------------------------------------
// Curated Typography Presets (Bundled offline + Curated system + Custom)
// ---------------------------------------------------------------------------

export const DEFAULT_SANS_FALLBACK_STACK =
  '"Inter", "Noto Sans SC", "PingFang SC", "Microsoft YaHei UI", "Noto Sans CJK SC", sans-serif'

export const DEFAULT_MONO_FALLBACK_STACK =
  '"JetBrains Mono", "Cascadia Code", "SF Mono", Consolas, "Noto Sans SC", monospace'

export const APSIS_SANS_FONT_PRESETS: readonly ApsisFontPresetMeta<ApsisSansFontId>[] =
  Object.freeze([
    Object.freeze({
      id: 'noto-sans-sc',
      labelKey: 'settings.appearance.font.sans.noto-sans-sc',
      stack: DEFAULT_SANS_FALLBACK_STACK,
      bundled: true,
    }),
    Object.freeze({
      id: 'lxgw-wenkai',
      labelKey: 'settings.appearance.font.sans.lxgw-wenkai',
      stack: '"LXGW WenKai Screen", "LXGW WenKai", "Noto Sans SC", "Inter", serif',
      bundled: true,
    }),
    Object.freeze({
      id: 'inter',
      labelKey: 'settings.appearance.font.sans.inter',
      stack: '"Inter", "Noto Sans SC", "PingFang SC", "Microsoft YaHei UI", sans-serif',
      bundled: true,
    }),
    Object.freeze({
      id: 'yahei',
      labelKey: 'settings.appearance.font.sans.yahei',
      stack: '"Microsoft YaHei UI", "Microsoft YaHei", "Inter", "Noto Sans SC", sans-serif',
      bundled: false,
    }),
    Object.freeze({
      id: 'pingfang',
      labelKey: 'settings.appearance.font.sans.pingfang',
      stack: '"PingFang SC", "Inter", "Noto Sans SC", sans-serif',
      bundled: false,
    }),
    Object.freeze({
      id: 'harmonyos',
      labelKey: 'settings.appearance.font.sans.harmonyos',
      stack: '"HarmonyOS Sans SC", "HarmonyOS Sans", "Inter", "Noto Sans SC", sans-serif',
      bundled: false,
    }),
    Object.freeze({
      id: 'misans',
      labelKey: 'settings.appearance.font.sans.misans',
      stack: '"MiSans", "Inter", "Noto Sans SC", sans-serif',
      bundled: false,
    }),
    Object.freeze({
      id: 'source-han-serif',
      labelKey: 'settings.appearance.font.sans.source-han-serif',
      stack: '"Source Han Serif SC", "Noto Serif SC", "Songti SC", "LXGW WenKai Screen", serif',
      bundled: false,
    }),
    Object.freeze({
      id: 'sarasa',
      labelKey: 'settings.appearance.font.sans.sarasa',
      stack: '"Sarasa Gothic SC", "Sarasa UI SC", "Inter", "Noto Sans SC", sans-serif',
      bundled: false,
    }),
    Object.freeze({
      id: 'system',
      labelKey: 'settings.appearance.font.sans.system',
      stack:
        'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif',
      bundled: false,
    }),
    Object.freeze({
      id: 'custom',
      labelKey: 'settings.appearance.font.sans.custom',
      stack: DEFAULT_SANS_FALLBACK_STACK,
      bundled: false,
    }),
  ])

export const APSIS_MONO_FONT_PRESETS: readonly ApsisFontPresetMeta<ApsisMonoFontId>[] =
  Object.freeze([
    Object.freeze({
      id: 'jetbrains-mono',
      labelKey: 'settings.appearance.font.mono.jetbrains-mono',
      stack: DEFAULT_MONO_FALLBACK_STACK,
      bundled: true,
    }),
    Object.freeze({
      id: 'cascadia',
      labelKey: 'settings.appearance.font.mono.cascadia',
      stack: '"Cascadia Code", "Cascadia Mono", "JetBrains Mono", Consolas, monospace',
      bundled: false,
    }),
    Object.freeze({
      id: 'fira-code',
      labelKey: 'settings.appearance.font.mono.fira-code',
      stack: '"Fira Code", "JetBrains Mono", Consolas, monospace',
      bundled: false,
    }),
    Object.freeze({
      id: 'sf-mono',
      labelKey: 'settings.appearance.font.mono.sf-mono',
      stack: '"SF Mono", Menlo, "JetBrains Mono", monospace',
      bundled: false,
    }),
    Object.freeze({
      id: 'consolas',
      labelKey: 'settings.appearance.font.mono.consolas',
      stack: 'Consolas, "JetBrains Mono", "Noto Sans SC", monospace',
      bundled: false,
    }),
    Object.freeze({
      id: 'system-mono',
      labelKey: 'settings.appearance.font.mono.system-mono',
      stack: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      bundled: false,
    }),
    Object.freeze({
      id: 'custom',
      labelKey: 'settings.appearance.font.mono.custom',
      stack: DEFAULT_MONO_FALLBACK_STACK,
      bundled: false,
    }),
  ])

const SANS_PRESET_MAP = new Map<ApsisSansFontId, ApsisFontPresetMeta<ApsisSansFontId>>(
  APSIS_SANS_FONT_PRESETS.map(preset => [preset.id, preset]),
)

const MONO_PRESET_MAP = new Map<ApsisMonoFontId, ApsisFontPresetMeta<ApsisMonoFontId>>(
  APSIS_MONO_FONT_PRESETS.map(preset => [preset.id, preset]),
)

export const DEFAULT_APSIS_TYPOGRAPHY: ApsisTypographySettings = Object.freeze({
  sansFontId: 'noto-sans-sc',
  customSansFamily: '',
  monoFontId: 'jetbrains-mono',
  customMonoFamily: '',
  bodyFontSize: DEFAULT_BODY_FONT_SIZE,
  codeFontSize: DEFAULT_CODE_FONT_SIZE,
})

const GENERIC_FONT_FAMILIES = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-serif',
  'ui-sans-serif',
  'ui-monospace',
  'ui-rounded',
  'emoji',
  'math',
  'fangsong',
  '-apple-system',
  'blinkmacsystemfont',
])

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Sanitizes a user-provided comma-separated font family list into CSS-safe quoted families.
 * Drops quotes, backslashes, angle brackets, semicolons, and control characters.
 */
export function sanitizeCustomFontFamilyList(raw: string): string {
  return raw
    .split(',')
    .map(part =>
      part
        .replace(/["'\\<>;{}\u0000-\u001f\u007f]/gu, '')
        .replace(/\s+/gu, ' ')
        .trim(),
    )
    .filter(part => part.length > 0)
    .map(part => (GENERIC_FONT_FAMILIES.has(part.toLowerCase()) ? part : `"${part}"`))
    .join(', ')
}

export function sanitizeTypographySettings(
  raw: unknown,
  base: ApsisTypographySettings = DEFAULT_APSIS_TYPOGRAPHY,
): ApsisTypographySettings {
  if (!isRecord(raw)) return { ...base }

  const sansFontId: ApsisSansFontId =
    typeof raw.sansFontId === 'string' && SANS_PRESET_MAP.has(raw.sansFontId as ApsisSansFontId)
      ? (raw.sansFontId as ApsisSansFontId)
      : base.sansFontId

  const customSansFamily =
    typeof raw.customSansFamily === 'string'
      ? raw.customSansFamily.trim().slice(0, 200)
      : base.customSansFamily

  const monoFontId: ApsisMonoFontId =
    typeof raw.monoFontId === 'string' && MONO_PRESET_MAP.has(raw.monoFontId as ApsisMonoFontId)
      ? (raw.monoFontId as ApsisMonoFontId)
      : base.monoFontId

  const customMonoFamily =
    typeof raw.customMonoFamily === 'string'
      ? raw.customMonoFamily.trim().slice(0, 200)
      : base.customMonoFamily

  const bodyFontSize =
    typeof raw.bodyFontSize === 'number' && Number.isFinite(raw.bodyFontSize)
      ? clampInt(raw.bodyFontSize, BODY_FONT_SIZE_MIN, BODY_FONT_SIZE_MAX)
      : base.bodyFontSize

  const codeFontSize =
    typeof raw.codeFontSize === 'number' && Number.isFinite(raw.codeFontSize)
      ? clampInt(raw.codeFontSize, CODE_FONT_SIZE_MIN, CODE_FONT_SIZE_MAX)
      : base.codeFontSize

  return {
    sansFontId,
    customSansFamily,
    monoFontId,
    customMonoFamily,
    bodyFontSize,
    codeFontSize,
  }
}

export function resolveSansFontStack(typography: ApsisTypographySettings): string {
  if (typography.sansFontId === 'custom') {
    const custom = sanitizeCustomFontFamilyList(typography.customSansFamily)
    return custom ? `${custom}, ${DEFAULT_SANS_FALLBACK_STACK}` : DEFAULT_SANS_FALLBACK_STACK
  }
  return SANS_PRESET_MAP.get(typography.sansFontId)?.stack ?? DEFAULT_SANS_FALLBACK_STACK
}

export function resolveMonoFontStack(typography: ApsisTypographySettings): string {
  if (typography.monoFontId === 'custom') {
    const custom = sanitizeCustomFontFamilyList(typography.customMonoFamily)
    return custom ? `${custom}, ${DEFAULT_MONO_FALLBACK_STACK}` : DEFAULT_MONO_FALLBACK_STACK
  }
  return MONO_PRESET_MAP.get(typography.monoFontId)?.stack ?? DEFAULT_MONO_FALLBACK_STACK
}

// ---------------------------------------------------------------------------
// Safe Storage helpers (SecurityError / quota resilient)
// ---------------------------------------------------------------------------

function resolveDefaultLocalStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      return globalThis.localStorage ?? null
    }
  } catch {
    // Sandboxed iframes or restricted environments may throw SecurityError.
  }
  return null
}

function resolveDefaultSessionStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && 'sessionStorage' in globalThis) {
      return globalThis.sessionStorage ?? null
    }
  } catch {
    // Ignore SecurityError.
  }
  return null
}

export function readPersistedThemeId(storage?: StorageLike | null): ApsisThemeId {
  const target = storage !== undefined ? storage : resolveDefaultLocalStorage()
  if (!target) return DEFAULT_APSIS_THEME_ID
  try {
    const raw = target.getItem(APSIS_THEME_STORAGE_KEY)
    return isApsisThemeId(raw) ? raw : DEFAULT_APSIS_THEME_ID
  } catch {
    return DEFAULT_APSIS_THEME_ID
  }
}

export function writePersistedThemeId(id: ApsisThemeId, storage?: StorageLike | null): void {
  const target = storage !== undefined ? storage : resolveDefaultLocalStorage()
  if (!target) return
  try {
    target.setItem(APSIS_THEME_STORAGE_KEY, id)
  } catch {
    // Ignore quota or restricted-storage errors.
  }
}

export function readPersistedTypography(storage?: StorageLike | null): ApsisTypographySettings {
  const target = storage !== undefined ? storage : resolveDefaultLocalStorage()
  if (!target) return { ...DEFAULT_APSIS_TYPOGRAPHY }
  try {
    const raw = target.getItem(APSIS_TYPOGRAPHY_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_APSIS_TYPOGRAPHY }
    return sanitizeTypographySettings(JSON.parse(raw))
  } catch {
    return { ...DEFAULT_APSIS_TYPOGRAPHY }
  }
}

export function writePersistedTypography(
  typography: ApsisTypographySettings,
  storage?: StorageLike | null,
): void {
  const target = storage !== undefined ? storage : resolveDefaultLocalStorage()
  if (!target) return
  try {
    target.setItem(APSIS_TYPOGRAPHY_STORAGE_KEY, JSON.stringify(typography))
  } catch {
    // Ignore storage errors.
  }
}

export function isStartupLandingMode(value: unknown): value is StartupLandingMode {
  return value === 'home' || value === 'last-session'
}

export function readPersistedStartupLanding(storage?: StorageLike | null): StartupLandingMode {
  const target = storage !== undefined ? storage : resolveDefaultLocalStorage()
  if (!target) return DEFAULT_STARTUP_LANDING
  try {
    const raw = target.getItem(APSIS_STARTUP_LANDING_STORAGE_KEY)
    return isStartupLandingMode(raw) ? raw : DEFAULT_STARTUP_LANDING
  } catch {
    return DEFAULT_STARTUP_LANDING
  }
}

export function writePersistedStartupLanding(
  landing: StartupLandingMode,
  storage?: StorageLike | null,
): void {
  const target = storage !== undefined ? storage : resolveDefaultLocalStorage()
  if (!target) return
  try {
    target.setItem(APSIS_STARTUP_LANDING_STORAGE_KEY, landing)
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Non-mutating check paired with `shouldRedirectStartupToHome` so initial shell
 * layout posture can start directly on `'home'` on frame 0 without consuming the
 * one-shot per-tab guard before the session bridge executes.
 */
export function peekShouldRedirectStartupToHome(
  landing: StartupLandingMode,
  sessionStorageRef?: StorageLike | null,
): boolean {
  if (landing !== 'home') return false
  const target =
    sessionStorageRef !== undefined ? sessionStorageRef : resolveDefaultSessionStorage()
  if (!target) return false
  try {
    return target.getItem(APSIS_STARTUP_HANDLED_SESSION_KEY) !== '1'
  } catch {
    return false
  }
}

/**
 * Per-tab once-only startup redirect guard backed by `sessionStorage`.
 * Returns `true` at most once per tab when `landing === 'home'`; subsequent calls
 * (e.g. HMR reloads or re-renders) always return `false` so active sessions are never hijacked.
 */
export function shouldRedirectStartupToHome(
  landing: StartupLandingMode,
  sessionStorageRef?: StorageLike | null,
): boolean {
  const target =
    sessionStorageRef !== undefined ? sessionStorageRef : resolveDefaultSessionStorage()
  if (!target) return false
  try {
    if (target.getItem(APSIS_STARTUP_HANDLED_SESSION_KEY) === '1') {
      return false
    }
    target.setItem(APSIS_STARTUP_HANDLED_SESSION_KEY, '1')
    return landing === 'home'
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Local system fonts loader (`window.queryLocalFonts()`)
// ---------------------------------------------------------------------------

const ASCII_LEADING_RE = /^[A-Za-z0-9]/u

function sortFontFamiliesNaturally(families: readonly string[]): string[] {
  let collator: Intl.Collator | null = null
  try {
    collator = new Intl.Collator(['zh-CN', 'en'], { numeric: true, sensitivity: 'base' })
  } catch {
    collator = null
  }
  return [...families].sort((a, b) => {
    // Group Latin-leading and CJK/non-Latin families cleanly while preserving natural order inside each.
    const aAscii = ASCII_LEADING_RE.test(a)
    const bAscii = ASCII_LEADING_RE.test(b)
    if (aAscii !== bAscii) return aAscii ? -1 : 1
    return collator ? collator.compare(a, b) : a.localeCompare(b)
  })
}

function resolveBrowserQueryLocalFonts(): QueryLocalFontsFn | null {
  try {
    if (typeof window === 'undefined') return null
    const candidate = (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts
    if (typeof candidate === 'function') {
      return () => (candidate as QueryLocalFontsFn).call(window)
    }
  } catch {
    // Ignore restricted window access.
  }
  return null
}

function isFontPermissionDeniedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const rec = err as { name?: unknown; message?: unknown }
  const name = typeof rec.name === 'string' ? rec.name : ''
  const message = typeof rec.message === 'string' ? rec.message.toLowerCase() : ''
  return (
    name === 'NotAllowedError' ||
    name === 'SecurityError' ||
    message.includes('permission') ||
    message.includes('denied') ||
    message.includes('not allowed')
  )
}

export async function queryLocalSystemFonts(
  queryFnOverride?: QueryLocalFontsFn | null,
): Promise<LocalFontsLoadResult> {
  const queryFn =
    queryFnOverride !== undefined ? queryFnOverride : resolveBrowserQueryLocalFonts()
  if (typeof queryFn !== 'function') {
    return { status: 'unsupported', families: [] }
  }

  try {
    const fonts = await queryFn()
    const seenLower = new Set<string>()
    const unique: string[] = []
    if (Array.isArray(fonts)) {
      for (const entry of fonts) {
        const rawFamily = typeof entry?.family === 'string' ? entry.family.trim() : ''
        if (!rawFamily) continue
        const lower = rawFamily.toLowerCase()
        if (seenLower.has(lower)) continue
        seenLower.add(lower)
        unique.push(rawFamily)
      }
    }
    return {
      status: 'loaded',
      families: sortFontFamiliesNaturally(unique),
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (isFontPermissionDeniedError(err)) {
      return { status: 'denied', families: [], error: message }
    }
    return { status: 'error', families: [], error: message }
  }
}

// ---------------------------------------------------------------------------
// Plugin-scoped Appearance Store
// ---------------------------------------------------------------------------

function areTypographyEqual(a: ApsisTypographySettings, b: ApsisTypographySettings): boolean {
  return (
    a.sansFontId === b.sansFontId &&
    a.customSansFamily === b.customSansFamily &&
    a.monoFontId === b.monoFontId &&
    a.customMonoFamily === b.customMonoFamily &&
    a.bodyFontSize === b.bodyFontSize &&
    a.codeFontSize === b.codeFontSize
  )
}

export function createAppearanceStore(
  options: ApsisAppearanceStoreOptions = {},
): ApsisAppearanceStore {
  const storage = options.storage
  const doc = options.doc !== undefined ? options.doc : typeof document !== 'undefined' ? document : null
  const themeMirror = options.themeMirror ?? null
  const onThemeApplied = options.onThemeApplied

  let themeId: ApsisThemeId = options.initialThemeId ?? readPersistedThemeId(storage)
  let typography: ApsisTypographySettings = options.initialTypography
    ? sanitizeTypographySettings(options.initialTypography, readPersistedTypography(storage))
    : readPersistedTypography(storage)
  let startupLanding: StartupLandingMode =
    options.initialStartupLanding ?? readPersistedStartupLanding(storage)

  let localFontsStatus: LocalFontsLoadStatus = 'idle'
  let localFontFamilies: readonly string[] = []
  let localFontsError: string | null = null
  let localFontsRequestSeq = 0
  let disposed = false

  // Track exact DOM state before our first write so `dispose()` restores cleanly with zero residue.
  const root = doc?.documentElement ?? null
  const hadPriorThemeAttr = root ? root.hasAttribute(APSIS_THEME_ATTRIBUTE) : false
  const priorThemeAttrValue = hadPriorThemeAttr && root ? root.getAttribute(APSIS_THEME_ATTRIBUTE) : null
  let wroteThemeAttr = false
  const savedCssProps = new Map<
    string,
    { readonly hadValue: boolean; readonly value: string; readonly priority: string }
  >()
  const listeners = new Set<() => void>()

  const snapshotOriginalCssProp = (name: string): void => {
    if (!root?.style || savedCssProps.has(name)) return
    const existingValue =
      typeof root.style.getPropertyValue === 'function' ? root.style.getPropertyValue(name) : ''
    const existingPriority =
      typeof root.style.getPropertyPriority === 'function'
        ? root.style.getPropertyPriority(name)
        : ''
    savedCssProps.set(name, {
      hadValue: existingValue !== '',
      value: existingValue,
      priority: existingPriority,
    })
  }

  const restoreOriginalCssProp = (name: string): void => {
    if (!root?.style) return
    const saved = savedCssProps.get(name)
    if (!saved) return
    if (saved.hadValue) {
      root.style.setProperty(name, saved.value, saved.priority)
    } else {
      root.style.removeProperty(name)
    }
    savedCssProps.delete(name)
  }

  const setRootCssVar = (name: string, value: string | null): void => {
    if (!root || !root.style) return
    if (value === null || value === '') {
      restoreOriginalCssProp(name)
      return
    }
    snapshotOriginalCssProp(name)
    root.style.setProperty(name, value)
  }

  const applyThemeToDom = (nextTheme: ApsisThemeId): void => {
    if (!root) return
    root.setAttribute(APSIS_THEME_ATTRIBUTE, nextTheme)
    wroteThemeAttr = true
    onThemeApplied?.(nextTheme)
  }

  const applyTypographyToDom = (nextTypo: ApsisTypographySettings, mirrorToDsh: boolean): void => {
    const sansStack = resolveSansFontStack(nextTypo)
    const monoStack = resolveMonoFontStack(nextTypo)
    const isDefaultSans = nextTypo.sansFontId === 'noto-sans-sc'
    const isDefaultMono = nextTypo.monoFontId === 'jetbrains-mono'

    setRootCssVar(FONT_SANS_OVERRIDE_VAR, isDefaultSans ? null : sansStack)
    setRootCssVar(FONT_MONO_OVERRIDE_VAR, isDefaultMono ? null : monoStack)
    setRootCssVar(
      BODY_FONT_SIZE_OVERRIDE_VAR,
      nextTypo.bodyFontSize === DEFAULT_BODY_FONT_SIZE ? null : `${nextTypo.bodyFontSize}px`,
    )
    setRootCssVar(
      CODE_FONT_SIZE_OVERRIDE_VAR,
      nextTypo.codeFontSize === DEFAULT_CODE_FONT_SIZE ? null : `${nextTypo.codeFontSize}px`,
    )

    if (mirrorToDsh && themeMirror) {
      try {
        themeMirror.setFontFamily?.('text', isDefaultSans ? '' : sansStack)
        themeMirror.setFontFamily?.('code', isDefaultMono ? '' : monoStack)
        themeMirror.setFontSize?.(
          'text',
          clampInt(nextTypo.bodyFontSize, DSH_TEXT_FONT_SIZE_MIN, DSH_TEXT_FONT_SIZE_MAX),
        )
        themeMirror.setFontSize?.(
          'code',
          clampInt(nextTypo.codeFontSize, DSH_CODE_FONT_SIZE_MIN, DSH_CODE_FONT_SIZE_MAX),
        )
      } catch {
        // Ignore host mirror rejections so local appearance updates stay responsive.
      }
    }
  }

  const buildSnapshot = (): ApsisAppearanceState =>
    Object.freeze({
      themeId,
      typography: Object.freeze({ ...typography }),
      startupLanding,
      resolvedSansStack: resolveSansFontStack(typography),
      resolvedMonoStack: resolveMonoFontStack(typography),
      localFontsStatus,
      localFontFamilies,
      localFontsError,
    })

  // Apply initial DOM projection immediately on mount (without overwriting DSH host settings until user edits).
  applyThemeToDom(themeId)
  applyTypographyToDom(typography, false)

  let snapshot: ApsisAppearanceState = buildSnapshot()

  const emit = (): void => {
    snapshot = buildSnapshot()
    for (const listener of [...listeners]) {
      listener()
    }
  }

  const stateObservable: HostObservable<ApsisAppearanceState> = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  return {
    state: stateObservable,
    getState: () => snapshot,

    setThemeId(nextId) {
      if (disposed || !isApsisThemeId(nextId)) return
      if (themeId === nextId) return
      themeId = nextId
      writePersistedThemeId(themeId, storage)
      applyThemeToDom(themeId)
      emit()
    },

    setTypography(patch) {
      if (disposed) return
      const next = sanitizeTypographySettings({ ...typography, ...patch }, typography)
      if (areTypographyEqual(typography, next)) return
      typography = next
      writePersistedTypography(typography, storage)
      applyTypographyToDom(typography, true)
      emit()
    },

    resetTypography() {
      if (disposed) return
      const next = { ...DEFAULT_APSIS_TYPOGRAPHY }
      if (areTypographyEqual(typography, next)) {
        applyTypographyToDom(next, true)
        return
      }
      typography = next
      writePersistedTypography(typography, storage)
      applyTypographyToDom(typography, true)
      emit()
    },

    setStartupLanding(nextLanding) {
      if (disposed || !isStartupLandingMode(nextLanding)) return
      if (startupLanding === nextLanding) return
      startupLanding = nextLanding
      writePersistedStartupLanding(startupLanding, storage)
      emit()
    },

    async loadLocalSystemFonts(): Promise<LocalFontsLoadResult> {
      if (disposed) {
        return { status: 'error', families: [], error: 'Appearance store is disposed' }
      }
      const reqId = ++localFontsRequestSeq
      localFontsStatus = 'loading'
      localFontsError = null
      emit()

      const result = await queryLocalSystemFonts(options.queryLocalFonts)
      if (disposed || reqId !== localFontsRequestSeq) return result

      localFontsStatus = result.status
      localFontFamilies = Object.freeze([...result.families])
      localFontsError = result.error ?? null
      emit()
      return result
    },

    dispose() {
      if (disposed) return
      disposed = true

      if (root) {
        if (wroteThemeAttr) {
          if (hadPriorThemeAttr && priorThemeAttrValue !== null) {
            root.setAttribute(APSIS_THEME_ATTRIBUTE, priorThemeAttrValue)
          } else {
            root.removeAttribute(APSIS_THEME_ATTRIBUTE)
          }
          wroteThemeAttr = false
        }
        if (root.style) {
          for (const prop of [...savedCssProps.keys()]) {
            restoreOriginalCssProp(prop)
          }
        }
      }
      savedCssProps.clear()
      listeners.clear()
    },
  }
}

// ---------------------------------------------------------------------------
// React Context & Hooks (plugin-scoped store isolation)
// ---------------------------------------------------------------------------

let defaultAppearanceStore: ApsisAppearanceStore | null = null

export function getDefaultAppearanceStore(): ApsisAppearanceStore {
  if (defaultAppearanceStore === null) {
    defaultAppearanceStore = createAppearanceStore()
  }
  return defaultAppearanceStore
}

export function resetDefaultAppearanceStoreForTest(): void {
  if (defaultAppearanceStore !== null) {
    defaultAppearanceStore.dispose()
    defaultAppearanceStore = null
  }
}

const AppearanceContext = createContext<ApsisAppearanceStore | null>(null)

export interface AppearanceProviderProps {
  readonly store: ApsisAppearanceStore
  readonly children?: ReactNode
}

export function AppearanceProvider({ store, children }: AppearanceProviderProps): ReactNode {
  return createElement(AppearanceContext.Provider, { value: store }, children)
}

export function useAppearanceStore(explicitStore?: ApsisAppearanceStore): ApsisAppearanceStore {
  const ctxStore = useContext(AppearanceContext)
  return explicitStore ?? ctxStore ?? getDefaultAppearanceStore()
}

export function useAppearance(explicitStore?: ApsisAppearanceStore): ApsisAppearanceState {
  const store = useAppearanceStore(explicitStore)
  return useSyncExternalStore(
    store.state.subscribe,
    store.state.getSnapshot,
    store.state.getSnapshot,
  )
}
