import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react'
import { recordForgottenMemory } from '../../chat/forgotten-memory-store.js'
import type { ShellTranslate } from '../../i18n.js'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsEmptyState,
  SettingsInput,
  SettingsSectionHeader,
} from '../../settings/components/SettingsControls.js'
import {
  isMemoryCasConflictError,
  type ApsisMemoryBrowserItemLike,
  type ApsisMemoryPageAdapter,
} from '../types.js'
import {
  formatErrorMessage,
  MemoryButtonGlyph,
  MemoryFileInspectorDrawer,
  memorySourceLabelKey,
  MemoryTextarea,
  MemoryTransientNotice,
  useMemoryPageState,
  useMemoryTransientNotice,
} from './MemoryPageShared.js'
import css from './SharedMaintenanceView.module.css'

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

const SHARED_PAGE_LIMIT = 20

export interface SharedMaintenanceViewProps {
  readonly adapter: ApsisMemoryPageAdapter
  readonly t: ShellTranslate
  readonly onDirtyChange?: (dirty: boolean) => void
}

interface AlertNoticeState {
  readonly tone: 'warn' | 'danger'
  readonly message: string
}

/**
 * Pure Public Shared Memory (`公共记忆`) browser inside「伙伴与记忆」:
 * search + 20-per-page pagination + quick add + inline edit (CAS-safe) + inline 2-click confirm forget.
 * Maintenance utilities (Dreaming, backfill, bundle export/import, conflicts, forgotten records & traces)
 * live under「设置 → 记忆 → 高级维护」.
 */
