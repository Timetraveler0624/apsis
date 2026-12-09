import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createPortal } from 'react-dom'
import {
  resolveSessionAgentView,
  type ApsisSessionModeKind,
  type ApsisStoreHooks,
} from '../chat/apsis-stores.js'
import {
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../i18n.js'
import type { HostObservable } from '../shell/layout-store.js'
import { AnchoredPrismPopover, resolveAnchoredTheme } from './prism-popover.js'
import styles from './ApsisPermissionShield.module.css'

export interface PermissionPresetOptionLike {
  readonly value: string
  readonly name?: string
  readonly description?: string
}

export interface PermissionsProjectionLike {
  readonly currentValue?: string
}

export interface PermissionCatalogSnapshotLike {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly options: readonly PermissionPresetOptionLike[]
  readonly error: string | null
}

/** Default timeout waiting for host `permissions` projection confirmation after `/permission`. */
export const PERMISSION_PROJECTION_CONFIRM_TIMEOUT_MS = 2000

const HIGH_TRUST_PRESETS = new Set<string>([
  'full-access',
  'danger-full-access',
  'auto-review',
  'auto',
])

const WORKSPACE_WRITE_CAUTION_PRESETS = new Set<string>(['workspace-write'])

const PRESET_LOCALE_KEY: Readonly<Record<string, ApsisShellLocaleKey>> = {
  'read-only': 'permission.readOnly',
  'workspace-write': 'permission.workspaceWrite',
  'full-access': 'permission.fullAccess',
  'danger-full-access': 'permission.fullAccess',
  'auto-review': 'permission.autoReview',
  auto: 'permission.autoReview',
}

const PRESET_DESC_LOCALE_KEY: Readonly<Record<string, ApsisShellLocaleKey>> = {
  'read-only': 'permission.readOnlyDesc',
  'workspace-write': 'permission.workspaceWriteDesc',
  'full-access': 'permission.fullAccessDesc',
  'danger-full-access': 'permission.fullAccessDesc',
}

/**
 * Matches DSH `PermissionPresetService.Config` defaults (`danger-full-access`, `workspace-write`)
 * without fabricating host-unsupported presets like `read-only` or inactive `auto`.
 */
export const DEFAULT_PERMISSION_PRESETS: readonly PermissionPresetOptionLike[] = Object.freeze([
  { value: 'danger-full-access' },
  { value: 'workspace-write' },
])

/**
 * Returns true when `presetValue` activates the DSH `workspace-write` sandbox,
 * which on Windows writes persistent Low Mandatory Level & custom ACL entries
 * onto the workspace directory and therefore warrants explicit amber highlight
 * and risk confirmation.
 */
export function isWorkspaceWriteCautionPreset(presetValue: string | null | undefined): boolean {
  if (typeof presetValue !== 'string') return false
  return WORKSPACE_WRITE_CAUTION_PRESETS.has(presetValue.trim().toLowerCase())
}

/**
 * Returns true when `presetValue` represents a high-trust permission tier
 * (`full-access` / `danger-full-access` / `auto-review` / `auto`).
 */
export function isHighTrustPermissionPreset(presetValue: string | null | undefined): boolean {
  if (typeof presetValue !== 'string') return false
  return HIGH_TRUST_PRESETS.has(presetValue.trim().toLowerCase())
}

/**
 * Resolves a localized display label for a permission preset value.
 */
export function resolvePermissionPresetLabel(
  option: PermissionPresetOptionLike,
  t: ShellTranslate,
): string {
  const key = PRESET_LOCALE_KEY[option.value.trim().toLowerCase()]
  if (key) return t(key)
  return option.name?.trim() || option.value
}

/**
 * Resolves a localized description for a permission preset value, falling back
 * to the host-supplied description for custom or extension presets.
 */
export function resolvePermissionPresetDescription(
  option: PermissionPresetOptionLike,
  t: ShellTranslate,
): string | undefined {
  const key = PRESET_DESC_LOCALE_KEY[option.value.trim().toLowerCase()]
  if (key) return t(key)
  const desc = option.description?.trim()
  return desc && desc.length > 0 ? desc : undefined
}

function extractCommandFailureMessage(result: unknown): string | null {
  if (result === false) return 'Permission switch was rejected by the host'
  if (!result || typeof result !== 'object') return null
  const rec = result as Record<string, unknown>
  if (rec.ok === false) {
    const err = rec.error
    if (typeof err === 'string' && err.trim().length > 0) return err.trim()
    if (err && typeof err === 'object') {
      const errRec = err as { readonly code?: string; readonly message?: string }
      if (typeof errRec.message === 'string' && errRec.message.trim().length > 0) {
        return errRec.code ? `${errRec.code}: ${errRec.message}` : errRec.message
      }
    }
    return 'Permission switch failed'
  }
  if (rec.kind === 'error') {
    return typeof rec.text === 'string' && rec.text.trim().length > 0
      ? rec.text.trim()
      : 'Permission switch rejected'
  }
  const value = rec.value
  if (value && typeof value === 'object') {
    const valRec = value as Record<string, unknown>
    if (valRec.matched === false) {
      return 'Host does not offer /permission command'
    }
    const nestedResult = valRec.result ?? (valRec.execution as Record<string, unknown> | undefined)?.result
    if (nestedResult && typeof nestedResult === 'object') {
      const nr = nestedResult as { readonly kind?: string; readonly text?: string }
      if (nr.kind === 'error') {
        return typeof nr.text === 'string' && nr.text.trim().length > 0
          ? nr.text.trim()
          : 'Permission switch rejected'
      }
    }
  }
  return null
}

const SHIELD_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.shieldIcon}
    aria-hidden="true"
  >
    <path d="M8 2.25 13 4.25v3.8c0 2.95-2.05 5.15-5 5.95-2.95-.8-5-3-5-5.95v-3.8L8 2.25Z" />
  </svg>
)

