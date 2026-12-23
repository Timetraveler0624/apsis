import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import type { ApsisShellLocaleKey, ShellTranslate } from '../../i18n.js'
import type {
  ApsisSettingsAdapter,
  SettingsFixedShortcutRow,
  SettingsShortcutBinding,
  SettingsShortcutModifier,
} from '../types.js'
import opsCss from './OpsSections.module.css'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsDisclosure,
  SettingsEmptyState,
  SettingsInput,
  SettingsKbd,
  SettingsSectionHeader,
  settingsControlsCss,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsSectionProps,
} from './SettingsControls.js'

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect

/**
 * Adapter-scoped memory of the most recently enabled desktop global hotkey so
 * disabling a custom hotkey, switching to another Settings section, and returning
 * to click "Enable" still restores that exact hotkey (P2-5) without cross-adapter leakage.
 */
const rememberedDesktopHotkeys = new WeakMap<ApsisSettingsAdapter['hotkeys'], string>()

const MODIFIER_ONLY_KEYS = new Set([
  'Control',
  'Shift',
  'Alt',
  'Meta',
  'OS',
  'AltGraph',
])

const CODE_TO_ELECTRON_KEY: Readonly<Record<string, string>> = {
  Space: 'Space',
  Tab: 'Tab',
  Enter: 'Enter',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Minus: '-',
  Equal: '=',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
}

interface KeyLikeEvent {
  readonly key: string
  readonly code?: string
  readonly ctrlKey?: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
  readonly metaKey?: boolean
  preventDefault(): void
  stopPropagation(): void
  stopImmediatePropagation?(): void
}

function splitAccelerator(accelerator: string | null | undefined): readonly string[] {
  if (!accelerator) return []
  return accelerator
    .split('+')
    .map(part => part.trim())
    .filter(Boolean)
    .map(part => (part === 'CommandOrControl' || part === 'CmdOrCtrl' ? 'Ctrl/⌘' : part))
}

