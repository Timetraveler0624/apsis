import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { ShellTranslate } from '../../i18n.js'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsEmptyState,
  SettingsInput,
  SettingsSegment,
  SettingsSelect,
} from '../../settings/components/SettingsControls.js'
import {
  isMemoryCasConflictError,
  type ApsisMemoryBrowserItemLike,
  type ApsisMemoryPageAdapter,
  type ApsisMemorySearchHitLike,
  type ApsisMemorySearchResultLike,
  type ApsisRememberActionCategory,
} from '../types.js'
import css from './MemoryBrowserTab.module.css'
import {
  formatErrorMessage,
  memoryCategoryLabelKey,
  memoryChannelLabelKey,
  MemoryConfirmModal,
  MemoryFileInspectorDrawer,
  memorySourceLabelKey,
  MemoryTextarea,
  useMemoryPageState,
} from './MemoryPageShared.js'

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

const PAGE_LIMIT = 50
const TRANSIENT_NOTICE_DISMISS_MS = 3500

type CategoryFilter = 'all' | 'facts_and_prefs' | 'experiences' | 'observations'
type AgentRememberCategory = Exclude<ApsisRememberActionCategory, 'shared_facts'>

export interface MemoryBrowserTabProps {
  readonly adapter: ApsisMemoryPageAdapter
  readonly agentId: string
  readonly t: ShellTranslate
}

interface NoticeState {
  readonly tone: 'info' | 'warn' | 'danger' | 'success'
  readonly message: string
}

