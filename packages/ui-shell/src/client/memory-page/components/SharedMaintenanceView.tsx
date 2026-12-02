import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { ShellTranslate } from '../../i18n.js'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsEmptyState,
  SettingsInput,
  SettingsSectionHeader,
  SettingsSegment,
} from '../../settings/components/SettingsControls.js'
import {
  isMemoryCasConflictError,
  type ApsisMemoryBrowserItemLike,
  type ApsisMemoryPageAdapter,
  type ApsisMemoryTombstoneEntryLike,
} from '../types.js'
import {
  formatErrorMessage,
  formatMemoryTimestamp,
  MemoryConfirmModal,
  MemoryFileInspectorDrawer,
  memorySourceLabelKey,
  MemoryTextarea,
  useMemoryPageState,
} from './MemoryPageShared.js'
import css from './SharedMaintenanceView.module.css'

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

const SHARED_PAGE_LIMIT = 50
const TOMBSTONES_LIMIT = 80
const TRANSIENT_NOTICE_DISMISS_MS = 3500

export interface SharedMaintenanceViewProps {
  readonly adapter: ApsisMemoryPageAdapter
  readonly t: ShellTranslate
}

interface NoticeState {
  readonly tone: 'info' | 'warn' | 'danger' | 'success'
  readonly message: string
}

