import {
  createElement,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import type { HostObservable } from '../shell/layout-store.js'
import { AnchoredPrismPopover } from '../prism/prism-popover.js'
import {
  resolveBridgedLocaleTranslate,
  resolveLiveSlotEntries,
  runBridgedEntryInject,
  type ModelSlotBridgeRegistryLike,
  type ModelSlotLocaleFaceLike,
  type ModelSlotStoredEntryLike,
} from '../prism/model-slot-bridge.js'
import { extractWorkspaceLabel } from './session-model.js'
import type { WorkspaceDeleteRequestOptions } from './workspace-actions.js'
import modalCss from './ApsisSessionActionModals.module.css'
import css from './ApsisWorkspacePicker.module.css'

const DIRECTORY_FLOW_SLOT_NAME = 'conversation.hero.workspace.directoryFlow'

export interface WorkspacePickerItemLike {
  readonly workspaceId: string
  readonly title?: string | null
  readonly path?: string | null
}

export interface WorkspacePickerSnapshotLike {
  readonly items?: readonly WorkspacePickerItemLike[]
  readonly phase?: string
}

export interface WorkspacePickerSlotOwnerProps {
  readonly open: boolean
  readonly anchorRef?: RefObject<HTMLElement | null>
  readonly selectedId?: string
  readonly onPick: (workspaceId: string) => void
  readonly onClose: () => void
  readonly useWorkspaces?: <S>(selector: (state: WorkspacePickerSnapshotLike) => S) => S
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

interface DirectoryFlowOwnerPropsLike {
  readonly open: boolean
  readonly busy: boolean
  readonly onPicked: (path: string) => void
  readonly onCancel: () => void
  readonly onError: (message: string) => void
}

export interface ApsisWorkspacePickerProps {
  readonly open: boolean
  readonly anchorRef?: RefObject<HTMLElement | null>
  readonly selectedId?: string
  readonly workspaces: readonly WorkspacePickerItemLike[]
  readonly listSettled?: boolean
  readonly onPick: (workspaceId: string) => void
  readonly onClose: () => void
  readonly onPickDirectoryNative?: () => Promise<string | null>
  readonly onCreateWorkspace?: (input: { readonly path: string }) => Promise<{
    readonly workspaceId?: string
    readonly workspace?: { readonly workspaceId?: string }
  } | null | undefined>
  readonly onRequestDeleteWorkspace?: (
    workspaceId: string,
    options?: WorkspaceDeleteRequestOptions,
  ) => void
  readonly directoryFlowEntry?: ModelSlotStoredEntryLike | null
  readonly directoryFlowCtx?: unknown
  readonly localeFace?: ModelSlotLocaleFaceLike
  readonly t?: ShellTranslate
}

const FOLDER_ICON = (
  <svg viewBox="0 0 24 24" className={css.folderIcon} aria-hidden="true">
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
  </svg>
)

const CHECK_ICON = (
  <svg viewBox="0 0 24 24" className={css.checkIcon} aria-hidden="true">
    <path d="M5 13l4 4L19 7" />
  </svg>
)

const PLUS_ICON = (
  <svg viewBox="0 0 24 24" className={css.addIcon} aria-hidden="true">
    <path d="M12 5v14M5 12h14" />
  </svg>
)

const DELETE_ICON = (
  <svg viewBox="0 0 24 24" className={css.deleteIcon} aria-hidden="true">
    <path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v6M14 11v6" />
  </svg>
)

function cx(...values: readonly (string | false | null | undefined)[]): string {
  return values.filter((v): v is string => Boolean(v)).join(' ')
}

function splitPathParts(path: string): readonly string[] {
  return path.split(/[\\/]+/).filter(part => part.length > 0)
}

/**
 * Computes compact distinguishing path suffixes when multiple workspaces share the same display title.
 */
export function computeWorkspacePathSuffixes(
  items: readonly { readonly id: string; readonly title: string; readonly path: string }[],
): ReadonlyMap<string, string> {
  const byTitle = new Map<string, Array<{ readonly id: string; readonly path: string }>>()
  for (const item of items) {
    const key = item.title.toLowerCase()
    const list = byTitle.get(key)
    if (list) {
      list.push({ id: item.id, path: item.path })
    } else {
      byTitle.set(key, [{ id: item.id, path: item.path }])
    }
  }

  const result = new Map<string, string>()
  for (const group of byTitle.values()) {
    if (group.length <= 1) continue
    const partsById = group.map(entry => ({
      id: entry.id,
      parts: splitPathParts(entry.path),
    }))
    for (const current of partsById) {
      if (current.parts.length <= 1) continue
      // Find the shallowest parent segment that differentiates this workspace from siblings.
      let suffix = current.parts[current.parts.length - 2] ?? ''
      for (let depth = 2; depth <= current.parts.length; depth += 1) {
        const candidate = current.parts.slice(current.parts.length - depth, -1).join('/')
        const conflicts = partsById.some(other => {
          if (other.id === current.id) return false
          const otherCand = other.parts
            .slice(Math.max(0, other.parts.length - depth), -1)
            .join('/')
          return otherCand.toLowerCase() === candidate.toLowerCase()
        })
        suffix = candidate
        if (!conflicts) break
      }
      if (suffix) {
        result.set(current.id, suffix)
      }
    }
  }
  return result
}

function BridgedDirectoryFlowHost({
  entry,
  flowOwner,
  localeFace,
}: {
  readonly entry: ModelSlotStoredEntryLike
  readonly flowOwner: DirectoryFlowOwnerPropsLike
  readonly localeFace?: ModelSlotLocaleFaceLike
}): ReactNode {
  const localeRevision = useSyncExternalStore(
    useCallback(
      (listener: () => void) => localeFace?.subscribe?.(listener) ?? (() => {}),
      [localeFace],
    ),
    () => localeFace?.getSnapshot?.()?.revision ?? 0,
    () => 0,
  )
  const injected = useMemo(
    () => runBridgedEntryInject(entry, 'root', undefined, undefined),
    [entry],
  )
  const translate = useMemo(
    () => resolveBridgedLocaleTranslate(localeFace, entry.locale, localeRevision),
    [localeFace, entry.locale, localeRevision],
  )
  const Component = entry.component as ComponentType<Record<string, unknown>> | undefined
  if (typeof Component !== 'function') return null
  return createElement(Component, {
    ...injected,
    ...flowOwner,
    ...(translate ? { t: translate } : {}),
  })
}

/**
 * Crystal-glass Apsis workspace picker taking over `conversation.hero.workspace` at `priority: -10`
 * (without re-declaring any child slots to avoid `SlotCore` conflicts).
 *
 * Exposes workspace switching, hover/focus workspace deletion (wired to the shared high-risk
 * `ApsisWorkspaceDeleteModal`), and "Add workspace…" via native OS folder picker with automatic
 * fallback to the registered `conversation.hero.workspace.directoryFlow` occupant.
 */
export function ApsisWorkspacePicker({
  open,
  anchorRef,
  selectedId,
  workspaces,
  listSettled = true,
  onPick,
  onClose,
  onPickDirectoryNative,
  onCreateWorkspace,
  onRequestDeleteWorkspace,
  directoryFlowEntry = null,
  directoryFlowCtx,
  localeFace,
  t: providedT,
}: ApsisWorkspacePickerProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const fallbackAnchorRef = useRef<HTMLElement | null>(null)
  const effectiveAnchorRef = anchorRef ?? fallbackAnchorRef

  const [flowOpen, setFlowOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [errorDialogOpen, setErrorDialogOpen] = useState(false)
  const errorTitleId = useId()
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (open) {
      setErrorMessage(null)
      setErrorDialogOpen(false)
    }
  }, [open])

  useEffect(() => {
    if (flowOpen && !directoryFlowEntry) {
      setFlowOpen(false)
    }
  }, [flowOpen, directoryFlowEntry])

  useEffect(() => {
    if (!errorDialogOpen || typeof document === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setErrorDialogOpen(false)
        setErrorMessage(null)
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [errorDialogOpen])

  const canAddWorkspace = Boolean(
    onCreateWorkspace && (directoryFlowEntry || onPickDirectoryNative),
  )

  const rows = useMemo(() => {
    const mapped = workspaces.map(ws => {
      const path = ws.path?.trim() ?? ''
      const title = extractWorkspaceLabel(path, ws.title, ws.workspaceId)
      return { id: ws.workspaceId, title, path }
    })
    const suffixes = computeWorkspacePathSuffixes(mapped)
    return mapped.map(item => ({
      ...item,
      suffix: suffixes.get(item.id),
    }))
  }, [workspaces])

  const showErrorModal = useCallback((message: string) => {
    setErrorMessage(message)
    setErrorDialogOpen(true)
  }, [])

  const adoptDirectory = useCallback(
    async (pickedPath: string) => {
      if (!onCreateWorkspace) return
      setBusy(true)
      setErrorMessage(null)
      setErrorDialogOpen(false)
      try {
        const created = await onCreateWorkspace({ path: pickedPath })
        if (!mountedRef.current) return
        const createdId = created?.workspaceId ?? created?.workspace?.workspaceId
        setFlowOpen(false)
        if (createdId) {
          onPick(createdId)
          onClose()
        } else {
          showErrorModal(t('workspace.picker.pickFailed'))
        }
      } catch (err) {
        if (!mountedRef.current) return
        setFlowOpen(false)
        showErrorModal(
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : t('workspace.picker.pickFailed'),
        )
      } finally {
        if (mountedRef.current) setBusy(false)
      }
    },
    [onCreateWorkspace, onPick, onClose, showErrorModal, t],
  )

  const handleAddWorkspace = useCallback(async () => {
    if (busy || !onCreateWorkspace) return
    setErrorMessage(null)
    setErrorDialogOpen(false)

    // Mirror upstream `WorkspacePickFlow`: ALWAYS prefer the bridged `directoryFlow` occupant
    // (`NativeDirectoryFlow` on Desktop/Electron, `BrowseDirectoryFlow` on Web) before falling
    // back to a raw `onPickDirectoryNative` callback in standalone/unit contexts.
    if (directoryFlowEntry) {
      onClose()
      setFlowOpen(true)
      return
    }

    if (typeof onPickDirectoryNative === 'function') {
      setBusy(true)
      let pickedPath: string | null = null
      let pickFailed = false
      try {
        pickedPath = await onPickDirectoryNative()
      } catch {
        pickFailed = true
      } finally {
        if (mountedRef.current) setBusy(false)
      }
      if (!mountedRef.current) return

      onClose()
      if (pickFailed) {
        showErrorModal(t('workspace.picker.pickFailed'))
        return
      }
      if (pickedPath) {
        await adoptDirectory(pickedPath)
      }
      return
    }

    onClose()
    showErrorModal(t('workspace.picker.pickFailed'))
  }, [
    busy,
    onCreateWorkspace,
    directoryFlowEntry,
    onPickDirectoryNative,
    onClose,
    adoptDirectory,
    showErrorModal,
    t,
  ])

  // Mirror native DSH convenience: when 0 workspaces exist and the list is settled, opening
  // the picker goes straight into adding a workspace instead of forcing an extra click.
  const autoAddTriggeredRef = useRef(false)
  useEffect(() => {
    if (!open) {
      autoAddTriggeredRef.current = false
      return
    }
    if (listSettled && rows.length === 0 && canAddWorkspace && !busy && !autoAddTriggeredRef.current) {
      autoAddTriggeredRef.current = true
      void handleAddWorkspace()
    }
  }, [open, listSettled, rows.length, canAddWorkspace, busy, handleAddWorkspace])

  const flowOwner = useMemo<DirectoryFlowOwnerPropsLike>(
    () => ({
      open: flowOpen,
      busy,
      onPicked: path => {
        void adoptDirectory(path)
      },
      onCancel: () => {
        setFlowOpen(false)
      },
      onError: message => {
        setFlowOpen(false)
        showErrorModal(message.trim() || t('workspace.picker.pickFailed'))
      },
    }),
    [flowOpen, busy, adoptDirectory, showErrorModal, t],
  )

  const showPopover = open && (rows.length > 0 || !listSettled || !canAddWorkspace)

  return (
    <>
      <AnchoredPrismPopover
        open={showPopover}
        anchorRef={effectiveAnchorRef}
        side="bottom"
        align="start"
        role="menu"
        ariaLabel={t('workspace.picker.menuLabel')}
        className={css.popover}
        dataTestAttr="workspace-picker"
        onClose={onClose}
      >
        <div className={css.list} data-apsis-workspace-picker-list="true">
          {rows.length === 0 ? (
            <div className={css.empty}>{t('workspace.picker.empty')}</div>
          ) : (
            rows.map(row => {
              const isSelected = Boolean(selectedId && row.id === selectedId)
              return (
                <div
                  key={row.id}
                  className={cx(css.row, isSelected && css.rowSelected)}
                  data-apsis-workspace-picker-row={row.id}
                  data-selected={isSelected ? 'true' : 'false'}
                >
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={isSelected}
                    className={css.rowSelectBtn}
                    title={row.path || row.title}
                    disabled={busy}
                    onClick={() => {
                      onPick(row.id)
                      onClose()
                    }}
                  >
                    {FOLDER_ICON}
                    <span className={css.labelGroup}>
                      <span className={css.title}>{row.title}</span>
                      {row.suffix && <span className={css.suffix}>{row.suffix}</span>}
                    </span>
                  </button>

                  {(isSelected || onRequestDeleteWorkspace) && (
                    <div className={css.rowTrailing}>
                      {isSelected && (
                        <span className={css.checkWrap} aria-hidden="true">
                          {CHECK_ICON}
                        </span>
                      )}
                      {onRequestDeleteWorkspace && (
                        <button
                          type="button"
                          className={css.deleteBtn}
                          data-apsis-workspace-picker-delete={row.id}
                          aria-label={t('workspace.picker.deleteTooltip', { name: row.title })}
                          title={t('workspace.picker.deleteTooltip', { name: row.title })}
                          disabled={busy}
                          onClick={event => {
                            event.stopPropagation()
                            onClose()
                            // Bridge owns post-deletion workspace recovery (`openWorkspace`) so we do NOT
                            // re-invoke `onPick` (which triggers DSH draft/attachment migration across sessions).
                            onRequestDeleteWorkspace(row.id)
                          }}
                        >
                          {DELETE_ICON}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>

        {errorMessage && (
          <div className={css.errorNotice} role="alert" data-apsis-workspace-picker-error="true">
            {errorMessage}
          </div>
        )}

        {canAddWorkspace && (
          <>
            <div className={css.divider} role="separator" />
            <button
              type="button"
              role="menuitem"
              className={css.addBtn}
              data-apsis-workspace-picker-add="true"
              disabled={busy}
              onClick={() => {
                void handleAddWorkspace()
              }}
            >
              {PLUS_ICON}
              <span>{t('workspace.picker.add')}</span>
            </button>
          </>
        )}
      </AnchoredPrismPopover>

      {directoryFlowEntry && flowOpen && (
        <BridgedDirectoryFlowHost
          entry={directoryFlowEntry}
          flowOwner={flowOwner}
          localeFace={localeFace}
        />
      )}

      {errorDialogOpen && errorMessage && (() => {
        const errorNode = (
          <div
            className={modalCss.dialogBackdrop}
            data-apsis-modal-backdrop="true"
            data-apsis-workspace-picker-error-backdrop="true"
            onClick={event => {
              if (event.target === event.currentTarget) {
                setErrorDialogOpen(false)
                setErrorMessage(null)
              }
            }}
          >
            <div
              role="alertdialog"
              aria-modal="true"
              aria-labelledby={errorTitleId}
              className={modalCss.dialogCard}
              data-apsis-workspace-picker-error-dialog="true"
            >
              <h3 id={errorTitleId} className={modalCss.dialogTitle}>
                {t('workspace.picker.errorTitle')}
              </h3>
              <p className={modalCss.dialogError} role="alert" data-apsis-workspace-picker-error="true">
                {errorMessage}
              </p>
              <div className={modalCss.dialogActions}>
                <button
                  type="button"
                  className={modalCss.dialogCancelBtn}
                  onClick={() => {
                    setErrorDialogOpen(false)
                    setErrorMessage(null)
                  }}
                >
                  {t('workspace.delete.cancel')}
                </button>
                {canAddWorkspace && (
                  <button
                    type="button"
                    className={modalCss.dialogConfirmBtn}
                    data-apsis-workspace-picker-retry="true"
                    disabled={busy}
                    onClick={() => {
                      void handleAddWorkspace()
                    }}
                  >
                    {t('workspace.picker.retry')}
                  </button>
                )}
              </div>
            </div>
          </div>
        )
        return typeof document !== 'undefined' && document.body
          ? createPortal(errorNode, document.body)
          : errorNode
      })()}
    </>
  )
}

export interface CreateApsisWorkspacePickerSlotDeps {
  readonly ctx: {
    get?(name: string): unknown
    readonly slots?: ModelSlotBridgeRegistryLike
    readonly locale?: ModelSlotLocaleFaceLike
  }
  readonly onRequestDeleteWorkspace: (
    workspaceId: string,
    options?: WorkspaceDeleteRequestOptions,
  ) => void
  readonly resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate
}

function readOptionalService<T>(ctx: CreateApsisWorkspacePickerSlotDeps['ctx'], name: string): T | undefined {
  try {
    if (typeof ctx.get === 'function') {
      return ctx.get(name) as T | undefined
    }
  } catch {
    return undefined
  }
  return undefined
}

const EMPTY_SNAPSHOT: WorkspacePickerSnapshotLike = Object.freeze({ items: [], phase: 'ready' })

/**
 * Factory creating the `conversation.hero.workspace` slot occupant (`priority: -10`).
 * Zero child-slot re-declaration; safely bridges `conversation.hero.workspace.directoryFlow`
 * when native `uiWorkspace.pickDirectory()` is unavailable.
 */
export function createApsisWorkspacePickerSlot(
  deps: CreateApsisWorkspacePickerSlotDeps,
): ComponentType<WorkspacePickerSlotOwnerProps> {
  return function ApsisWorkspacePickerSlot(props: WorkspacePickerSlotOwnerProps): ReactNode {
    const t = deps.resolveT(props.t)
    const workspacesSvc = readOptionalService<{
      readonly list?: HostObservable<WorkspacePickerSnapshotLike>
      create?(input: { readonly path: string }): Promise<{
        readonly workspaceId?: string
        readonly workspace?: { readonly workspaceId?: string }
      }>
    }>(deps.ctx, 'workspaces')
    const uiWorkspaceSvc = readOptionalService<{
      pickDirectory?(): Promise<string | null>
    }>(deps.ctx, 'uiWorkspace')

    const snapshot = useSyncExternalStore(
      useCallback(
        (listener: () => void) => workspacesSvc?.list?.subscribe?.(listener) ?? (() => {}),
        [workspacesSvc],
      ),
      () => workspacesSvc?.list?.getSnapshot?.() ?? EMPTY_SNAPSHOT,
      () => workspacesSvc?.list?.getSnapshot?.() ?? EMPTY_SNAPSHOT,
    )

    const directoryFlowVersion = useSyncExternalStore(
      useCallback(
        (listener: () => void) =>
          deps.ctx.slots?.subscribe?.(DIRECTORY_FLOW_SLOT_NAME, listener) ?? (() => {}),
        [],
      ),
      () => deps.ctx.slots?.getVersion?.(DIRECTORY_FLOW_SLOT_NAME) ?? 0,
      () => 0,
    )

    const directoryFlowEntry = useMemo(() => {
      void directoryFlowVersion
      const entries = resolveLiveSlotEntries(deps.ctx.slots, DIRECTORY_FLOW_SLOT_NAME, 'single')
      return entries[0] ?? null
    }, [directoryFlowVersion])

    const handlePickNative = useMemo(
      () =>
        typeof uiWorkspaceSvc?.pickDirectory === 'function'
          ? () => uiWorkspaceSvc.pickDirectory!()
          : undefined,
      [uiWorkspaceSvc],
    )

    const handleCreateWorkspace = useMemo(
      () =>
        typeof workspacesSvc?.create === 'function'
          ? (input: { readonly path: string }) => workspacesSvc.create!(input)
          : undefined,
      [workspacesSvc],
    )

    return (
      <ApsisWorkspacePicker
        open={props.open}
        anchorRef={props.anchorRef}
        selectedId={props.selectedId}
        workspaces={snapshot.items ?? []}
        listSettled={snapshot.phase !== 'pending'}
        onPick={props.onPick}
        onClose={props.onClose}
        onPickDirectoryNative={handlePickNative}
        onCreateWorkspace={handleCreateWorkspace}
        onRequestDeleteWorkspace={deps.onRequestDeleteWorkspace}
        directoryFlowEntry={directoryFlowEntry}
        directoryFlowCtx={deps.ctx}
        localeFace={deps.ctx.locale}
        t={t}
      />
    )
  }
}