export function MemoryBrowserTab({ adapter, agentId, t }: MemoryBrowserTabProps): ReactNode {
  const state = useMemoryPageState(adapter)
  const { memoryAvailable, memoryEnabled, memorySnapshot } = state
  const revision = memorySnapshot?.revision ?? 0
  const agentView = memorySnapshot?.agents?.[agentId]

  // Filters & search state
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all')
  const [includeInvalidated, setIncludeInvalidated] = useState(false)
  const [includeArchived, setIncludeArchived] = useState(false)
  const [includeSharedInSearch, setIncludeSharedInSearch] = useState(true)
  const [searchDraft, setSearchDraft] = useState('')
  const [activeSearchQuery, setActiveSearchQuery] = useState('')
  const [searchSubmitSeq, setSearchSubmitSeq] = useState(0)
  const [searchResult, setSearchResult] = useState<ApsisMemorySearchResultLike | null>(null)
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)

  // Paginated list state
  const [items, setItems] = useState<readonly ApsisMemoryBrowserItemLike[]>([])
  const [totalItems, setTotalItems] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [listLoading, setListLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [listError, setListError] = useState<string | null>(null)

  // Add memory inline panel
  const [addOpen, setAddOpen] = useState(false)
  const [addCategory, setAddCategory] = useState<AgentRememberCategory>('facts_and_prefs')
  const [addText, setAddText] = useState('')
  const [addPinned, setAddPinned] = useState(false)
  const [addBusy, setAddBusy] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)

  // Row edit / pin / CAS conflict / notice state
  const [editingItem, setEditingItem] = useState<ApsisMemoryBrowserItemLike | null>(null)
  const [editText, setEditText] = useState('')
  const [editPinned, setEditPinned] = useState(false)
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)
  const [editCasConflict, setEditCasConflict] = useState(false)
  const [pinBusyId, setPinBusyId] = useState<string | null>(null)
  const [pinCasConflict, setPinCasConflict] = useState(false)
  const [notice, setNotice] = useState<NoticeState | null>(null)

  // Forget confirmation modal
  const [forgetTarget, setForgetTarget] = useState<ApsisMemoryBrowserItemLike | null>(null)
  const [forgetReason, setForgetReason] = useState('')
  const [forgetBusy, setForgetBusy] = useState(false)
  const [forgetError, setForgetError] = useState<string | null>(null)

  // Raw files inspector drawer
  const [filesDrawerOpen, setFilesDrawerOpen] = useState(false)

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

  // Monotonic request tokens & lifecycle guards to prevent stale async overwrites
  const mountedRef = useRef(true)
  const activeAgentRef = useRef(agentId)
  activeAgentRef.current = agentId
  const listReqRef = useRef(0)
  const searchReqRef = useRef(0)
  const loadedLimitRef = useRef(PAGE_LIMIT)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const addCategoryId = useId()
  const addTextId = useId()

  // Reset transient per-agent state when switching agents
  useEffect(() => {
    searchReqRef.current += 1
    loadedLimitRef.current = PAGE_LIMIT
    setActiveSearchQuery('')
    setSearchDraft('')
    setSearchResult(null)
    setSearchError(null)
    setSearchLoading(false)
    setEditingItem(null)
    setEditError(null)
    setEditCasConflict(false)
    setPinCasConflict(false)
    setNotice(null)
    setAddOpen(false)
    setAddError(null)
    setForgetTarget(null)
    setForgetReason('')
    setForgetError(null)
  }, [agentId])

  const loadList = useCallback(
    async (opts?: { readonly append?: boolean; readonly keepCount?: boolean }) => {
      if (!memoryAvailable) return
      const append = Boolean(opts?.append)
      const reqId = ++listReqRef.current
      const targetAgent = agentId

      if (append) {
        setLoadingMore(true)
      } else {
        setListLoading(true)
        setListError(null)
      }

      const offset = append ? items.length : 0
      const limit = append
        ? PAGE_LIMIT
        : opts?.keepCount
          ? Math.max(PAGE_LIMIT, loadedLimitRef.current)
          : PAGE_LIMIT

      try {
        const res = await adapter.memory.listItems({
          agentId: targetAgent,
          scope: 'agent',
          ...(categoryFilter === 'all' ? {} : { category: categoryFilter }),
          includeInvalidated,
          includeArchived,
          offset,
          limit,
        })
        if (
          !mountedRef.current ||
          activeAgentRef.current !== targetAgent ||
          reqId !== listReqRef.current
        ) {
          return
        }
        setItems(prev => {
          if (!append) {
            loadedLimitRef.current = Math.max(PAGE_LIMIT, res.items.length)
            return res.items
          }
          const seen = new Set(prev.map(i => i.itemId))
          const merged = [...prev, ...res.items.filter(i => !seen.has(i.itemId))]
          loadedLimitRef.current = Math.max(PAGE_LIMIT, merged.length)
          return merged
        })
        setTotalItems(res.total)
        setHasMore(res.hasMore)
      } catch (err) {
        if (
          !mountedRef.current ||
          activeAgentRef.current !== targetAgent ||
          reqId !== listReqRef.current
        ) {
          return
        }
        setListError(formatErrorMessage(err))
      } finally {
        if (
          mountedRef.current &&
          activeAgentRef.current === targetAgent &&
          reqId === listReqRef.current
        ) {
          setListLoading(false)
          setLoadingMore(false)
        }
      }
    },
    [
      adapter,
      agentId,
      categoryFilter,
      includeArchived,
      includeInvalidated,
      items.length,
      memoryAvailable,
    ],
  )

  const runSearch = useCallback(
    async (query: string) => {
      const trimmed = query.trim()
      if (!memoryAvailable || !trimmed) {
        searchReqRef.current += 1
        setSearchResult(null)
        setSearchError(null)
        setSearchLoading(false)
        return
      }
      const reqId = ++searchReqRef.current
      const targetAgent = agentId
      setSearchLoading(true)
      setSearchError(null)
      try {
        const res = await adapter.memory.search({
          query: trimmed,
          agentId: targetAgent,
          limit: PAGE_LIMIT,
          includeShared: includeSharedInSearch,
          includeInvalidated,
          bypassGreetingShortCircuit: true,
        })
        if (!mountedRef.current || activeAgentRef.current !== targetAgent || reqId !== searchReqRef.current) {
          return
        }
        setSearchResult(res)
      } catch (err) {
        if (!mountedRef.current || activeAgentRef.current !== targetAgent || reqId !== searchReqRef.current) {
          return
        }
        setSearchResult(null)
        setSearchError(formatErrorMessage(err))
      } finally {
        if (mountedRef.current && activeAgentRef.current === targetAgent && reqId === searchReqRef.current) {
          setSearchLoading(false)
        }
      }
    },
    [adapter, agentId, includeInvalidated, includeSharedInSearch, memoryAvailable],
  )

  // Reset pagination depth only when switching agent or filters
  useEffect(() => {
    loadedLimitRef.current = PAGE_LIMIT
  }, [agentId, categoryFilter, includeInvalidated, includeArchived])

  // Initial & reactive list load on agentId / filter / revision changes
  useEffect(() => {
    if (!memoryAvailable) return
    const reqId = ++listReqRef.current
    const targetAgent = agentId
    setListLoading(true)
    setListError(null)
    void adapter.memory
      .listItems({
        agentId: targetAgent,
        scope: 'agent',
        ...(categoryFilter === 'all' ? {} : { category: categoryFilter }),
        includeInvalidated,
        includeArchived,
        offset: 0,
        limit: Math.max(PAGE_LIMIT, loadedLimitRef.current),
      })
      .then(res => {
        if (!mountedRef.current || activeAgentRef.current !== targetAgent || reqId !== listReqRef.current) {
          return
        }
        setItems(res.items)
        setTotalItems(res.total)
        setHasMore(res.hasMore)
        setListLoading(false)
      })
      .catch(err => {
        if (!mountedRef.current || activeAgentRef.current !== targetAgent || reqId !== listReqRef.current) {
          return
        }
        setListError(formatErrorMessage(err))
        setListLoading(false)
      })
  }, [adapter, agentId, categoryFilter, includeInvalidated, includeArchived, memoryAvailable, revision])

  // Single search runner triggered on submit, filter changes, or snapshot revision updates
  useEffect(() => {
    if (!activeSearchQuery || !memoryAvailable) return
    void runSearch(activeSearchQuery)
  }, [
    activeSearchQuery,
    includeInvalidated,
    includeSharedInSearch,
    memoryAvailable,
    revision,
    runSearch,
    searchSubmitSeq,
  ])

  const refreshActiveView = useCallback(async () => {
    setPinCasConflict(false)
    if (activeSearchQuery) {
      await runSearch(activeSearchQuery)
    } else {
      await loadList({ keepCount: true })
    }
  }, [activeSearchQuery, loadList, runSearch])

  const handleSearchSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const trimmed = searchDraft.trim()
    if (!trimmed) {
      handleClearSearch()
      return
    }
    setActiveSearchQuery(trimmed)
    setSearchSubmitSeq(seq => seq + 1)
  }

  const handleClearSearch = (): void => {
    searchReqRef.current += 1
    setSearchDraft('')
    setActiveSearchQuery('')
    setSearchResult(null)
    setSearchError(null)
    setSearchLoading(false)
  }

  const handleAddSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (!memoryEnabled || addBusy) return
    const trimmed = addText.trim()
    if (!trimmed) return

    setAddBusy(true)
    setAddError(null)
    setNotice(null)
    try {
      const res = await adapter.memory.rememberItem({
        text: trimmed,
        category: addCategory,
        agentId,
        pinned: addPinned,
      })
      if (!res.saved) {
        if (res.rejectedReason === 'blocked_by_tombstone') {
          setAddError(t('memoryPage.memories.addBlockedByTombstone'))
        } else {
          setAddError(res.hint || t('settings.common.errorPrefix'))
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
      setAddPinned(false)
      setAddOpen(false)
      await refreshActiveView()
    } catch (err) {
      setAddError(formatErrorMessage(err))
    } finally {
      setAddBusy(false)
    }
  }

  const startEdit = (item: ApsisMemoryBrowserItemLike): void => {
    setEditingItem(item)
    setEditText(item.text)
    setEditPinned(item.pinned)
    setEditError(null)
    setEditCasConflict(false)
  }

  const cancelEdit = (): void => {
    setEditingItem(null)
    setEditText('')
    setEditPinned(false)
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
        agentId: editingItem.scope === 'shared' ? undefined : editingItem.agentId,
        scope: editingItem.scope,
        expectedFileMtimeMs: editingItem.fileMtimeMs,
        ...(editingItem.fileSha256 ? { expectedFileSha256: editingItem.fileSha256 } : {}),
        pinned: editPinned,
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
      await refreshActiveView()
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
    setPinCasConflict(false)
    setEditError(null)

    if (activeSearchQuery) {
      await runSearch(activeSearchQuery)
      cancelEdit()
      return
    }

    const reqId = ++listReqRef.current
    setListLoading(true)
    try {
      const res = await adapter.memory.listItems({
        agentId,
        scope: 'agent',
        ...(categoryFilter === 'all' ? {} : { category: categoryFilter }),
        includeInvalidated,
        includeArchived,
        offset: 0,
        limit: Math.max(PAGE_LIMIT, loadedLimitRef.current),
      })
      if (reqId !== listReqRef.current) return
      setItems(res.items)
      setTotalItems(res.total)
      setHasMore(res.hasMore)
      if (targetId) {
        const refreshed = res.items.find(i => i.itemId === targetId)
        if (refreshed) {
          setEditingItem(refreshed)
          setEditText(refreshed.text)
          setEditPinned(refreshed.pinned)
        } else {
          cancelEdit()
        }
      }
    } catch (err) {
      if (reqId !== listReqRef.current) return
      setListError(formatErrorMessage(err))
    } finally {
      if (reqId === listReqRef.current) {
        setListLoading(false)
      }
    }
  }

  const handleTogglePin = async (item: ApsisMemoryBrowserItemLike): Promise<void> => {
    if (!memoryEnabled || pinBusyId) return
    setPinBusyId(item.itemId)
    setPinCasConflict(false)
    setNotice(null)
    try {
      const res = await adapter.memory.updateItem({
        itemId: item.itemId,
        text: item.text,
        agentId: item.scope === 'shared' ? undefined : item.agentId,
        scope: item.scope,
        expectedFileMtimeMs: item.fileMtimeMs,
        ...(item.fileSha256 ? { expectedFileSha256: item.fileSha256 } : {}),
        pinned: !item.pinned,
      })
      if (res.derivedRefreshDegraded) {
        setNotice({ tone: 'warn', message: t('memoryPage.memories.derivedDegraded') })
      }
      await refreshActiveView()
    } catch (err) {
      if (isMemoryCasConflictError(err)) {
        setPinCasConflict(true)
      } else {
        setNotice({ tone: 'danger', message: formatErrorMessage(err) })
      }
    } finally {
      setPinBusyId(prev => (prev === item.itemId ? null : prev))
    }
  }

  const handleConfirmForget = async (): Promise<void> => {
    if (!forgetTarget || forgetBusy) return
    setForgetBusy(true)
    setForgetError(null)
    try {
      const targetScope = forgetTarget.scope ?? 'agent'
      const res = await adapter.memory.forgetItem(forgetTarget.itemId, {
        agentId: targetScope === 'shared' ? undefined : forgetTarget.agentId,
        scope: targetScope,
        ...(forgetReason.trim() ? { reason: forgetReason.trim() } : {}),
      })
      if (!res.found) {
        setForgetError(
          targetScope === 'shared'
            ? t('memoryPage.shared.forgetNotFound')
            : t('memoryPage.memories.emptyTitle'),
        )
        return
      }
      if (editingItem?.itemId === forgetTarget.itemId) {
        cancelEdit()
      }
      setForgetTarget(null)
      setForgetReason('')
      await refreshActiveView()
    } catch (err) {
      setForgetError(formatErrorMessage(err))
    } finally {
      setForgetBusy(false)
    }
  }

  if (!memoryAvailable) {
    return <SettingsEmptyState message={t('memoryPage.unavailable.memory')} />
  }

  const isSearchMode = activeSearchQuery.length > 0
  const displayedItems: readonly (ApsisMemoryBrowserItemLike | ApsisMemorySearchHitLike)[] =
    isSearchMode ? (searchResult?.hits ?? []) : items
  const isLoading = isSearchMode ? searchLoading : listLoading
  const activeError = isSearchMode ? searchError : listError

  const indexStats = agentView?.indexStats

  return (
    <div className={css.root} data-testid="memory-browser-tab">
      {/* Toolbar */}
      <div className={css.toolbar}>
        <div className={css.toolbarPrimaryRow}>
          <form className={css.searchForm} onSubmit={handleSearchSubmit}>
            <div className={css.queryFieldWrap}>
              <SettingsInput
                type="search"
                value={searchDraft}
                placeholder={t('memoryPage.memories.searchPlaceholder')}
                aria-label={t('memoryPage.memories.searchPlaceholder')}
                data-testid="memory-search-input"
                onChange={event => setSearchDraft(event.target.value)}
              />
            </div>
            <SettingsButton
              type="submit"
              size="sm"
              variant="default"
              disabled={searchLoading || !searchDraft.trim()}
              data-testid="memory-search-submit"
            >
              {t('memoryPage.memories.searchAction')}
            </SettingsButton>
            {(isSearchMode || searchDraft.trim().length > 0) && (
              <SettingsButton
                size="sm"
                variant="ghost"
                onClick={handleClearSearch}
                data-testid="memory-search-clear"
              >
                {t('memoryPage.memories.clearSearch')}
              </SettingsButton>
            )}
          </form>

          <div className={css.toolbarActions}>
            <SettingsButton
              size="sm"
              variant="default"
              onClick={() => setFilesDrawerOpen(true)}
              data-testid="memory-inspect-files-btn"
            >
              {t('memoryPage.memories.filesButton')}
            </SettingsButton>
            <SettingsButton
              size="sm"
              variant={addOpen ? 'default' : 'primary'}
              disabled={!memoryEnabled}
              title={!memoryEnabled ? t('memoryPage.memories.addDisabledHint') : undefined}
              onClick={() => {
                setAddOpen(prev => !prev)
                setAddError(null)
              }}
              data-testid="memory-add-toggle-btn"
            >
              {t('memoryPage.memories.addButton')}
            </SettingsButton>
          </div>
        </div>

        <div className={css.toolbarFilterRow}>
          {!isSearchMode && (
            <SettingsSegment<CategoryFilter>
              compact
              value={categoryFilter}
              ariaLabel={t('memoryPage.memories.addCategory')}
              options={[
                { value: 'all', label: t('memoryPage.memories.filterAll') },
                {
                  value: 'facts_and_prefs',
                  label: t('memoryPage.memories.category.facts_and_prefs'),
                },
                {
                  value: 'experiences',
                  label: t('memoryPage.memories.category.experiences'),
                },
                {
                  value: 'observations',
                  label: t('memoryPage.memories.category.observations'),
                },
              ]}
              onChange={next => setCategoryFilter(next)}
            />
          )}

          <div className={css.filterChips}>
            {isSearchMode && (
              <button
                type="button"
                aria-pressed={includeSharedInSearch}
                className={cx(css.toggleChip, includeSharedInSearch && css.toggleChipActive)}
                onClick={() => setIncludeSharedInSearch(prev => !prev)}
              >
                {t('memoryPage.memories.includeShared')}
              </button>
            )}
            <button
              type="button"
              aria-pressed={includeInvalidated}
              className={cx(css.toggleChip, includeInvalidated && css.toggleChipActive)}
              data-testid="memory-filter-invalidated"
              onClick={() => setIncludeInvalidated(prev => !prev)}
            >
              {t('memoryPage.memories.includeInvalidated')}
            </button>
            {!isSearchMode && (
              <button
                type="button"
                aria-pressed={includeArchived}
                className={cx(css.toggleChip, includeArchived && css.toggleChipActive)}
                data-testid="memory-filter-archived"
                onClick={() => setIncludeArchived(prev => !prev)}
              >
                {t('memoryPage.memories.includeArchived')}
              </button>
            )}
          </div>
        </div>

        {(indexStats || (isSearchMode && searchResult)) && (
          <div className={css.statsLine}>
            {isSearchMode && searchResult ? (
              <span>
                {t('memoryPage.memories.searchResultMeta', {
                  count: searchResult.total,
                  elapsed: searchResult.elapsedMs,
                })}
              </span>
            ) : indexStats ? (
              <span>
                {t('memoryPage.memories.statsSummary', {
                  active: indexStats.activeItemCount,
                  invalidated: indexStats.invalidatedItemCount ?? 0,
                  shared: indexStats.sharedFactCount ?? 0,
                  files: indexStats.indexedFileCount ?? 0,
                })}
              </span>
            ) : null}
            {!isSearchMode && totalItems > 0 && (
              <span>{t('memoryPage.common.count', { count: totalItems })}</span>
            )}
          </div>
        )}
      </div>

      {/* Notices & Errors */}
      {isSearchMode && searchResult?.timedOut && (
        <SettingsBanner tone="warn">{t('memoryPage.memories.searchTimedOut')}</SettingsBanner>
      )}

      {pinCasConflict && (
        <SettingsBanner
          tone="warn"
          action={
            <SettingsButton size="sm" variant="default" onClick={() => void handleCasReload()}>
              {t('memoryPage.memories.casConflictReload')}
            </SettingsButton>
          }
        >
          {`${t('memoryPage.memories.casConflictTitle')} — ${t('memoryPage.memories.casConflictDesc')}`}
        </SettingsBanner>
      )}

      {notice && (
        <SettingsBanner
          tone={notice.tone}
          data-testid="memory-notice-banner"
          action={
            <SettingsButton
              size="sm"
              variant="ghost"
              data-testid="memory-notice-dismiss"
              onClick={() => setNotice(null)}
            >
              {t('memoryPage.memories.dismissNotice')}
            </SettingsButton>
          }
        >
          {notice.message}
        </SettingsBanner>
      )}

      {activeError && (
        <SettingsBanner
          tone="danger"
          action={
            <SettingsButton size="sm" variant="default" onClick={() => void refreshActiveView()}>
              {t('memoryPage.common.retry')}
            </SettingsButton>
          }
        >
          {activeError}
        </SettingsBanner>
      )}

      {/* Collapsible Add Memory Inline Panel */}
      {addOpen && (
        <SettingsCard title={t('memoryPage.memories.addTitle')} data-testid="memory-add-panel">
          {!memoryEnabled ? (
            <SettingsBanner tone="warn">{t('memoryPage.memories.addDisabledHint')}</SettingsBanner>
          ) : (
            <form className={css.addForm} onSubmit={event => void handleAddSubmit(event)}>
              <div className={css.addFormRow}>
                <div className={css.categoryField}>
                  <label htmlFor={addCategoryId} className={css.fieldLabel}>
                    {t('memoryPage.memories.addCategory')}
                  </label>
                  <SettingsSelect
                    id={addCategoryId}
                    className={css.categorySelect}
                    value={addCategory}
                    disabled={addBusy}
                    onChange={event =>
                      setAddCategory(event.target.value as AgentRememberCategory)
                    }
                  >
                    <option value="facts_and_prefs">
                      {t('memoryPage.memories.category.facts_and_prefs')}
                    </option>
                    <option value="experiences">
                      {t('memoryPage.memories.category.experiences')}
                    </option>
                    <option value="observations">
                      {t('memoryPage.memories.category.observations')}
                    </option>
                  </SettingsSelect>
                </div>

                <label className={css.checkboxLabel}>
                  <input
                    type="checkbox"
                    className={css.checkboxInput}
                    checked={addPinned}
                    disabled={addBusy}
                    onChange={event => setAddPinned(event.target.checked)}
                  />
                  <span>{t('memoryPage.memories.addPinned')}</span>
                </label>
              </div>

              <MemoryTextarea
                id={addTextId}
                rows={3}
                disabled={addBusy}
                value={addText}
                placeholder={t('memoryPage.memories.addPlaceholder')}
                aria-label={t('memoryPage.memories.addTitle')}
                data-testid="memory-add-textarea"
                onChange={event => setAddText(event.target.value)}
              />

              {addError && <SettingsBanner tone="danger">{addError}</SettingsBanner>}

              <div className={css.formActions}>
                <SettingsButton
                  size="sm"
                  variant="ghost"
                  disabled={addBusy}
                  onClick={() => {
                    setAddOpen(false)
                    setAddError(null)
                  }}
                >
                  {t('memoryPage.common.cancel')}
                </SettingsButton>
                <SettingsButton
                  type="submit"
                  size="sm"
                  variant="primary"
                  disabled={addBusy || !addText.trim()}
                  data-testid="memory-add-submit-btn"
                >
                  {addBusy ? t('memoryPage.common.saving') : t('memoryPage.memories.addSubmit')}
                </SettingsButton>
              </div>
            </form>
          )}
        </SettingsCard>
      )}

      {/* Flat Hairline-Separated Memory Item List */}
      <SettingsCard className={css.listCard} data-testid="memory-items-card">
        {isLoading && displayedItems.length === 0 ? (
          <div className={css.emptyCardBody}>
            <p className={css.emptyDesc}>{t('memoryPage.common.loading')}</p>
          </div>
        ) : displayedItems.length === 0 ? (
          <div className={css.emptyCardBody} data-testid="memory-items-empty">
            <p className={css.emptyTitle}>{t('memoryPage.memories.emptyTitle')}</p>
            <p className={css.emptyDesc}>{t('memoryPage.memories.emptyDesc')}</p>
            {isSearchMode && (
              <SettingsButton size="sm" variant="default" onClick={handleClearSearch}>
                {t('memoryPage.memories.clearSearch')}
              </SettingsButton>
            )}
          </div>
        ) : (
          <div className={css.listRows}>
            {displayedItems.map(item => {
              const isEditing = editingItem?.itemId === item.itemId
              const isInvalidated = Boolean(item.invalidAt)
              const isInactive = isInvalidated || item.archived
              const proofCount = Math.max(item.proofCount, item.src.length)
              const searchChannel = 'channel' in item ? item.channel : undefined

              return (
                <article
                  key={`${item.scope}:${item.itemId}`}
                  className={cx(
                    css.itemRow,
                    item.pinned && !isInactive && css.itemRowPinned,
                    isInactive && css.itemRowDimmed,
                    isEditing && css.itemRowEditing,
                  )}
                  data-editing={isEditing ? 'true' : undefined}
                  data-testid={`memory-item-${item.itemId}`}
                >
                  <div className={css.itemTop}>
                    <div className={css.itemContent}>
                      <p className={css.itemText}>{item.text}</p>
                      <div className={css.itemMeta}>
                        <SettingsBadge tone="neutral">
                          {t(memoryCategoryLabelKey(item.category))}
                        </SettingsBadge>
                        {item.scope === 'shared' && (
                          <SettingsBadge tone="neutral">
                            {t('memoryPage.memories.badge.shared')}
                          </SettingsBadge>
                        )}
                        {item.pinned && (
                          <SettingsBadge tone="neutral">
                            {t('memoryPage.memories.badge.pinned')}
                          </SettingsBadge>
                        )}
                        {isInvalidated && (
                          <SettingsBadge tone="neutral">
                            {item.invalidReason
                              ? `${t('memoryPage.memories.badge.invalidated')} · ${item.invalidReason}`
                              : t('memoryPage.memories.badge.invalidated')}
                          </SettingsBadge>
                        )}
                        {item.archived && (
                          <SettingsBadge tone="neutral">
                            {t('memoryPage.memories.badge.archived')}
                          </SettingsBadge>
                        )}
                        {searchChannel && (
                          <SettingsBadge tone="neutral">
                            {t(memoryChannelLabelKey(searchChannel))}
                          </SettingsBadge>
                        )}
                        <span className={css.metaToken}>
                          {t(memorySourceLabelKey(item.sourceKind))}
                        </span>
                        {item.since && (
                          <span className={css.metaToken}>
                            {t('memoryPage.memories.meta.since', { date: item.since })}
                          </span>
                        )}
                        {proofCount > 0 && (
                          <span className={css.metaToken}>
                            {t('memoryPage.memories.meta.proof', { count: proofCount })}
                          </span>
                        )}
                        {item.invalidAt && (
                          <span className={css.metaToken}>
                            {t('memoryPage.memories.meta.invalidAt', { date: item.invalidAt })}
                          </span>
                        )}
                        {item.supersedes && (
                          <span className={css.metaFaint}>
                            {t('memoryPage.memories.meta.supersedes', { id: item.supersedes })}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className={css.itemActions}>
                      {!isInactive && (
                        <SettingsButton
                          size="sm"
                          variant="ghost"
                          disabled={!memoryEnabled || pinBusyId === item.itemId || isEditing}
                          onClick={() => void handleTogglePin(item)}
                        >
                          {item.pinned
                            ? t('memoryPage.memories.action.unpin')
                            : t('memoryPage.memories.action.pin')}
                        </SettingsButton>
                      )}
                      {!isInactive && (
                        <SettingsButton
                          size="sm"
                          variant="ghost"
                          disabled={!memoryEnabled || isEditing}
                          onClick={() => startEdit(item)}
                        >
                          {t('memoryPage.memories.action.edit')}
                        </SettingsButton>
                      )}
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
                    <div className={css.inlineEditor} data-testid={`memory-edit-${item.itemId}`}>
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

                      <div className={css.inlineEditorFooter}>
                        <label className={css.checkboxLabel}>
                          <input
                            type="checkbox"
                            className={css.checkboxInput}
                            checked={editPinned}
                            disabled={editBusy}
                            onChange={event => setEditPinned(event.target.checked)}
                          />
                          <span>{t('memoryPage.memories.addPinned')}</span>
                        </label>
                        <div className={css.formActions}>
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
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        )}

        {!isSearchMode && hasMore && (
          <div className={css.paginationRow}>
            <SettingsButton
              size="sm"
              variant="default"
              disabled={loadingMore}
              onClick={() => void loadList({ append: true })}
              data-testid="memory-load-more-btn"
            >
              {loadingMore ? t('memoryPage.common.loading') : t('memoryPage.common.loadMore')}
            </SettingsButton>
          </div>
        )}
      </SettingsCard>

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
        data-testid="memory-forget-modal"
      />

      {/* Raw Memory Files Inspector Drawer */}
      <MemoryFileInspectorDrawer
        adapter={adapter}
        agentId={agentId}
        open={filesDrawerOpen}
        onClose={() => setFilesDrawerOpen(false)}
        t={t}
      />
    </div>
  )
}