function resolveElectronKeyToken(event: KeyLikeEvent): string | null {
  const code = event.code ?? ''
  if (/^Key([A-Z])$/.test(code)) return code.slice(3)
  if (/^Digit([0-9])$/.test(code)) return code.slice(5)
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code
  if (Object.prototype.hasOwnProperty.call(CODE_TO_ELECTRON_KEY, code)) {
    return CODE_TO_ELECTRON_KEY[code] ?? null
  }
  const key = event.key
  if (/^[a-zA-Z0-9,./\\;'`[\]=\-]$/.test(key)) {
    return key.length === 1 ? key.toUpperCase() : key
  }
  if (/^F([1-9]|1[0-9]|2[0-4])$/i.test(key)) return key.toUpperCase()
  if (key === ' ') return 'Space'
  if (key === 'ArrowUp') return 'Up'
  if (key === 'ArrowDown') return 'Down'
  if (key === 'ArrowLeft') return 'Left'
  if (key === 'ArrowRight') return 'Right'
  if (key === 'Enter' || key === 'Tab' || key === 'Backspace' || key === 'Delete') return key
  return null
}

export function formatEventToElectronAccelerator(
  event: KeyLikeEvent,
  platform: string,
): { readonly accelerator: string } | { readonly error: 'modifier-only' | 'need-modifier' | 'unsupported' } {
  if (MODIFIER_ONLY_KEYS.has(event.key)) {
    return { error: 'modifier-only' }
  }
  const primary = resolveElectronKeyToken(event)
  if (!primary) {
    return { error: 'unsupported' }
  }

  const isMac = platform === 'darwin' || platform === 'macos'
  const mods: string[] = []
  if (isMac) {
    if (event.metaKey) mods.push('CommandOrControl')
    if (event.ctrlKey) mods.push('Control')
    if (event.altKey) mods.push('Alt')
    if (event.shiftKey) mods.push('Shift')
  } else {
    if (event.ctrlKey) mods.push('CommandOrControl')
    if (event.altKey) mods.push('Alt')
    if (event.shiftKey) mods.push('Shift')
    if (event.metaKey) mods.push('Super')
  }

  if (mods.length === 0) {
    return { error: 'need-modifier' }
  }
  return { accelerator: [...mods, primary].join('+') }
}

const DSH_SUPPORTED_CODE_RE = /^(Key[A-Z]|Digit[0-9]|F([1-9]|1[0-9]|2[0-4]))$/u

const DSH_SUPPORTED_NAMED_CODES: ReadonlySet<string> = new Set([
  'Slash',
  'Comma',
  'Period',
  'Backslash',
  'Backquote',
  'Minus',
  'Equal',
  'BracketLeft',
  'BracketRight',
  'Semicolon',
  'Quote',
  'Enter',
  'Escape',
  'Space',
  'Tab',
  'Backspace',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
])

export function isSupportedDshShortcutCode(code: string): boolean {
  return DSH_SUPPORTED_CODE_RE.test(code) || DSH_SUPPORTED_NAMED_CODES.has(code)
}

function eventToShortcutBinding(
  event: KeyLikeEvent,
  platform: string,
): SettingsShortcutBinding | null {
  if (MODIFIER_ONLY_KEYS.has(event.key)) return null
  const code =
    event.code && event.code.trim().length > 0
      ? event.code
      : event.key.length === 1 && /[a-zA-Z]/.test(event.key)
        ? `Key${event.key.toUpperCase()}`
        : event.key.length === 1 && /[0-9]/.test(event.key)
          ? `Digit${event.key}`
          : event.key === ','
            ? 'Comma'
            : event.key === '.'
              ? 'Period'
              : event.key === '/'
                ? 'Slash'
                : event.key

  if (!code) return null

  const isMac = platform === 'darwin' || platform === 'macos'
  const modifiers: SettingsShortcutModifier[] = []
  if (isMac) {
    if (event.metaKey) modifiers.push('primary')
    if (event.ctrlKey) modifiers.push('control')
  } else {
    if (event.ctrlKey) modifiers.push('primary')
    if (event.metaKey) modifiers.push('meta')
  }
  if (event.altKey) modifiers.push('alt')
  if (event.shiftKey) modifiers.push('shift')

  return { code, modifiers }
}

function resolveShortcutIssueLabel(issue: string | null | undefined, t: ShellTranslate): string | null {
  if (!issue) return null
  switch (issue) {
    case 'reserved':
      return t('settings.hotkeys.inApp.issue.reserved')
    case 'unsupported-browser':
    case 'unsupportedBrowser':
      return t('settings.hotkeys.inApp.issue.unsupportedBrowser')
    case 'modifier-required':
    case 'modifierRequired':
      return t('settings.hotkeys.inApp.issue.modifierRequired')
    case 'unsupported-key':
    case 'unsupportedKey':
      return t('settings.hotkeys.inApp.issue.unsupportedKey')
    default:
      return issue
  }
}

function resolveFixedGroupLabelKey(group: SettingsFixedShortcutRow['group']): ApsisShellLocaleKey {
  switch (group) {
    case 'application':
      return 'settings.hotkeys.inApp.group.application'
    case 'input':
      return 'settings.hotkeys.inApp.group.input'
    case 'menus':
      return 'settings.hotkeys.inApp.group.menus'
    case 'approval':
      return 'settings.hotkeys.inApp.group.approval'
  }
}

export function HotkeysDesktopSection({
  adapter,
  t: explicitT,
  onSaved,
  onClearSaved,
}: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const state = useSettingsObservable(adapter.hotkeys.state)

  const [recordingDesktop, setRecordingDesktop] = useState(false)
  const [desktopFeedbackError, setDesktopFeedbackError] = useState<string | null>(null)
  const [desktopBusy, setDesktopBusy] = useState(false)

  const [searchQuery, setSearchQuery] = useState('')
  const [fixedOpenOverride, setFixedOpenOverride] = useState<boolean | null>(null)
  const [recordingCommandId, setRecordingCommandId] = useState<string | null>(null)
  const [rowErrors, setRowErrors] = useState<Readonly<Record<string, string>>>({})
  const [inAppError, setInAppError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const savedSeqRef = useRef(0)
  const targetSeqRef = useRef<Record<string, number>>({})
  const hotkeysApiRef = useRef(adapter.hotkeys)
  hotkeysApiRef.current = adapter.hotkeys

  const searchId = useId()

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const currentDesktopHotkey = state.desktopHotkey?.hotkey ?? null
  const defaultDesktopHotkey = state.desktopHotkey ? state.desktopHotkey.defaultHotkey : null
  const hasDesktopHotkey = Boolean(currentDesktopHotkey)
  const isDesktopHotkeyDefault = currentDesktopHotkey === defaultDesktopHotkey

  if (currentDesktopHotkey) {
    rememberedDesktopHotkeys.set(adapter.hotkeys, currentDesktopHotkey)
  }

  useEffect(() => {
    if (currentDesktopHotkey) {
      rememberedDesktopHotkeys.set(adapter.hotkeys, currentDesktopHotkey)
    }
  }, [adapter.hotkeys, currentDesktopHotkey])

  const beginAction = useCallback(
    (target: string): { readonly targetSeq: number; readonly savedSeq: number } => {
      const targetSeq = (targetSeqRef.current[target] ?? 0) + 1
      targetSeqRef.current[target] = targetSeq
      const savedSeq = ++savedSeqRef.current
      onClearSaved?.()
      return { targetSeq, savedSeq }
    },
    [onClearSaved],
  )

  const finishSuccess = useCallback(
    (savedSeq: number): void => {
      if (!mountedRef.current) return
      if (savedSeqRef.current === savedSeq) {
        onSaved?.()
      }
    },
    [onSaved],
  )

  const failTargetValidation = useCallback(
    (target?: string): void => {
      if (target) {
        targetSeqRef.current[target] = (targetSeqRef.current[target] ?? 0) + 1
        if (target.startsWith('inapp:')) {
          targetSeqRef.current['inapp-all'] = (targetSeqRef.current['inapp-all'] ?? 0) + 1
        }
      }
      savedSeqRef.current += 1
      onClearSaved?.()
    },
    [onClearSaved],
  )

  const isCurrentTarget = useCallback(
    (target: string, targetSeq: number, hotkeysApi: ApsisSettingsAdapter['hotkeys']): boolean =>
      mountedRef.current &&
      hotkeysApiRef.current === hotkeysApi &&
      targetSeqRef.current[target] === targetSeq,
    [],
  )

  const isAnyRecording = recordingDesktop || recordingCommandId !== null

  useIsomorphicLayoutEffect(() => {
    void adapter.hotkeys.setRecording(isAnyRecording).catch(() => {})
    const docEl = typeof document !== 'undefined' ? document.documentElement : null
    if (docEl) {
      if (isAnyRecording) {
        docEl.setAttribute('data-apsis-shortcut-recording', 'true')
      } else {
        docEl.removeAttribute('data-apsis-shortcut-recording')
      }
    }
    const blockSpotlightDuringRecording =
      isAnyRecording && typeof window !== 'undefined' && typeof window.addEventListener === 'function'
        ? (event: Event): void => {
            event.preventDefault()
            event.stopPropagation()
            event.stopImmediatePropagation?.()
            if (typeof CustomEvent === 'function') {
              window.dispatchEvent(new CustomEvent('dsh:spotlight:close'))
            }
          }
        : null
    if (blockSpotlightDuringRecording) {
      window.addEventListener('dsh:spotlight:open', blockSpotlightDuringRecording, true)
    }
    return () => {
      if (blockSpotlightDuringRecording && typeof window !== 'undefined') {
        window.removeEventListener('dsh:spotlight:open', blockSpotlightDuringRecording, true)
      }
      if (docEl) {
        docEl.removeAttribute('data-apsis-shortcut-recording')
      }
      if (isAnyRecording) {
        void adapter.hotkeys.setRecording(false).catch(() => {})
      }
    }
  }, [adapter.hotkeys, isAnyRecording])

  const processDesktopKey = useCallback(
    (event: KeyLikeEvent): void => {
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation?.()

      if (event.key === 'Escape') {
        setRecordingDesktop(false)
        setDesktopFeedbackError(null)
        return
      }

      const formatted = formatEventToElectronAccelerator(event, state.platform)
      if ('error' in formatted) {
        if (formatted.error === 'modifier-only') return
        failTargetValidation('desktop')
        setDesktopFeedbackError(
          formatted.error === 'need-modifier'
            ? t('settings.hotkeys.desktop.needModifier')
            : t('settings.hotkeys.inApp.issue.unsupportedKey'),
        )
        return
      }

      const hotkeysApi = adapter.hotkeys
      const { targetSeq, savedSeq } = beginAction('desktop')
      setRecordingDesktop(false)
      setDesktopFeedbackError(null)
      setDesktopBusy(true)
      void hotkeysApi
        .setGlobalHotkey(formatted.accelerator)
        .then(res => {
          if (!isCurrentTarget('desktop', targetSeq, hotkeysApi)) return
          if (!res.ok) {
            failTargetValidation()
            setDesktopFeedbackError(res.error ?? t('settings.common.errorPrefix'))
            return
          }
          rememberedDesktopHotkeys.set(hotkeysApi, res.hotkey ?? formatted.accelerator)
          finishSuccess(savedSeq)
        })
        .catch(err => {
          if (!isCurrentTarget('desktop', targetSeq, hotkeysApi)) return
          failTargetValidation()
          setDesktopFeedbackError(err instanceof Error ? err.message : String(err))
        })
        .finally(() => {
          if (isCurrentTarget('desktop', targetSeq, hotkeysApi)) {
            setDesktopBusy(false)
          }
        })
    },
    [
      adapter.hotkeys,
      beginAction,
      failTargetValidation,
      finishSuccess,
      isCurrentTarget,
      state.platform,
      t,
    ],
  )

  const processInAppKey = useCallback(
    (commandId: string, event: KeyLikeEvent): void => {
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation?.()

      if (event.key === 'Escape') {
        setRecordingCommandId(null)
        return
      }

      const targetKey = `inapp:${commandId}`
      const hotkeysApi = adapter.hotkeys

      if (
        (event.key === 'Backspace' || event.key === 'Delete') &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        !event.metaKey
      ) {
        const { targetSeq, savedSeq } = beginAction(targetKey)
        setRecordingCommandId(null)
        void hotkeysApi
          .setShortcutBinding(commandId, null)
          .then(res => {
            if (!isCurrentTarget(targetKey, targetSeq, hotkeysApi)) return
            if (res.status !== 'saved') {
              failTargetValidation()
              setRowErrors(prev => ({
                ...prev,
                [commandId]: t('settings.hotkeys.inApp.editError', { status: res.status }),
              }))
            } else {
              setRowErrors(prev => {
                const next = { ...prev }
                delete next[commandId]
                return next
              })
              finishSuccess(savedSeq)
            }
          })
          .catch(err => {
            if (!isCurrentTarget(targetKey, targetSeq, hotkeysApi)) return
            failTargetValidation()
            setRowErrors(prev => ({
              ...prev,
              [commandId]: err instanceof Error ? err.message : String(err),
            }))
          })
        return
      }

      const candidate = eventToShortcutBinding(event, state.platform)
      if (!candidate) return

      if (!isSupportedDshShortcutCode(candidate.code)) {
        failTargetValidation(targetKey)
        setRowErrors(prev => ({
          ...prev,
          [commandId]: t('settings.hotkeys.inApp.issue.unsupportedKey'),
        }))
        return
      }

      let desc: ReturnType<typeof adapter.hotkeys.describeBinding>
      try {
        desc = hotkeysApi.describeBinding(candidate)
      } catch {
        failTargetValidation(targetKey)
        setRowErrors(prev => ({
          ...prev,
          [commandId]: t('settings.hotkeys.inApp.issue.unsupportedKey'),
        }))
        return
      }

      if (desc.issue) {
        failTargetValidation(targetKey)
        const msg = resolveShortcutIssueLabel(desc.issue, t) ?? desc.issue
        setRowErrors(prev => ({ ...prev, [commandId]: msg }))
        return
      }

      // Exclude the currently edited command's own binding so re-pressing it does not self-conflict
      const externalConflicts = desc.conflicts.filter(id => id !== commandId)
      if (externalConflicts.length > 0) {
        failTargetValidation(targetKey)
        setRowErrors(prev => ({
          ...prev,
          [commandId]: t('settings.hotkeys.inApp.conflict', { ids: externalConflicts.join(', ') }),
        }))
        return
      }

      const { targetSeq, savedSeq } = beginAction(targetKey)
      setRecordingCommandId(null)
      void hotkeysApi
        .setShortcutBinding(commandId, candidate)
        .then(res => {
          if (!isCurrentTarget(targetKey, targetSeq, hotkeysApi)) return
          if (res.status === 'saved') {
            setRowErrors(prev => {
              const next = { ...prev }
              delete next[commandId]
              return next
            })
            finishSuccess(savedSeq)
            return
          }
          failTargetValidation()
          const saveConflicts = (res.conflicts ?? []).filter(id => id !== commandId)
          const conflictText =
            saveConflicts.length > 0
              ? t('settings.hotkeys.inApp.conflict', { ids: saveConflicts.join(', ') })
              : resolveShortcutIssueLabel(res.issue, t) ??
                t('settings.hotkeys.inApp.editError', { status: res.status })
          setRowErrors(prev => ({ ...prev, [commandId]: conflictText }))
        })
        .catch(err => {
          if (!isCurrentTarget(targetKey, targetSeq, hotkeysApi)) return
          failTargetValidation()
          setRowErrors(prev => ({
            ...prev,
            [commandId]: err instanceof Error ? err.message : String(err),
          }))
        })
    },
    [
      adapter.hotkeys,
      beginAction,
      failTargetValidation,
      finishSuccess,
      isCurrentTarget,
      state.platform,
      t,
    ],
  )

  useEffect(() => {
    if (!recordingDesktop && !recordingCommandId) return
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return

    const onWindowKeyDown = (event: KeyboardEvent): void => {
      if (recordingDesktop) {
        processDesktopKey(event)
      } else if (recordingCommandId) {
        processInAppKey(recordingCommandId, event)
      }
    }
    window.addEventListener('keydown', onWindowKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onWindowKeyDown, true)
    }
  }, [processDesktopKey, processInAppKey, recordingCommandId, recordingDesktop])

  const filteredCatalog = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return state.catalog
    return state.catalog.filter(row => {
      return (
        row.label.toLowerCase().includes(q) ||
        row.id.toLowerCase().includes(q) ||
        row.aliases.some(alias => alias.toLowerCase().includes(q)) ||
        row.keys.join(' ').toLowerCase().includes(q)
      )
    })
  }, [searchQuery, state.catalog])

  const groupedFixed = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const matches = q
      ? state.fixedCatalog.filter(
          item =>
            item.label.toLowerCase().includes(q) ||
            item.id.toLowerCase().includes(q) ||
            item.keys.join(' ').toLowerCase().includes(q),
        )
      : state.fixedCatalog
    const groups = new Map<SettingsFixedShortcutRow['group'], SettingsFixedShortcutRow[]>()
    for (const item of matches) {
      const list = groups.get(item.group) ?? []
      list.push(item)
      groups.set(item.group, list)
    }
    return [...groups.entries()]
  }, [searchQuery, state.fixedCatalog])

  const totalFixedMatches = useMemo(
    () => groupedFixed.reduce((sum, [, rows]) => sum + rows.length, 0),
    [groupedFixed],
  )
  const hasSearchQuery = searchQuery.trim().length > 0
  useEffect(() => {
    setFixedOpenOverride(null)
  }, [hasSearchQuery])
  const fixedExpanded = fixedOpenOverride ?? (hasSearchQuery && totalFixedMatches > 0)

  const hasAnyModified = state.catalog.some(row => row.modified)
  const combinedDesktopError = desktopFeedbackError ?? state.desktopError

  const handleDesktopDisable = (): void => {
    const hotkeysApi = adapter.hotkeys
    if (currentDesktopHotkey) {
      rememberedDesktopHotkeys.set(hotkeysApi, currentDesktopHotkey)
    }
    const { targetSeq, savedSeq } = beginAction('desktop')
    setRecordingDesktop(false)
    setDesktopFeedbackError(null)
    setDesktopBusy(true)
    void hotkeysApi
      .setGlobalHotkey(null)
      .then(res => {
        if (!isCurrentTarget('desktop', targetSeq, hotkeysApi)) return
        if (!res.ok) {
          failTargetValidation()
          setDesktopFeedbackError(res.error ?? t('settings.common.errorPrefix'))
          return
        }
        finishSuccess(savedSeq)
      })
      .catch(err => {
        if (!isCurrentTarget('desktop', targetSeq, hotkeysApi)) return
        failTargetValidation()
        setDesktopFeedbackError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (isCurrentTarget('desktop', targetSeq, hotkeysApi)) {
          setDesktopBusy(false)
        }
      })
  }

  const handleDesktopEnable = (): void => {
    const hotkeysApi = adapter.hotkeys
    const restoreTarget = rememberedDesktopHotkeys.get(hotkeysApi) ?? defaultDesktopHotkey
    if (!restoreTarget) {
      setRecordingCommandId(null)
      setDesktopFeedbackError(null)
      onClearSaved?.()
      setRecordingDesktop(true)
      return
    }
    const { targetSeq, savedSeq } = beginAction('desktop')
    setRecordingDesktop(false)
    setDesktopFeedbackError(null)
    setDesktopBusy(true)
    void hotkeysApi
      .setGlobalHotkey(restoreTarget)
      .then(res => {
        if (!isCurrentTarget('desktop', targetSeq, hotkeysApi)) return
        if (!res.ok) {
          failTargetValidation()
          setDesktopFeedbackError(res.error ?? t('settings.common.errorPrefix'))
          return
        }
        rememberedDesktopHotkeys.set(hotkeysApi, res.hotkey ?? restoreTarget)
        finishSuccess(savedSeq)
      })
      .catch(err => {
        if (!isCurrentTarget('desktop', targetSeq, hotkeysApi)) return
        failTargetValidation()
        setDesktopFeedbackError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (isCurrentTarget('desktop', targetSeq, hotkeysApi)) {
          setDesktopBusy(false)
        }
      })
  }

  const handleDesktopReset = (): void => {
    if (isDesktopHotkeyDefault) return
    const hotkeysApi = adapter.hotkeys
    const { targetSeq, savedSeq } = beginAction('desktop')
    setRecordingDesktop(false)
    setDesktopFeedbackError(null)
    setDesktopBusy(true)
    void hotkeysApi
      .resetGlobalHotkey()
      .then(res => {
        if (!isCurrentTarget('desktop', targetSeq, hotkeysApi)) return
        if (!res.ok) {
          failTargetValidation()
          setDesktopFeedbackError(res.error ?? t('settings.common.errorPrefix'))
          return
        }
        if (res.hotkey) {
          rememberedDesktopHotkeys.set(hotkeysApi, res.hotkey)
        }
        finishSuccess(savedSeq)
      })
      .catch(err => {
        if (!isCurrentTarget('desktop', targetSeq, hotkeysApi)) return
        failTargetValidation()
        setDesktopFeedbackError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (isCurrentTarget('desktop', targetSeq, hotkeysApi)) {
          setDesktopBusy(false)
        }
      })
  }

  const handleResetAllInApp = (): void => {
    const hotkeysApi = adapter.hotkeys
    const { targetSeq, savedSeq } = beginAction('inapp-all')
    setRecordingCommandId(null)
    setInAppError(null)
    void hotkeysApi
      .resetAllShortcuts()
      .then(res => {
        if (!isCurrentTarget('inapp-all', targetSeq, hotkeysApi)) return
        if (res.status !== 'saved') {
          failTargetValidation()
          setInAppError(t('settings.hotkeys.inApp.editError', { status: res.status }))
        } else {
          setRowErrors({})
          finishSuccess(savedSeq)
        }
      })
      .catch(err => {
        if (!isCurrentTarget('inapp-all', targetSeq, hotkeysApi)) return
        failTargetValidation()
        setInAppError(err instanceof Error ? err.message : String(err))
      })
  }

  return (
    <div className={settingsControlsCss.sectionStack} data-apsis-settings-section="hotkeys">
      <SettingsSectionHeader
        title={t('settings.hotkeys.title')}
        subtitle={t('settings.hotkeys.subtitle')}
      />

      {/* Desktop Global Summon Hotkey Card */}
      <SettingsCard
        title={t('settings.hotkeys.desktop.title')}
        description={t('settings.hotkeys.desktop.desc')}
        data-testid="settings-desktop-hotkey-card"
      >
        {!state.desktopBridgeAvailable ? (
          <div
            className={opsCss.hotkeyStage}
            data-testid="settings-desktop-hotkey-browser-fallback"
          >
            <span className={opsCss.subtleNote}>
              {t('settings.hotkeys.desktop.browserOnlyHint')}
            </span>
          </div>
        ) : state.desktopStatus === 'loading' && !state.desktopHotkey ? (
          <SettingsEmptyState message={t('settings.common.loading')} />
        ) : (
          <>
            <div
              className={
                recordingDesktop
                  ? `${opsCss.hotkeyStage} ${opsCss.hotkeyStageRecording}`
                  : opsCss.hotkeyStage
              }
              data-testid="settings-desktop-hotkey-active"
            >
              <div className={opsCss.hotkeyValueGroup}>
                <span className={opsCss.metaMuted}>{t('settings.hotkeys.desktop.current')}</span>
                {recordingDesktop ? (
                  <span
                    role="status"
                    tabIndex={0}
                    className={opsCss.recorderPill}
                    data-testid="settings-desktop-hotkey-recorder"
                    onKeyDown={(e: ReactKeyboardEvent<HTMLSpanElement>) => processDesktopKey(e)}
                  >
                    {t('settings.hotkeys.desktop.recording')}
                  </span>
                ) : (
                  <SettingsKbd
                    mode="combo"
                    keys={splitAccelerator(currentDesktopHotkey)}
                    emptyLabel={t('settings.hotkeys.desktop.unbound')}
                  />
                )}
                {!recordingDesktop && currentDesktopHotkey && state.desktopHotkey && (
                  <SettingsBadge
                    tone={state.desktopHotkey.registered ? 'success' : 'warn'}
                    dot
                  >
                    {state.desktopHotkey.registered
                      ? t('settings.hotkeys.desktop.registered')
                      : t('settings.hotkeys.desktop.unregistered')}
                  </SettingsBadge>
                )}
              </div>

              <div className={opsCss.inlineGroup}>
                <SettingsButton
                  size="sm"
                  variant={recordingDesktop ? 'primary' : 'default'}
                  disabled={desktopBusy}
                  data-testid="settings-desktop-hotkey-record-btn"
                  onClick={() => {
                    setRecordingCommandId(null)
                    setDesktopFeedbackError(null)
                    setRecordingDesktop(prev => !prev)
                  }}
                >
                  {recordingDesktop
                    ? t('settings.common.cancel')
                    : t('settings.hotkeys.desktop.record')}
                </SettingsButton>
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={desktopBusy}
                  data-testid="settings-desktop-hotkey-disable-btn"
                  onClick={hasDesktopHotkey ? handleDesktopDisable : handleDesktopEnable}
                >
                  {hasDesktopHotkey
                    ? t('settings.hotkeys.desktop.disable')
                    : t('settings.hotkeys.desktop.enable')}
                </SettingsButton>
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={desktopBusy || isDesktopHotkeyDefault}
                  data-testid="settings-desktop-hotkey-reset-btn"
                  onClick={handleDesktopReset}
                >
                  {t('settings.hotkeys.desktop.reset')}
                </SettingsButton>
              </div>
            </div>

            {state.desktopHotkey?.overriddenByFlag && (
              <SettingsBanner tone="info">
                {t('settings.hotkeys.desktop.overriddenByFlag')}
              </SettingsBanner>
            )}

            {combinedDesktopError && (
              <SettingsBanner tone="danger">{combinedDesktopError}</SettingsBanner>
            )}
          </>
        )}
      </SettingsCard>

      {/* In-App Shortcuts List */}
      <SettingsCard
        title={t('settings.hotkeys.inApp.title')}
        data-testid="settings-inapp-shortcuts-card"
        actions={
          <SettingsButton
            size="sm"
            variant="default"
            disabled={!state.shortcutsAvailable || !hasAnyModified}
            data-testid="settings-shortcuts-reset-all"
            onClick={handleResetAllInApp}
          >
            {t('settings.hotkeys.inApp.resetAll')}
          </SettingsButton>
        }
      >
        <SettingsInput
          id={searchId}
          type="search"
          value={searchQuery}
          onChange={e => setSearchQuery(e.target.value)}
          placeholder={t('settings.hotkeys.inApp.searchPlaceholder')}
          aria-label={t('settings.hotkeys.inApp.searchPlaceholder')}
          data-testid="settings-shortcuts-search"
        />

        {inAppError && <SettingsBanner tone="danger">{inAppError}</SettingsBanner>}

        {state.shortcutsStatus === 'loading' ? (
          <SettingsEmptyState message={t('settings.common.loading')} />
        ) : !state.shortcutsAvailable || state.shortcutsStatus === 'unavailable' ? (
          <SettingsEmptyState message={t('settings.common.unavailable')} />
        ) : filteredCatalog.length === 0 ? (
          <SettingsEmptyState message={t('settings.hotkeys.inApp.empty')} />
        ) : (
          <div className={opsCss.shortcutList} role="list">
            {filteredCatalog.map(row => {
              const isRecordingThis = recordingCommandId === row.id
              const rowIssue =
                rowErrors[row.id] ??
                (row.conflicts.length > 0
                  ? t('settings.hotkeys.inApp.conflict', { ids: row.conflicts.join(', ') })
                  : resolveShortcutIssueLabel(row.issue, t))

              return (
                <div
                  key={row.id}
                  role="listitem"
                  className={opsCss.shortcutRow}
                  data-apsis-shortcut-row={row.id}
                >
                  <div className={opsCss.shortcutInfo}>
                    <div className={opsCss.shortcutTitleLine}>
                      <span className={opsCss.shortcutName} title={row.id}>
                        {row.label}
                      </span>
                      {row.modified && (
                        <SettingsBadge tone="neutral">
                          {t('settings.hotkeys.inApp.modified')}
                        </SettingsBadge>
                      )}
                    </div>
                    {rowIssue && <span className={opsCss.shortcutError}>{rowIssue}</span>}
                  </div>

                  <div className={opsCss.shortcutActions}>
                    {isRecordingThis ? (
                      <span
                        role="status"
                        tabIndex={0}
                        className={opsCss.recorderPill}
                        data-testid={`settings-shortcut-recorder-${row.id}`}
                        onKeyDown={(e: ReactKeyboardEvent<HTMLSpanElement>) =>
                          processInAppKey(row.id, e)
                        }
                      >
                        {t('settings.hotkeys.inApp.recordHint')}
                      </span>
                    ) : (
                      <SettingsKbd
                        keys={row.keys}
                        emptyLabel={t('settings.hotkeys.inApp.unbound')}
                      />
                    )}
                    <SettingsButton
                      size="sm"
                      variant={isRecordingThis ? 'primary' : 'default'}
                      data-testid={`settings-shortcut-edit-${row.id}`}
                      onClick={() => {
                        setRecordingDesktop(false)
                        setRecordingCommandId(prev => (prev === row.id ? null : row.id))
                      }}
                    >
                      {isRecordingThis ? t('settings.common.cancel') : t('settings.common.edit')}
                    </SettingsButton>
                    {row.modified && (
                      <SettingsButton
                        size="sm"
                        variant="default"
                        data-testid={`settings-shortcut-reset-${row.id}`}
                        onClick={() => {
                          const targetKey = `inapp:${row.id}`
                          const hotkeysApi = adapter.hotkeys
                          const { targetSeq, savedSeq } = beginAction(targetKey)
                          setRecordingCommandId(null)
                          void hotkeysApi
                            .resetShortcutBinding(row.id)
                            .then(res => {
                              if (!isCurrentTarget(targetKey, targetSeq, hotkeysApi)) return
                              if (res.status !== 'saved') {
                                failTargetValidation()
                                setRowErrors(prev => ({
                                  ...prev,
                                  [row.id]: t('settings.hotkeys.inApp.editError', {
                                    status: res.status,
                                  }),
                                }))
                              } else {
                                setRowErrors(prev => {
                                  const next = { ...prev }
                                  delete next[row.id]
                                  return next
                                })
                                finishSuccess(savedSeq)
                              }
                            })
                            .catch(err => {
                              if (!isCurrentTarget(targetKey, targetSeq, hotkeysApi)) return
                              failTargetValidation()
                              setRowErrors(prev => ({
                                ...prev,
                                [row.id]: err instanceof Error ? err.message : String(err),
                              }))
                            })
                        }}
                      >
                        {t('settings.common.reset')}
                      </SettingsButton>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </SettingsCard>

      {/* Fixed Read-Only Shortcuts (collapsed by default; auto-expands when search matches) */}
      {groupedFixed.length > 0 && (
        <SettingsCard data-testid="settings-fixed-shortcuts-card">
          <SettingsDisclosure
            label={t('settings.hotkeys.inApp.fixedDisclosure', { count: totalFixedMatches })}
            open={fixedExpanded}
            onToggle={next => setFixedOpenOverride(next)}
            data-testid="settings-fixed-shortcuts-disclosure"
          >
            {groupedFixed.map(([group, rows]) => (
              <div key={group} className={opsCss.taskGroup}>
                <h4 className={opsCss.groupHeading}>{t(resolveFixedGroupLabelKey(group))}</h4>
                <div className={opsCss.shortcutList} role="list">
                  {rows.map(item => (
                    <div key={item.id} role="listitem" className={opsCss.shortcutRow}>
                      <div className={opsCss.shortcutInfo}>
                        <div className={opsCss.shortcutTitleLine}>
                          <span className={opsCss.shortcutName} title={item.id}>
                            {item.label}
                          </span>
                        </div>
                      </div>
                      <div className={opsCss.shortcutActions}>
                        <SettingsKbd keys={item.keys} />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </SettingsDisclosure>
        </SettingsCard>
      )}
    </div>
  )
}