export function SharedMaintenanceView({ adapter, t }: SharedMaintenanceViewProps): ReactNode {
  const state = useMemoryPageState(adapter)
  const { memoryAvailable, memoryEnabled, memorySnapshot, activeAgentId } = state
  const revision = memorySnapshot?.revision ?? 0

  // Shared facts list state
  const [facts, setFacts] = useState<readonly ApsisMemoryBrowserItemLike[]>([])
  const [factsHasMore, setFactsHasMore] = useState(false)
  const [factsLoading, setFactsLoading] = useState(false)
  const [factsLoadingMore, setFactsLoadingMore] = useState(false)
  const [factsError, setFactsError] = useState<string | null>(null)

  // Add shared fact form
  const [addText, setAddText] = useState('')
  const [addBusy, setAddBusy] = useState(false)
  const [notice, setNotice] = useState<NoticeState | null>(null)

  // Inline edit + CAS conflict state
  const [editingItem, setEditingItem] = useState<ApsisMemoryBrowserItemLike | null>(null)
  const [editText, setEditText] = useState('')
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)
  const [editCasConflict, setEditCasConflict] = useState(false)

  // Forget confirmation modal
  const [forgetTarget, setForgetTarget] = useState<ApsisMemoryBrowserItemLike | null>(null)
  const [forgetReason, setForgetReason] = useState('')
  const [forgetBusy, setForgetBusy] = useState(false)
  const [forgetError, setForgetError] = useState<string | null>(null)

  // Conflict file viewer drawer
  const [conflictDrawerPath, setConflictDrawerPath] = useState<string | null>(null)

  // Tombstones state
  const [tombstoneScope, setTombstoneScope] = useState<'shared' | 'agent'>('shared')
  const [tombstones, setTombstones] = useState<readonly ApsisMemoryTombstoneEntryLike[]>([])
  const [tombstonesTotal, setTombstonesTotal] = useState(0)
  const [tombstonesLoading, setTombstonesLoading] = useState(false)
  const [tombstonesError, setTombstonesError] = useState<string | null>(null)

  // Auto-dismiss transient success/info notices after 3500ms; keep warn/danger persistent
  useEffect(() => {
    if (!notice || (notice.tone !== 'success' && notice.tone !== 'info')) return
    const timer = setTimeout(() => {
      setNotice(prev => (prev === notice ? null : prev))
    }, TRANSIENT_NOTICE_DISMISS_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [notice])

  const factsReqRef = useRef(0)
  const tombstonesReqRef = useRef(0)
  const loadedLimitRef = useRef(SHARED_PAGE_LIMIT)

  const loadFacts = useCallback(
    async (opts?: { readonly append?: boolean; readonly keepCount?: boolean }) => {
      if (!memoryAvailable) return
      const append = Boolean(opts?.append)
      const reqId = ++factsReqRef.current

      if (append) {
        setFactsLoadingMore(true)
      } else {
        setFactsLoading(true)
        setFactsError(null)
      }

      const offset = append ? facts.length : 0
      const limit = append
        ? SHARED_PAGE_LIMIT
        : opts?.keepCount
          ? Math.max(SHARED_PAGE_LIMIT, loadedLimitRef.current)
          : SHARED_PAGE_LIMIT

      try {
        const res = await adapter.memory.listItems({
          scope: 'shared',
          offset,
          limit,
        })
        if (reqId !== factsReqRef.current) return
        setFacts(prev => {
          if (!append) {
            loadedLimitRef.current = Math.max(SHARED_PAGE_LIMIT, res.items.length)
            return res.items
          }
          const seen = new Set(prev.map(i => i.itemId))
          const merged = [...prev, ...res.items.filter(i => !seen.has(i.itemId))]
          loadedLimitRef.current = Math.max(SHARED_PAGE_LIMIT, merged.length)
          return merged
        })
        setFactsHasMore(res.hasMore)
      } catch (err) {
        if (reqId !== factsReqRef.current) return
        setFactsError(formatErrorMessage(err))
      } finally {
        if (reqId === factsReqRef.current) {
          setFactsLoading(false)
          setFactsLoadingMore(false)
        }
      }
    },
    [adapter, facts.length, memoryAvailable],
  )

  const loadTombstones = useCallback(async () => {
    if (!memoryAvailable) return
    const reqId = ++tombstonesReqRef.current
    setTombstonesLoading(true)
    setTombstonesError(null)
    try {
      const res = await adapter.memory.listTombstones({
        scope: tombstoneScope,
        ...(tombstoneScope === 'agent' ? { agentId: activeAgentId } : {}),
        limit: TOMBSTONES_LIMIT,
      })
      if (reqId !== tombstonesReqRef.current) return
      setTombstones(res.entries)
      setTombstonesTotal(res.total)
    } catch (err) {
      if (reqId !== tombstonesReqRef.current) return
      setTombstonesError(formatErrorMessage(err))
    } finally {
      if (reqId === tombstonesReqRef.current) {
        setTombstonesLoading(false)
      }
    }
  }, [activeAgentId, adapter, memoryAvailable, tombstoneScope])

  useEffect(() => {
    if (!memoryAvailable) return
    const reqId = ++factsReqRef.current
    setFactsLoading(true)
    setFactsError(null)
    void adapter.memory
      .listItems({
        scope: 'shared',
        offset: 0,
        limit: Math.max(SHARED_PAGE_LIMIT, loadedLimitRef.current),
      })
      .then(res => {
        if (reqId !== factsReqRef.current) return
        setFacts(res.items)
        setFactsHasMore(res.hasMore)
        setFactsLoading(false)
      })
      .catch(err => {
        if (reqId !== factsReqRef.current) return
        setFactsError(formatErrorMessage(err))
        setFactsLoading(false)
      })
  }, [adapter, memoryAvailable, revision])

  useEffect(() => {
    void loadTombstones()
  }, [loadTombstones, revision])

  const handleAddFact = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (!memoryEnabled || addBusy) return
    const trimmed = addText.trim()
    if (!trimmed) return

    setAddBusy(true)
    setNotice(null)
    try {
      const res = await adapter.memory.rememberItem({
        text: trimmed,
        category: 'shared_facts',
      })
      if (!res.saved) {
        if (res.rejectedReason === 'blocked_by_tombstone') {
          setNotice({ tone: 'warn', message: t('memoryPage.memories.addBlockedByTombstone') })
        } else {
          setNotice({ tone: 'danger', message: res.hint || t('settings.common.errorPrefix') })
        }
        return
      }
      if (res.deduplicated) {
        setNotice({ tone: 'info', message: t('memoryPage.memories.addDeduplicated') })
      } else if (res.redactedSecrets && res.redactedSecrets > 0) {
        setNotice({
          tone: 'warn',
          message: t('memoryPage.memories.addRedactedSecrets', { count: res.redactedSecrets }),
        })
      } else {
        setNotice({ tone: 'success', message: t('memoryPage.common.saved') })
      }
      setAddText('')
      await loadFacts({ keepCount: true })
    } catch (err) {
      setNotice({ tone: 'danger', message: formatErrorMessage(err) })
    } finally {
      setAddBusy(false)
    }
  }

  const startEdit = (item: ApsisMemoryBrowserItemLike): void => {
    setEditingItem(item)
    setEditText(item.text)
    setEditError(null)
    setEditCasConflict(false)
  }

  const cancelEdit = (): void => {
    setEditingItem(null)
    setEditText('')
    setEditError(null)
    setEditCasConflict(false)
  }

  const handleSaveEdit = async (): Promise<void> => {
    if (!editingItem || !memoryEnabled || editBusy) return
    const trimmed = editText.trim()
    if (!trimmed) return

    setEditBusy(true)
    setEditError(null)
    setEditCasConflict(false)
    setNotice(null)
    try {
      const res = await adapter.memory.updateItem({
        itemId: editingItem.itemId,
        text: trimmed,
        scope: 'shared',
        expectedFileMtimeMs: editingItem.fileMtimeMs,
        ...(editingItem.fileSha256 ? { expectedFileSha256: editingItem.fileSha256 } : {}),
        pinned: editingItem.pinned,
      })
      if (res.derivedRefreshDegraded) {
        setNotice({
          tone: 'warn',
          message:
            res.redactedSecrets && res.redactedSecrets > 0
              ? `${t('memoryPage.memories.derivedDegraded')} · ${t('memoryPage.memories.addRedactedSecrets', { count: res.redactedSecrets })}`
              : t('memoryPage.memories.derivedDegraded'),
        })
      } else if (res.redactedSecrets && res.redactedSecrets > 0) {
        setNotice({
          tone: 'warn',
          message: t('memoryPage.memories.addRedactedSecrets', { count: res.redactedSecrets }),
        })
      } else {
        setNotice({ tone: 'success', message: t('memoryPage.common.saved') })
      }
      cancelEdit()
      await loadFacts({ keepCount: true })
    } catch (err) {
      if (isMemoryCasConflictError(err)) {
        setEditCasConflict(true)
      } else {
        setEditError(formatErrorMessage(err))
      }
    } finally {
      setEditBusy(false)
    }
  }

  const handleCasReload = async (): Promise<void> => {
    const targetId = editingItem?.itemId
    setEditCasConflict(false)
    setEditError(null)
    const reqId = ++factsReqRef.current
    setFactsLoading(true)
    try {
      const res = await adapter.memory.listItems({
        scope: 'shared',
        offset: 0,
        limit: Math.max(SHARED_PAGE_LIMIT, loadedLimitRef.current),
      })
      if (reqId !== factsReqRef.current) return
      setFacts(res.items)
      setFactsHasMore(res.hasMore)
      if (targetId) {
        const refreshed = res.items.find(i => i.itemId === targetId)
        if (refreshed) {
          setEditingItem(refreshed)
          setEditText(refreshed.text)
        } else {
          cancelEdit()
        }
      }
    } catch (err) {
      if (reqId !== factsReqRef.current) return
      setFactsError(formatErrorMessage(err))
    } finally {
      if (reqId === factsReqRef.current) {
        setFactsLoading(false)
      }
    }
  }

  const handleConfirmForget = async (): Promise<void> => {
    if (!forgetTarget || forgetBusy) return
    setForgetBusy(true)
    setForgetError(null)
    try {
      const res = await adapter.memory.forgetItem(forgetTarget.itemId, {
        scope: 'shared',
        ...(forgetReason.trim() ? { reason: forgetReason.trim() } : {}),
      })
      if (!res.found) {
        setForgetError(t('memoryPage.shared.forgetNotFound'))
        return
      }
      if (editingItem?.itemId === forgetTarget.itemId) {
        cancelEdit()
      }
      setForgetTarget(null)
      setForgetReason('')
      await Promise.all([loadFacts({ keepCount: true }), loadTombstones()])
    } catch (err) {
      setForgetError(formatErrorMessage(err))
    } finally {
      setForgetBusy(false)
    }
  }

  const conflictFiles = memorySnapshot?.conflictFiles ?? []
  const duplicateEntries = useMemo(() => {
    const out: Array<{ readonly agentId: string; readonly ids: readonly string[] }> = []
    const agentsMap = memorySnapshot?.agents
    if (!agentsMap) return out
    for (const [id, view] of Object.entries(agentsMap)) {
      if (view.duplicateItemIds && view.duplicateItemIds.length > 0) {
        out.push({ agentId: id, ids: view.duplicateItemIds })
      }
    }
    return out
  }, [memorySnapshot?.agents])

  if (!memoryAvailable) {
    return <SettingsEmptyState message={t('memoryPage.unavailable.memory')} />
  }

  return (
    <div className={css.root} data-testid="shared-maintenance-view">
      <SettingsSectionHeader
        title={t('memoryPage.shared.title')}
        subtitle={t('memoryPage.shared.subtitle')}
        actions={
          <SettingsButton
            size="sm"
            variant="ghost"
            onClick={() => void Promise.all([loadFacts({ keepCount: true }), loadTombstones()])}
          >
            {t('memoryPage.common.refresh')}
          </SettingsButton>
        }
      />

      {/* Shared Public Facts Card */}
      <SettingsCard title={t('memoryPage.shared.factsTitle')} data-testid="shared-facts-card">
        <form className={css.addForm} onSubmit={event => void handleAddFact(event)}>
          <div className={css.addInputWrap}>
            <SettingsInput
              disabled={!memoryEnabled || addBusy}
              value={addText}
              placeholder={t('memoryPage.shared.addPlaceholder')}
              aria-label={t('memoryPage.shared.addPlaceholder')}
              data-testid="shared-fact-add-input"
              onChange={event => setAddText(event.target.value)}
            />
          </div>
          <SettingsButton
            type="submit"
            size="sm"
            variant="primary"
            disabled={!memoryEnabled || addBusy || !addText.trim()}
            data-testid="shared-fact-add-submit"
          >
            {addBusy ? t('memoryPage.common.saving') : t('memoryPage.memories.addSubmit')}
          </SettingsButton>
        </form>

        {!memoryEnabled && (
          <p className={css.subtleHint}>{t('memoryPage.memories.addDisabledHint')}</p>
        )}

        {notice && (
          <SettingsBanner
            tone={notice.tone}
            data-testid="shared-notice-banner"
            action={
              <SettingsButton
                size="sm"
                variant="ghost"
                data-testid="shared-notice-dismiss"
                onClick={() => setNotice(null)}
              >
                {t('memoryPage.memories.dismissNotice')}
              </SettingsButton>
            }
          >
            {notice.message}
          </SettingsBanner>
        )}

        {factsError && (
          <SettingsBanner
            tone="danger"
            action={
              <SettingsButton size="sm" variant="default" onClick={() => void loadFacts()}>
                {t('memoryPage.common.retry')}
              </SettingsButton>
            }
          >
            {factsError}
          </SettingsBanner>
        )}

        {factsLoading && facts.length === 0 ? (
          <SettingsEmptyState message={t('memoryPage.common.loading')} />
        ) : facts.length === 0 ? (
          <SettingsEmptyState message={t('memoryPage.shared.emptyFacts')} />
        ) : (
          <div className={css.factList}>
            {facts.map(item => {
              const isEditing = editingItem?.itemId === item.itemId
              const proofCount = Math.max(item.proofCount, item.src.length)

              return (
                <article
                  key={item.itemId}
                  className={cx(css.factRow, item.pinned && css.factRowPinned)}
                  data-testid={`shared-fact-${item.itemId}`}
                >
                  <div className={css.factTop}>
                    <div className={css.factMain}>
                      <p className={css.factText}>{item.text}</p>
                      <div className={css.factMeta}>
                        <span>{t(memorySourceLabelKey(item.sourceKind))}</span>
                        {item.since && (
                          <span>{t('memoryPage.memories.meta.since', { date: item.since })}</span>
                        )}
                        {proofCount > 0 && (
                          <span>{t('memoryPage.memories.meta.proof', { count: proofCount })}</span>
                        )}
                      </div>
                    </div>

                    <div className={css.factActions}>
                      <SettingsButton
                        size="sm"
                        variant="ghost"
                        disabled={!memoryEnabled || isEditing}
                        onClick={() => startEdit(item)}
                      >
                        {t('memoryPage.memories.action.edit')}
                      </SettingsButton>
                      <SettingsButton
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setForgetTarget(item)
                          setForgetReason('')
                          setForgetError(null)
                        }}
                      >
                        {t('memoryPage.memories.action.forget')}
                      </SettingsButton>
                    </div>
                  </div>

                  {isEditing && (
                    <div className={css.inlineEditor}>
                      <MemoryTextarea
                        rows={3}
                        disabled={editBusy}
                        value={editText}
                        placeholder={t('memoryPage.memories.editPlaceholder')}
                        aria-label={t('memoryPage.memories.editPlaceholder')}
                        onChange={event => setEditText(event.target.value)}
                      />

                      {editCasConflict && (
                        <SettingsBanner
                          tone="warn"
                          action={
                            <SettingsButton
                              size="sm"
                              variant="default"
                              onClick={() => void handleCasReload()}
                            >
                              {t('memoryPage.memories.casConflictReload')}
                            </SettingsButton>
                          }
                        >
                          {`${t('memoryPage.memories.casConflictTitle')} — ${t('memoryPage.memories.casConflictDesc')}`}
                        </SettingsBanner>
                      )}

                      {editError && <SettingsBanner tone="danger">{editError}</SettingsBanner>}

                      <div className={css.inlineEditorActions}>
                        <SettingsButton
                          size="sm"
                          variant="ghost"
                          disabled={editBusy}
                          onClick={cancelEdit}
                        >
                          {t('memoryPage.common.cancel')}
                        </SettingsButton>
                        <SettingsButton
                          size="sm"
                          variant="default"
                          disabled={editBusy || !editText.trim()}
                          onClick={() => void handleSaveEdit()}
                        >
                          {editBusy
                            ? t('memoryPage.common.saving')
                            : t('memoryPage.common.save')}
                        </SettingsButton>
                      </div>
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        )}

        {factsHasMore && (
          <div className={css.paginationRow}>
            <SettingsButton
              size="sm"
              variant="default"
              disabled={factsLoadingMore}
              onClick={() => void loadFacts({ append: true })}
            >
              {factsLoadingMore ? t('memoryPage.common.loading') : t('memoryPage.common.loadMore')}
            </SettingsButton>
          </div>
        )}
      </SettingsCard>

      {/* Conflict Files & Duplicate IDs Card */}
      <SettingsCard
        title={t('memoryPage.shared.conflictsTitle')}
        data-testid="shared-conflicts-card"
      >
        {conflictFiles.length === 0 && duplicateEntries.length === 0 ? (
          <SettingsEmptyState message={t('memoryPage.shared.conflictsEmpty')} />
        ) : (
          <>
            {conflictFiles.length > 0 && (
              <>
                <p className={css.subtleHint}>{t('memoryPage.shared.conflictsHint')}</p>
                <div className={css.conflictList}>
                  {conflictFiles.map(relPath => (
                    <button
                      key={relPath}
                      type="button"
                      className={css.conflictBtn}
                      onClick={() => setConflictDrawerPath(relPath)}
                      data-testid={`shared-conflict-file-${relPath}`}
                    >
                      <span className={css.conflictPath}>{relPath}</span>
                      <SettingsBadge tone="warn">
                        {t('memoryPage.memories.filesDrawer.kind.conflict')}
                      </SettingsBadge>
                    </button>
                  ))}
                </div>
              </>
            )}

            {duplicateEntries.map(entry => (
              <SettingsBanner key={entry.agentId} tone="warn">
                {t('memoryPage.shared.duplicatesLabel', {
                  agentId: entry.agentId,
                  ids: entry.ids.join(', '),
                })}
              </SettingsBanner>
            ))}
          </>
        )}
      </SettingsCard>

      {/* Forgotten Tombstones Card */}
      <SettingsCard
        title={t('memoryPage.shared.tombstonesTitle')}
        description={t('memoryPage.shared.tombstonesDesc')}
        actions={
          tombstonesTotal > 0 ? (
            <SettingsBadge tone="neutral">
              {t('memoryPage.common.count', { count: tombstonesTotal })}
            </SettingsBadge>
          ) : undefined
        }
        data-testid="shared-tombstones-card"
      >
        <div className={css.tombstoneToolbar}>
          <SettingsSegment<'shared' | 'agent'>
            compact
            value={tombstoneScope}
            ariaLabel={t('memoryPage.shared.tombstonesTitle')}
            options={[
              { value: 'shared', label: t('memoryPage.shared.tombstonesScopeShared') },
              { value: 'agent', label: t('memoryPage.shared.tombstonesScopeAgent') },
            ]}
            onChange={next => setTombstoneScope(next)}
          />
          <SettingsButton
            size="sm"
            variant="ghost"
            disabled={tombstonesLoading}
            onClick={() => void loadTombstones()}
          >
            {t('memoryPage.common.refresh')}
          </SettingsButton>
        </div>

        {tombstonesError && <SettingsBanner tone="danger">{tombstonesError}</SettingsBanner>}

        {tombstonesLoading && tombstones.length === 0 ? (
          <SettingsEmptyState message={t('memoryPage.common.loading')} />
        ) : tombstones.length === 0 ? (
          <SettingsEmptyState message={t('memoryPage.shared.tombstonesEmpty')} />
        ) : (
          <div className={css.tombstoneList}>
            {tombstones.map(entry => (
              <div key={entry.tombstoneId} className={css.tombstoneRow}>
                <div className={css.tombstoneTop}>
                  <span className={css.tombstoneId}>{entry.tombstoneId}</span>
                  <span className={css.tombstoneDate}>
                    {formatMemoryTimestamp(entry.createdAt)}
                  </span>
                </div>
                {entry.reason && <p className={css.tombstoneReason}>{entry.reason}</p>}
                {(entry.tokenFingerprint.length > 0 || entry.srcAnchors.length > 0) && (
                  <div className={css.tokenChipList}>
                    {entry.tokenFingerprint.map(tok => (
                      <span key={tok} className={css.tokenChip}>
                        {tok}
                      </span>
                    ))}
                    {entry.srcAnchors.map(anchor => (
                      <span key={anchor} className={css.tokenChip}>
                        {anchor}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </SettingsCard>

      {/* Storage & Watcher Status Card */}
      {memorySnapshot && (
        <SettingsCard
          title={t('memoryPage.shared.storageTitle')}
          actions={
            <SettingsBadge tone={memorySnapshot.watcherActive ? 'success' : 'neutral'} dot>
              {memorySnapshot.watcherActive
                ? t('memoryPage.shared.watcherActive')
                : t('memoryPage.shared.watcherInactive')}
            </SettingsBadge>
          }
          data-testid="shared-storage-card"
        >
          {(memorySnapshot.memoryRootDir || memorySnapshot.externalIndexDir) && (
            <div className={css.pathList}>
              {memorySnapshot.memoryRootDir && (
                <div className={css.pathRow}>
                  <span className={css.pathLabel}>{t('settings.memory.paths.rootDir')}</span>
                  <div className={css.pathValue}>{memorySnapshot.memoryRootDir}</div>
                </div>
              )}
              {memorySnapshot.externalIndexDir && (
                <div className={css.pathRow}>
                  <span className={css.pathLabel}>{t('settings.memory.paths.indexDir')}</span>
                  <div className={css.pathValue}>{memorySnapshot.externalIndexDir}</div>
                </div>
              )}
            </div>
          )}
        </SettingsCard>
      )}

      {/* Forget Confirmation Modal */}
      <MemoryConfirmModal
        open={forgetTarget !== null}
        title={t('memoryPage.memories.forgetDialog.title')}
        description={t('memoryPage.memories.forgetDialog.desc')}
        confirmLabel={t('memoryPage.memories.forgetDialog.confirm')}
        busyLabel={t('memoryPage.memories.forgetDialog.forgetting')}
        cancelLabel={t('memoryPage.common.cancel')}
        confirmVariant="danger"
        busy={forgetBusy}
        error={forgetError}
        inputLabel={t('memoryPage.memories.forgetDialog.reasonLabel')}
        inputPlaceholder={t('memoryPage.memories.forgetDialog.reasonPlaceholder')}
        inputValue={forgetReason}
        onInputChange={setForgetReason}
        onConfirm={() => void handleConfirmForget()}
        onCancel={() => {
          setForgetTarget(null)
          setForgetReason('')
          setForgetError(null)
        }}
        data-testid="shared-forget-modal"
      />

      {/* Conflict File Read-Only Inspector Drawer */}
      <MemoryFileInspectorDrawer
        adapter={adapter}
        agentId={activeAgentId}
        open={conflictDrawerPath !== null}
        initialRelPath={conflictDrawerPath}
        singleFileOnly
        onClose={() => setConflictDrawerPath(null)}
        t={t}
        data-testid="shared-conflict-drawer"
      />
    </div>
  )
}