export function SharedMaintenanceView({
  adapter,
  t,
  onDirtyChange,
}: SharedMaintenanceViewProps): ReactNode {
  const state = useMemoryPageState(adapter)
  const { memoryAvailable, memoryEnabled, memorySnapshot } = state
  const revision = memorySnapshot?.revision ?? 0

  // Search state
  const [searchDraft, setSearchDraft] = useState('')
  const [activeSearchQuery, setActiveSearchQuery] = useState('')
  const [searchSubmitSeq, setSearchSubmitSeq] = useState(0)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [searchHits, setSearchHits] = useState<readonly ApsisMemoryBrowserItemLike[] | null>(null)
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)

  // Paginated shared facts list state
  const [facts, setFacts] = useState<readonly ApsisMemoryBrowserItemLike[]>([])
  const [factsTotal, setFactsTotal] = useState(0)
  const [factsHasMore, setFactsHasMore] = useState(false)
  const [factsLoading, setFactsLoading] = useState(false)
  const [factsLoadingMore, setFactsLoadingMore] = useState(false)
  const [factsError, setFactsError] = useState<string | null>(null)

  // Add shared fact collapsible inline card (matches partner MemoryBrowserTab, avoids twin inputs)
  const [addOpen, setAddOpen] = useState(false)
  const [addText, setAddText] = useState('')
  const [addBusy, setAddBusy] = useState(false)
  const [alertNotice, setAlertNotice] = useState<AlertNoticeState | null>(null)
  const transientNotice = useMemoryTransientNotice()

  // Inline edit + CAS conflict state
  const [editingItem, setEditingItem] = useState<ApsisMemoryBrowserItemLike | null>(null)
  const [editText, setEditText] = useState('')
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)
  const [editCasConflict, setEditCasConflict] = useState(false)

  // Raw files inspector drawer
  const [filesDrawerOpen, setFilesDrawerOpen] = useState(false)

  const hasUnsavedDraft =
    (addOpen && addText.trim().length > 0) ||
    (editingItem !== null && editText.trim() !== editingItem.text.trim())
  useEffect(() => {
    onDirtyChange?.(hasUnsavedDraft)
    return () => {
      onDirtyChange?.(false)
    }
  }, [hasUnsavedDraft, onDirtyChange])

  // Inline 2-click forget confirmation (frozen snapshot prevents stale CAS overwrite across SSE refreshes)
  const [confirmingForget, setConfirmingForget] = useState<{
    readonly itemId: string
    readonly expectedText: string
  } | null>(null)
  const [forgetBusyId, setForgetBusyId] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const factsReqRef = useRef(0)
  const searchReqRef = useRef(0)
  const loadedLimitRef = useRef(SHARED_PAGE_LIMIT)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      factsReqRef.current += 1
      searchReqRef.current += 1
    }
  }, [])

  const loadFacts = useCallback(
    async (opts?: { readonly append?: boolean; readonly keepCount?: boolean }) => {
      if (!memoryAvailable) return
      const append = Boolean(opts?.append)
      const reqId = ++factsReqRef.current

      if (append) {
        setFactsLoadingMore(true)
      } else {
        setFactsLoadingMore(false)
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
        if (reqId !== factsReqRef.current || !mountedRef.current) return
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
        setFactsTotal(res.total)
        setFactsHasMore(res.hasMore)
      } catch (err) {
        if (reqId !== factsReqRef.current || !mountedRef.current) return
        setFactsError(formatErrorMessage(err))
      } finally {
        if (reqId === factsReqRef.current && mountedRef.current) {
          setFactsLoading(false)
          setFactsLoadingMore(false)
        }
      }
    },
    [adapter, facts.length, memoryAvailable],
  )

  const runSharedSearch = useCallback(
    async (query: string) => {
      const trimmed = query.trim()
      if (!trimmed || !memoryAvailable) return
      const reqId = ++searchReqRef.current
      setSearchLoading(true)
      setSearchError(null)
      try {
        const res = await adapter.memory.search({
          query: trimmed,
          scope: 'shared',
          includeShared: true,
          limit: 50,
          bypassGreetingShortCircuit: true,
        })
        if (reqId !== searchReqRef.current || !mountedRef.current) return
        setSearchHits(res.hits.filter(hit => hit.scope === 'shared' || hit.category === 'shared_facts'))
      } catch (err) {
        if (reqId !== searchReqRef.current || !mountedRef.current) return
        setSearchError(formatErrorMessage(err))
      } finally {
        if (reqId === searchReqRef.current && mountedRef.current) {
          setSearchLoading(false)
        }
      }
    },
    [adapter, memoryAvailable],
  )

  useEffect(() => {
    if (!memoryAvailable) return
    const reqId = ++factsReqRef.current
    setFactsLoadingMore(false)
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
        setFactsTotal(res.total)
        setFactsHasMore(res.hasMore)
        setFactsLoading(false)
        setFactsLoadingMore(false)
      })
      .catch(err => {
        if (reqId !== factsReqRef.current) return
        setFactsError(formatErrorMessage(err))
        setFactsLoading(false)
        setFactsLoadingMore(false)
      })
  }, [adapter, memoryAvailable, revision, refreshNonce])

  // Single reactive search runner driven by submit seq, snapshot revision, or explicit mutation refresh (`P2-05`).
  useEffect(() => {
    if (!activeSearchQuery || !memoryAvailable) return
    void runSharedSearch(activeSearchQuery)
  }, [activeSearchQuery, memoryAvailable, revision, refreshNonce, searchSubmitSeq, runSharedSearch])

  const triggerRefreshActiveView = (): void => {
    setRefreshNonce(n => n + 1)
  }

  const handleSearchSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const trimmed = searchDraft.trim()
    if (!trimmed) {
      searchReqRef.current += 1
      setActiveSearchQuery('')
      setSearchHits(null)
      setSearchError(null)
      setSearchLoading(false)
      return
    }
    setActiveSearchQuery(trimmed)
    setSearchSubmitSeq(n => n + 1)
  }

  const handleClearSearch = (): void => {
    searchReqRef.current += 1
    setSearchDraft('')
    setActiveSearchQuery('')
    setSearchHits(null)
    setSearchError(null)
    setSearchLoading(false)
  }

  const handleAddFact = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (!memoryEnabled || addBusy) return
    const trimmed = addText.trim()
    if (!trimmed) return

    setAddBusy(true)
    setAlertNotice(null)
    transientNotice.clear()
    try {
      const res = await adapter.memory.rememberItem({
        text: trimmed,
        category: 'shared_facts',
      })
      if (!mountedRef.current) return
      if (!res.saved) {
        if (res.rejectedReason === 'blocked_by_tombstone') {
          setAlertNotice({ tone: 'warn', message: t('memoryPage.memories.addBlockedByTombstone') })
        } else {
          setAlertNotice({ tone: 'danger', message: res.hint || t('settings.common.errorPrefix') })
        }
        return
      }
      if (res.deduplicated) {
        transientNotice.notify(t('memoryPage.memories.addDeduplicated'), 'info')
      } else if (res.redactedSecrets && res.redactedSecrets > 0) {
        setAlertNotice({
          tone: 'warn',
          message: t('memoryPage.memories.addRedactedSecrets', { count: res.redactedSecrets }),
        })
      } else {
        transientNotice.notify(t('memoryPage.common.saved'), 'success')
      }
      setAddText('')
      setAddOpen(false)
      triggerRefreshActiveView()
    } catch (err) {
      if (!mountedRef.current) return
      setAlertNotice({ tone: 'danger', message: formatErrorMessage(err) })
    } finally {
      if (mountedRef.current) {
        setAddBusy(false)
      }
    }
  }

  const startEdit = (item: ApsisMemoryBrowserItemLike): void => {
    setConfirmingForget(null)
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
    setAlertNotice(null)
    transientNotice.clear()
    try {
      const res = await adapter.memory.updateItem({
        itemId: editingItem.itemId,
        text: trimmed,
        scope: 'shared',
        expectedFileMtimeMs: editingItem.fileMtimeMs,
        ...(editingItem.fileSha256 ? { expectedFileSha256: editingItem.fileSha256 } : {}),
        pinned: editingItem.pinned,
      })
      if (!mountedRef.current) return
      if (res.derivedRefreshDegraded) {
        setAlertNotice({
          tone: 'warn',
          message:
            res.redactedSecrets && res.redactedSecrets > 0
              ? `${t('memoryPage.memories.derivedDegraded')} · ${t('memoryPage.memories.addRedactedSecrets', { count: res.redactedSecrets })}`
              : t('memoryPage.memories.derivedDegraded'),
        })
      } else if (res.redactedSecrets && res.redactedSecrets > 0) {
        setAlertNotice({
          tone: 'warn',
          message: t('memoryPage.memories.addRedactedSecrets', { count: res.redactedSecrets }),
        })
      } else {
        transientNotice.notify(t('memoryPage.common.saved'), 'success')
      }
      cancelEdit()
      triggerRefreshActiveView()
    } catch (err) {
      if (!mountedRef.current) return
      if (isMemoryCasConflictError(err)) {
        setEditCasConflict(true)
      } else {
        setEditError(formatErrorMessage(err))
      }
    } finally {
      if (mountedRef.current) {
        setEditBusy(false)
      }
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
      if (reqId !== factsReqRef.current || !mountedRef.current) return
      setFacts(res.items)
      setFactsTotal(res.total)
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
      if (reqId !== factsReqRef.current || !mountedRef.current) return
      setFactsError(formatErrorMessage(err))
    } finally {
      if (reqId === factsReqRef.current && mountedRef.current) {
        setFactsLoading(false)
      }
    }
  }

  const handleConfirmForget = async (target: {
    readonly itemId: string
    readonly expectedText: string
  }): Promise<void> => {
    if (forgetBusyId) return
    setConfirmingForget(null)
    setForgetBusyId(target.itemId)
    setAlertNotice(null)
    transientNotice.clear()
    try {
      const res = await adapter.memory.forgetItem(target.itemId, {
        scope: 'shared',
        expectedText: target.expectedText,
      })
      if (!mountedRef.current) return
      if (!res.found) {
        setAlertNotice({ tone: 'warn', message: t('memoryPage.shared.forgetNotFound') })
        triggerRefreshActiveView()
        return
      }
      recordForgottenMemory({
        scope: 'shared',
        category: 'shared_facts',
        itemId: target.itemId,
        status: 'forgotten',
        text: target.expectedText,
      })
      if (editingItem?.itemId === target.itemId) {
        cancelEdit()
      }
      transientNotice.notify(t('memoryPage.memories.forgottenMovedNotice'), 'info')
      triggerRefreshActiveView()
    } catch (err) {
      if (!mountedRef.current) return
      setAlertNotice({ tone: 'danger', message: formatErrorMessage(err) })
    } finally {
      if (mountedRef.current) {
        setForgetBusyId(prev => (prev === target.itemId ? null : prev))
      }
    }
  }

  if (!memoryAvailable) {
    return <SettingsEmptyState message={t('memoryPage.unavailable.memory')} />
  }

  const isSearchMode = activeSearchQuery.length > 0
  const displayedFacts = isSearchMode ? (searchHits ?? []) : facts
  const isLoading = isSearchMode ? searchLoading : factsLoading
  const activeError = isSearchMode ? searchError : factsError

  return (
    <div className={css.root} data-testid="shared-maintenance-view">
      <SettingsSectionHeader
        title={t('memoryPage.shared.title')}
        subtitle={t('memoryPage.shared.subtitle')}
      />

      {/* Search & Add Toolbar (mirrors partner MemoryBrowserTab — no stacked twin inputs) */}
      <div className={css.toolbar}>
        <div className={css.toolbarPrimaryRow}>
          {isSearchMode || factsTotal > 0 || facts.length > 0 ? (
            <form className={css.searchForm} onSubmit={handleSearchSubmit}>
              <div className={css.addInputWrap}>
                <SettingsInput
                  type="search"
                  value={searchDraft}
                  placeholder={t('memoryPage.shared.searchPlaceholder')}
                  aria-label={t('memoryPage.shared.searchPlaceholder')}
                  data-testid="shared-fact-search-input"
                  onChange={event => setSearchDraft(event.target.value)}
                />
              </div>
              <SettingsButton
                type="submit"
                size="sm"
                variant="default"
                disabled={searchLoading || !searchDraft.trim()}
                data-testid="shared-fact-search-submit"
              >
                {t('memoryPage.memories.searchAction')}
              </SettingsButton>
              {(isSearchMode || searchDraft.trim().length > 0) && (
                <SettingsButton
                  size="sm"
                  variant="ghost"
                  data-testid="shared-fact-search-clear"
                  onClick={handleClearSearch}
                >
                  {t('memoryPage.memories.clearSearch')}
                </SettingsButton>
              )}
            </form>
          ) : (
            <div />
          )}

          <div className={css.toolbarActions}>
            <SettingsButton
              size="sm"
              variant="default"
              data-testid="shared-inspect-files-btn"
              onClick={() => setFilesDrawerOpen(true)}
            >
              {t('memoryPage.memories.filesButton')}
            </SettingsButton>
            <SettingsButton
              size="sm"
              variant={addOpen ? 'default' : 'primary'}
              disabled={!memoryEnabled}
              title={!memoryEnabled ? t('memoryPage.memories.addDisabledHint') : undefined}
              data-testid="shared-fact-add-toggle"
              onClick={() => setAddOpen(prev => !prev)}
            >
              {t('memoryPage.memories.addButton')}
            </SettingsButton>
          </div>
        </div>

        {(isSearchMode || factsTotal > 0 || facts.length > 0) && (
          <div className={css.statsLine}>
            <span>
              {isSearchMode
                ? t('memoryPage.common.count', { count: displayedFacts.length })
                : t('memoryPage.common.count', { count: factsTotal || facts.length })}
            </span>
          </div>
        )}
      </div>

      {addOpen && (
        <SettingsCard title={t('memoryPage.memories.addTitle')} data-testid="shared-fact-add-panel">
          {!memoryEnabled ? (
            <SettingsBanner tone="warn">{t('memoryPage.memories.addDisabledHint')}</SettingsBanner>
          ) : (
            <form className={css.addCardForm} onSubmit={event => void handleAddFact(event)}>
              <MemoryTextarea
                rows={3}
                disabled={addBusy}
                value={addText}
                placeholder={t('memoryPage.shared.addPlaceholder')}
                aria-label={t('memoryPage.shared.addPlaceholder')}
                data-testid="shared-fact-add-input"
                onChange={event => setAddText(event.target.value)}
              />
              <div className={css.inlineEditorActions}>
                <SettingsButton
                  size="sm"
                  variant="ghost"
                  disabled={addBusy}
                  onClick={() => {
                    setAddOpen(false)
                    setAddText('')
                  }}
                >
                  {t('memoryPage.common.cancel')}
                </SettingsButton>
                <SettingsButton
                  type="submit"
                  size="sm"
                  variant="primary"
                  disabled={addBusy || !addText.trim()}
                  data-testid="shared-fact-add-submit"
                >
                  {addBusy ? t('memoryPage.common.saving') : t('memoryPage.memories.addSubmit')}
                </SettingsButton>
              </div>
            </form>
          )}
        </SettingsCard>
      )}

      {alertNotice && (
        <SettingsBanner
          tone={alertNotice.tone}
          data-testid="shared-notice-banner"
          action={
            <SettingsButton
              size="sm"
              variant="ghost"
              data-testid="shared-notice-dismiss"
              onClick={() => setAlertNotice(null)}
            >
              {t('memoryPage.memories.dismissNotice')}
            </SettingsButton>
          }
        >
          {alertNotice.message}
        </SettingsBanner>
      )}

      {activeError && (
        <SettingsBanner
          tone="danger"
          action={
            <SettingsButton size="sm" variant="default" onClick={() => triggerRefreshActiveView()}>
              {t('memoryPage.common.retry')}
            </SettingsButton>
          }
        >
          {activeError}
        </SettingsBanner>
      )}

      {/* Shared Public Facts List */}
      <SettingsCard data-testid="shared-facts-card">
        {isLoading && displayedFacts.length === 0 ? (
          <SettingsEmptyState message={t('memoryPage.common.loading')} />
        ) : displayedFacts.length === 0 ? (
          <SettingsEmptyState
            message={
              isSearchMode
                ? t('memoryPage.memories.emptyTitle')
                : t('memoryPage.shared.emptyFacts')
            }
          />
        ) : (
          <div className={css.factList}>
            {displayedFacts.map(item => {
              const isEditing = editingItem?.itemId === item.itemId
              const isConfirmingForget =
                confirmingForget?.itemId === item.itemId &&
                confirmingForget.expectedText === item.text
              const isForgetting = forgetBusyId === item.itemId
              return (
                <article
                  key={item.itemId}
                  className={cx(
                    css.factRow,
                    item.pinned && css.factRowPinned,
                    (isEditing || isConfirmingForget) && css.factRowEditing,
                  )}
                  data-editing={isEditing ? 'true' : undefined}
                  data-testid={`shared-fact-${item.itemId}`}
                >
                  {isEditing ? (
                    <div className={css.inlineEditor} data-testid={`shared-edit-${item.itemId}`}>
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
                          <MemoryButtonGlyph kind="close" />
                          {t('memoryPage.common.cancel')}
                        </SettingsButton>
                        <SettingsButton
                          size="sm"
                          variant="primary"
                          disabled={editBusy || !editText.trim()}
                          onClick={() => void handleSaveEdit()}
                        >
                          <MemoryButtonGlyph kind="check" />
                          {editBusy ? t('memoryPage.common.saving') : t('memoryPage.common.save')}
                        </SettingsButton>
                      </div>
                    </div>
                  ) : (
                    <div className={css.factTop}>
                      <div className={css.factMain}>
                        <p className={css.factText}>{item.text}</p>
                        <div className={css.factMeta}>
                          {item.pinned && (
                            <SettingsBadge tone="neutral">
                              {t('memoryPage.memories.badge.pinned')}
                            </SettingsBadge>
                          )}
                          <span>{t(memorySourceLabelKey(item.sourceKind))}</span>
                          {item.since && (
                            <span>{t('memoryPage.memories.meta.since', { date: item.since })}</span>
                          )}
                        </div>
                      </div>

                      <div className={css.factActions}>
                        {isConfirmingForget ? (
                          <>
                            <SettingsButton
                              size="sm"
                              variant="danger"
                              disabled={isForgetting}
                              data-testid={`shared-fact-forget-confirm-${item.itemId}`}
                              onClick={() => {
                                if (!confirmingForget) return
                                void handleConfirmForget(confirmingForget)
                              }}
                            >
                              {t('chat.recall.forgetConfirm')}
                            </SettingsButton>
                            <SettingsButton
                              size="sm"
                              variant="ghost"
                              disabled={isForgetting}
                              data-testid={`shared-fact-forget-cancel-${item.itemId}`}
                              onClick={() => setConfirmingForget(null)}
                            >
                              {t('memoryPage.common.cancel')}
                            </SettingsButton>
                          </>
                        ) : (
                          <>
                            <SettingsButton
                              size="sm"
                              variant="default"
                              disabled={!memoryEnabled || isForgetting}
                              onClick={() => startEdit(item)}
                            >
                              {t('memoryPage.memories.action.edit')}
                            </SettingsButton>
                            <SettingsButton
                              size="sm"
                              variant="danger"
                              disabled={isForgetting}
                              data-testid={`shared-fact-forget-btn-${item.itemId}`}
                              onClick={() =>
                                setConfirmingForget({
                                  itemId: item.itemId,
                                  expectedText: item.text,
                                })
                              }
                            >
                              {isForgetting
                                ? t('memoryPage.memories.forgetDialog.forgetting')
                                : t('memoryPage.memories.action.forget')}
                            </SettingsButton>
                          </>
                        )}
                      </div>
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        )}

        {!isSearchMode && factsHasMore && (
          <div className={css.paginationRow}>
            <SettingsButton
              size="sm"
              variant="default"
              disabled={factsLoadingMore}
              data-testid="shared-facts-load-more"
              onClick={() => void loadFacts({ append: true })}
            >
              {factsLoadingMore ? t('memoryPage.common.loading') : t('memoryPage.common.loadMore')}
            </SettingsButton>
          </div>
        )}
      </SettingsCard>

      {transientNotice.visible && (
        <div className={css.transientNoticeFloat}>
          <MemoryTransientNotice
            notice={transientNotice}
            dismissLabel={t('memoryPage.memories.dismissNotice')}
            className={css.transientNoticePill}
            data-testid="shared-notice-banner"
            dismissTestId="shared-notice-dismiss"
          />
        </div>
      )}

      {/* Raw Memory Files Inspector Drawer */}
      <MemoryFileInspectorDrawer
        adapter={adapter}
        scope="shared"
        open={filesDrawerOpen}
        onClose={() => setFilesDrawerOpen(false)}
        t={t}
        data-testid="shared-files-drawer"
      />
    </div>
  )
}