const SHIELD_CAUTION_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.shieldIcon}
    aria-hidden="true"
  >
    <path d="M8 2.25 13 4.25v3.8c0 2.95-2.05 5.15-5 5.95-2.95-.8-5-3-5-5.95v-3.8L8 2.25Z" />
    <path d="M8 5.5v3" />
    <circle cx="8" cy="10.8" r="0.65" fill="currentColor" stroke="none" />
  </svg>
)

const SHIELD_ALERT_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.dialogWarnIcon}
    aria-hidden="true"
  >
    <path d="M8 2.25 13 4.25v3.8c0 2.95-2.05 5.15-5 5.95-2.95-.8-5-3-5-5.95v-3.8L8 2.25Z" />
    <path d="M8 5.5v3" />
    <circle cx="8" cy="10.8" r="0.65" fill="currentColor" stroke="none" />
  </svg>
)

// ---------------------------------------------------------------------------
// Pure component: ApsisPermissionShield
// ---------------------------------------------------------------------------

export interface ApsisPermissionShieldProps {
  /** Session mode kind; `'chat'` hides the shield completely (returns `null`). */
  readonly modeKind: ApsisSessionModeKind
  readonly currentValue: string | null | undefined
  /**
   * Selectable options from the host permission catalog. When omitted in standalone
   * pure usage, falls back to `DEFAULT_PERMISSION_PRESETS`; when bound to a live
   * host catalog (`catalogStatus` supplied), renders strictly what the host reports.
   */
  readonly options?: readonly PermissionPresetOptionLike[]
  readonly catalogStatus?: PermissionCatalogSnapshotLike['status']
  readonly catalogError?: string | null
  readonly onReloadCatalog?: () => void
  readonly locked?: boolean
  /**
   * When true, keeps busy state until `currentValue` reflects the submitted preset
   * (or fails with an error after `projectionConfirmTimeoutMs`).
   */
  readonly requireProjectionConfirm?: boolean
  readonly projectionConfirmTimeoutMs?: number
  readonly onSelectPreset?: (preset: string) => void | Promise<unknown>
  readonly t?: ShellTranslate
  readonly className?: string
}

/**
 * Mode-conditional lightweight Permission Shield control for the composer bar.
 *
 * - Returns `null` in `'chat'` mode or when `currentValue` is unavailable.
 * - Renders strictly the presets advertised by the host catalog (never fabricating
 *   unsupported options like `read-only`), keeps default `danger-full-access` calm,
 *   surfaces warm-amber emphasis and a crystal-glass risk confirmation modal when
 *   switching to or running in `workspace-write`, and never pretends a switch
 *   succeeded before the host accepts and confirms via projection.
 */
export function ApsisPermissionShield({
  modeKind,
  currentValue,
  options,
  catalogStatus,
  catalogError = null,
  onReloadCatalog,
  locked = false,
  requireProjectionConfirm = false,
  projectionConfirmTimeoutMs = PERMISSION_PROJECTION_CONFIRM_TIMEOUT_MS,
  onSelectPreset,
  t: providedT,
  className,
}: ApsisPermissionShieldProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverId = useId()
  const dialogTitleId = useId()
  const dialogDescId = useId()
  const mountedRef = useRef(true)
  const currentValueRef = useRef(currentValue)
  currentValueRef.current = currentValue
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [open, setOpen] = useState(false)
  const [confirmPreset, setConfirmPreset] = useState<PermissionPresetOptionLike | null>(null)
  const [pendingPreset, setPendingPreset] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const clearConfirmTimer = useCallback(() => {
    if (confirmTimerRef.current !== null) {
      clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearConfirmTimer()
    }
  }, [clearConfirmTimer])

  // Confirm pending switch strictly when host `permissions` projection reflects the target preset.
  useEffect(() => {
    if (pendingPreset !== null && currentValue === pendingPreset) {
      clearConfirmTimer()
      setPendingPreset(null)
      setErrorMessage(null)
    }
  }, [pendingPreset, currentValue, clearConfirmTimer])

  useEffect(() => {
    if (locked || modeKind === 'chat') {
      setOpen(false)
      setConfirmPreset(null)
    }
  }, [locked, modeKind])

  useEffect(() => {
    if (open && onReloadCatalog && (catalogStatus === 'idle' || catalogStatus === 'error')) {
      onReloadCatalog()
    }
  }, [open, onReloadCatalog, catalogStatus])

  useEffect(() => {
    if (!confirmPreset || typeof document === 'undefined') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setConfirmPreset(null)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [confirmPreset])

  const submitting = pendingPreset !== null

  const submitPreset = useCallback(
    async (presetValue: string) => {
      if (!onSelectPreset || pendingPreset !== null || locked) return
      clearConfirmTimer()
      setErrorMessage(null)
      setPendingPreset(presetValue)
      try {
        const result = await onSelectPreset(presetValue)
        const failureMsg = extractCommandFailureMessage(result)
        if (failureMsg !== null) {
          throw new Error(failureMsg)
        }
        if (!mountedRef.current) return
        if (!requireProjectionConfirm || currentValueRef.current === presetValue) {
          setPendingPreset(null)
          return
        }
        // Wait for the host's pushed `permissions` projection to confirm the switch.
        confirmTimerRef.current = setTimeout(() => {
          confirmTimerRef.current = null
          if (!mountedRef.current) return
          if (currentValueRef.current !== presetValue) {
            setPendingPreset(null)
            setErrorMessage(t('chat.error.sendFailed'))
          }
        }, Math.max(50, Math.round(projectionConfirmTimeoutMs)))
      } catch (err) {
        clearConfirmTimer()
        if (mountedRef.current) {
          setPendingPreset(null)
          setErrorMessage(
            err instanceof Error && err.message.trim().length > 0
              ? err.message
              : t('chat.error.sendFailed'),
          )
        }
      }
    },
    [
      onSelectPreset,
      pendingPreset,
      locked,
      clearConfirmTimer,
      requireProjectionConfirm,
      projectionConfirmTimeoutMs,
      t,
    ],
  )

  const handleChooseOption = useCallback(
    (option: PermissionPresetOptionLike) => {
      setOpen(false)
      if (option.value === currentValue) return
      if (isWorkspaceWriteCautionPreset(option.value)) {
        setConfirmPreset(option)
        return
      }
      void submitPreset(option.value)
    },
    [currentValue, submitPreset],
  )

  const handleConfirmCaution = useCallback(() => {
    if (!confirmPreset) return
    const chosen = confirmPreset.value
    setConfirmPreset(null)
    void submitPreset(chosen)
  }, [confirmPreset, submitPreset])

  const handleCancelCaution = useCallback(() => {
    setConfirmPreset(null)
    triggerRef.current?.focus()
  }, [])

  const handleCloseMenu = useCallback(() => {
    setOpen(false)
  }, [])

  // Hide completely in pure chat mode or when permission capability is absent.
  if (modeKind === 'chat' || !currentValue) {
    return null
  }

  // When bound to a live host catalog (`catalogStatus !== undefined`), NEVER fabricate options.
  const hasExplicitCatalog = catalogStatus !== undefined
  const selectableOptions: readonly PermissionPresetOptionLike[] = hasExplicitCatalog
    ? (options ?? [])
    : options !== undefined
      ? options
      : DEFAULT_PERMISSION_PRESETS

  const currentOption =
    selectableOptions.find(opt => opt.value === currentValue) ?? { value: currentValue }
  const currentLabel = resolvePermissionPresetLabel(currentOption, t)
  const highTrust = isHighTrustPermissionPreset(currentValue)
  const caution = isWorkspaceWriteCautionPreset(currentValue)
  const disabled = locked || submitting
  const tooltip = caution
    ? `${currentLabel} · ${t('permission.workspaceWriteRiskHint')}`
    : `${t('permission.label')} · ${currentLabel}`

  const btnClass = className ? `${styles.shieldBtn} ${className}` : styles.shieldBtn
  const confirmLabel = confirmPreset ? resolvePermissionPresetLabel(confirmPreset, t) : ''
  const dialogTheme = resolveAnchoredTheme(triggerRef.current)
  const effectiveError = errorMessage ?? catalogError

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={btnClass}
        data-apsis-permission-shield="true"
        data-mode-kind={modeKind}
        data-permission-value={currentValue}
        data-pending-preset={pendingPreset ?? undefined}
        data-high-trust={highTrust ? 'true' : 'false'}
        data-caution={caution ? 'true' : 'false'}
        aria-label={`${t('permission.label')}: ${currentLabel}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-busy={submitting}
        title={tooltip}
        disabled={disabled}
        onClick={() => setOpen(v => !v)}
      >
        {caution ? SHIELD_CAUTION_ICON : SHIELD_ICON}
        <span>{currentLabel}</span>
      </button>

      {errorMessage && !open ? (
        <span
          className={styles.inlineErrorPill}
          role="alert"
          data-apsis-permission-error="true"
          title={errorMessage}
        >
          <span className={styles.inlineErrorText}>{errorMessage}</span>
          <button
            type="button"
            className={styles.errorActionBtn}
            aria-label={t('chat.error.dismiss')}
            onClick={() => setErrorMessage(null)}
          >
            ×
          </button>
        </span>
      ) : null}

      <AnchoredPrismPopover
        open={open}
        anchorRef={triggerRef}
        side="top"
        align="start"
        id={popoverId}
        role="menu"
        ariaLabel={t('permission.label')}
        className={styles.menuPopover}
        dataTestAttr="permission-shield"
        onClose={handleCloseMenu}
      >
        <div className={styles.menuHeader}>{t('permission.label')}</div>
        {hasExplicitCatalog &&
        (catalogStatus === 'loading' || catalogStatus === 'idle') &&
        selectableOptions.length === 0 ? (
          <div className={styles.loadingNotice} data-apsis-permission-loading="true">
            {t('chat.loading.session')}
          </div>
        ) : (
          selectableOptions.map(option => {
            const selected = option.value === currentValue
            const optionHighTrust = isHighTrustPermissionPreset(option.value)
            const optionCaution = isWorkspaceWriteCautionPreset(option.value)
            const label = resolvePermissionPresetLabel(option, t)
            const description = resolvePermissionPresetDescription(option, t)
            return (
              <button
                key={option.value}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                data-apsis-permission-option={option.value}
                data-selected={selected ? 'true' : 'false'}
                data-high-trust={optionHighTrust ? 'true' : 'false'}
                data-caution={optionCaution ? 'true' : 'false'}
                className={styles.menuItem}
                disabled={disabled}
                onClick={() => handleChooseOption(option)}
              >
                <span className={styles.menuDot} aria-hidden="true" />
                <span className={styles.menuItemBody}>
                  <span className={styles.menuItemTitle}>{label}</span>
                  {description ? (
                    <span className={styles.menuItemDesc}>{description}</span>
                  ) : null}
                </span>
              </button>
            )
          })
        )}

        {caution ? (
          <div className={styles.warnHint} data-apsis-permission-warn-hint="true">
            {t('permission.workspaceWriteRiskHint')}
          </div>
        ) : null}

        {effectiveError ? (
          <div className={styles.errorNotice} role="alert" data-apsis-permission-error="true">
            <span>{effectiveError}</span>
            {catalogError && onReloadCatalog ? (
              <button
                type="button"
                className={styles.errorActionBtn}
                onClick={onReloadCatalog}
              >
                {t('chat.error.retry')}
              </button>
            ) : null}
          </div>
        ) : null}
      </AnchoredPrismPopover>

      {confirmPreset && typeof document !== 'undefined' && document.body
        ? createPortal(
            <div
              className={styles.dialogBackdrop}
              data-apsis-permission-confirm-backdrop="true"
              data-apsis-theme={dialogTheme}
              onMouseDown={event => {
                if (event.target === event.currentTarget) {
                  handleCancelCaution()
                }
              }}
            >
              <div
                role="alertdialog"
                aria-modal="true"
                aria-labelledby={dialogTitleId}
                aria-describedby={dialogDescId}
                className={styles.dialogCard}
                data-apsis-permission-confirm="true"
                data-target-preset={confirmPreset.value}
              >
                <h2 id={dialogTitleId} className={styles.dialogTitle}>
                  {SHIELD_ALERT_ICON}
                  <span>{t('permission.workspaceConfirmTitle')}</span>
                </h2>
                <p id={dialogDescId} className={styles.dialogDesc}>
                  {t('permission.workspaceConfirmDesc', { name: confirmLabel })}
                </p>
                <div className={styles.dialogActions}>
                  <button
                    type="button"
                    className={styles.dialogCancelBtn}
                    data-apsis-permission-cancel="true"
                    onClick={handleCancelCaution}
                  >
                    {t('permission.confirmCancel')}
                  </button>
                  <button
                    type="button"
                    className={styles.dialogAcceptBtn}
                    data-apsis-permission-accept="true"
                    disabled={disabled}
                    onClick={handleConfirmCaution}
                  >
                    {t('permission.confirmAccept')}
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  )
}

// ---------------------------------------------------------------------------
// DSH `conversation.input.permission` (`priority: -10`) adapter factory
// ---------------------------------------------------------------------------

export interface PermissionShieldSlotRuntimeProps {
  readonly sessionId?: string
  readonly locked?: boolean
  readonly useSession?: <R>(
    selector: (snapshot: { readonly blank?: boolean; readonly running?: boolean } | undefined) => R,
  ) => R
  readonly useProjection?: <R = unknown>(key: string, selector?: (value: unknown) => R) => R
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface PermissionShieldSlotFactoryDeps {
  readonly hooks: ApsisStoreHooks
  readonly resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate
  readonly runCommand?: (sessionId: string, commandLine: string) => Promise<unknown>
  /** Dynamic host permission catalog observable (from `ctx.remote.permissionPresets.catalog()`). */
  readonly permissionCatalogStore?: HostObservable<PermissionCatalogSnapshotLike>
  readonly loadPermissionCatalog?: () => void
  /** Optional static/synchronous options fallback when `permissionCatalogStore` is not supplied. */
  readonly getPermissionOptions?: () => readonly PermissionPresetOptionLike[] | undefined
  /** Confirmation timeout for host `permissions` projection convergence. Default: `2000`. */
  readonly projectionConfirmTimeoutMs?: number
}

const EMPTY_CATALOG_SNAPSHOT: PermissionCatalogSnapshotLike = Object.freeze({
  status: 'idle',
  options: [],
  error: null,
})
const NOOP_SUBSCRIBE = () => () => {}

export function createApsisPermissionShieldSlot(
  deps: PermissionShieldSlotFactoryDeps,
): (props: PermissionShieldSlotRuntimeProps) => ReactNode {
  function ApsisPermissionShieldSlotInner(props: PermissionShieldSlotRuntimeProps): ReactNode {
    const t = deps.resolveT(props.t)
    const sessionId = props.sessionId
    const sessionBlank =
      typeof props.useSession === 'function' ? Boolean(props.useSession(s => s?.blank)) : false
    const presetProjection =
      typeof props.useProjection === 'function'
        ? props.useProjection<string | null>('agentPreset', v => (typeof v === 'string' ? v : null))
        : null
    const permissionsProjection =
      typeof props.useProjection === 'function'
        ? props.useProjection<string | undefined>('permissions', v => {
            if (typeof v === 'string') return v
            if (
              v &&
              typeof v === 'object' &&
              typeof (v as PermissionsProjectionLike).currentValue === 'string'
            ) {
              return (v as PermissionsProjectionLike).currentValue
            }
            return undefined
          })
        : undefined

    const catalogStore = deps.permissionCatalogStore
    const subscribeCatalog = useCallback(
      (listener: () => void) =>
        catalogStore ? catalogStore.subscribe(listener) : NOOP_SUBSCRIBE(),
      [catalogStore],
    )
    const getCatalogSnapshot = useCallback(
      () => (catalogStore ? catalogStore.getSnapshot() : EMPTY_CATALOG_SNAPSHOT),
      [catalogStore],
    )
    const catalogSnapshot = useSyncExternalStore(
      subscribeCatalog,
      getCatalogSnapshot,
      getCatalogSnapshot,
    )

    useEffect(() => {
      if (catalogStore && catalogSnapshot.status === 'idle') {
        deps.loadPermissionCatalog?.()
      }
    }, [catalogStore, catalogSnapshot.status])

    const agentsSnapshot = deps.hooks.useAgents()
    const memorySnapshot = deps.hooks.useMemory()

    const agent = useMemo(
      () =>
        resolveSessionAgentView({
          sessionId,
          sessionBlank,
          presetProjection,
          agentsSnapshot,
          memorySnapshot,
        }),
      [sessionId, sessionBlank, presetProjection, agentsSnapshot, memorySnapshot],
    )

    const handleSelectPreset = useCallback(
      async (preset: string) => {
        if (!sessionId || !deps.runCommand) return
        return deps.runCommand(sessionId, `/permission ${preset}`)
      },
      [sessionId],
    )

    const customOptions = deps.getPermissionOptions?.()
    const useDynamicCatalog = Boolean(catalogStore) && customOptions === undefined
    const resolvedOptions = useDynamicCatalog
      ? catalogSnapshot.options
      : customOptions ?? DEFAULT_PERMISSION_PRESETS

    return (
      <ApsisPermissionShield
        modeKind={agent.modeKind}
        currentValue={permissionsProjection}
        options={resolvedOptions}
        catalogStatus={useDynamicCatalog ? catalogSnapshot.status : undefined}
        catalogError={useDynamicCatalog ? catalogSnapshot.error : null}
        onReloadCatalog={useDynamicCatalog ? deps.loadPermissionCatalog : undefined}
        locked={Boolean(props.locked)}
        requireProjectionConfirm={typeof props.useProjection === 'function'}
        projectionConfirmTimeoutMs={deps.projectionConfirmTimeoutMs}
        onSelectPreset={sessionId && deps.runCommand ? handleSelectPreset : undefined}
        t={t}
      />
    )
  }

  return function ApsisPermissionShieldSlot(props: PermissionShieldSlotRuntimeProps): ReactNode {
    const hookKey = `${Number(Boolean(props.sessionId))}:${Number(typeof props.useSession === 'function')}:${Number(typeof props.useProjection === 'function')}`
    return <ApsisPermissionShieldSlotInner key={hookKey} {...props} />
  }
}
