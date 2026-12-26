import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { ShellTranslate } from '../../i18n.js'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsCheckbox,
  SettingsEmptyState,
  SettingsInput,
  SettingsSegment,
  SettingsSelect,
} from '../../settings/components/SettingsControls.js'
import { recordForgottenMemory } from '../../chat/forgotten-memory-store.js'
import {
  isMemoryCasConflictError,
  type ApsisJournalEntryLike,
  type ApsisMemoryBrowserItemLike,
  type ApsisMemoryPageAdapter,
  type ApsisMemorySearchHitLike,
  type ApsisMemorySearchResultLike,
  type ApsisRememberActionCategory,
} from '../types.js'
import { JournalRow, type JournalAction } from './JournalRow.js'
import css from './MemoryBrowserTab.module.css'
import {
  formatErrorMessage,
  MemoryButtonGlyph,
  memoryCategoryLabelKey,
  memoryChannelLabelKey,
  MemoryFileInspectorDrawer,
  memorySourceLabelKey,
  MemoryTextarea,
  MemoryTransientNotice,
  useMemoryPageState,
  useMemoryTransientNotice,
} from './MemoryPageShared.js'

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

const PAGE_LIMIT = 50

type CategoryFilter = 'all' | 'facts_and_prefs' | 'experiences' | 'observations' | 'passersby' | 'journal'
type BrowserRow = ApsisMemoryBrowserItemLike | {
  readonly itemId: string
  readonly category: 'journal'
  readonly journalEntry: ApsisJournalEntryLike
}
type AgentRememberCategory = Exclude<ApsisRememberActionCategory, 'shared_facts'>

export interface MemoryBrowserTabProps {
  readonly adapter: ApsisMemoryPageAdapter
  readonly agentId: string
  readonly t: ShellTranslate
  readonly onDirtyChange?: (dirty: boolean) => void
}

interface AlertNoticeState {
  readonly tone: 'warn' | 'danger'
  readonly message: string
}

export function MemoryBrowserTab({
  adapter,
  agentId,
  t,
  onDirtyChange,
}: MemoryBrowserTabProps): ReactNode {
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
  const [items, setItems] = useState<readonly BrowserRow[]>([])
  const [journalAction, setJournalAction] = useState<JournalAction | null>(null)
  const journalActive = journalAction !== null
  const journalView = categoryFilter === 'journal' && !activeSearchQuery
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
  const [alertNotice, setAlertNotice] = useState<AlertNoticeState | null>(null)
  const transientNotice = useMemoryTransientNotice({ resetKey: agentId })

  // Inline 2-click forget confirmation (frozen snapshot prevents stale CAS overwrite across SSE refreshes)
  const [confirmingForget, setConfirmingForget] = useState<{
    readonly key: string
    readonly itemId: string
    readonly scope: 'agent' | 'shared'
    readonly agentId?: string
    readonly category: ApsisMemoryBrowserItemLike['category']
    readonly expectedText: string
  } | null>(null)
  const [forgetBusyKey, setForgetBusyKey] = useState<string | null>(null)

  // Raw files inspector drawer
  const [filesDrawerOpen, setFilesDrawerOpen] = useState(false)

  // Report unsaved add/edit draft to ApsisMemoryPage navigation guard
  const hasUnsavedDraft =
    (journalAction?.kind === 'edit' && journalAction.draft.trim() !== journalAction.entry.text) ||
    (addOpen && addText.trim().length > 0) ||
    (editingItem !== null &&
      (editText.trim() !== editingItem.text.trim() || editPinned !== editingItem.pinned))
  useEffect(() => {
    onDirtyChange?.(hasUnsavedDraft)
    return () => {
      onDirtyChange?.(false)
    }
  }, [hasUnsavedDraft, onDirtyChange])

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
      listReqRef.current += 1
      searchReqRef.current += 1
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
    setAlertNotice(null)
    setAddOpen(false)
    setAddError(null)
    setConfirmingForget(null)
    setForgetBusyKey(null)
    setJournalAction(null)
  }, [agentId])

  useEffect(() => {
    if (memoryAvailable && memoryEnabled) return
    setJournalAction(null)
    if (!memoryAvailable) {
      listReqRef.current++
      searchReqRef.current++
      setItems([])
      setSearchResult(null)
    }
  }, [memoryAvailable, memoryEnabled])

  const readPage = useCallback(async (offset: number, limit: number) => {
    if (categoryFilter !== 'journal') {
      return adapter.memory.listItems({
        agentId, scope: 'agent',
        ...(categoryFilter === 'all' ? {} : { category: categoryFilter }),
        includeInvalidated, includeArchived, offset, limit,
      })
    }
    const rows: BrowserRow[] = []
    let more = false
    let total = 0
    do {
      const res = await adapter.memory.listJournalEntries({
        agentId, offset: offset + rows.length, limit: Math.min(200, limit - rows.length),
      })
      if (res.agentId !== agentId || !res.entries.length) break
      for (const entry of res.entries) {
        rows.push({ itemId: entry.entryId, category: 'journal', journalEntry: entry })
      }
      more = res.hasMore
      total = res.total
    } while (more && rows.length < limit)
    return { items: rows, total, hasMore: more }
  }, [adapter, agentId, categoryFilter, includeArchived, includeInvalidated])

  const loadList = useCallback(
    async (opts?: { readonly append?: boolean; readonly keepCount?: boolean }) => {
      if (!memoryAvailable) return
      const append = Boolean(opts?.append)
      const reqId = ++listReqRef.current
      const targetAgent = agentId

      if (append) {
        setLoadingMore(true)
      } else {
        setLoadingMore(false)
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
        const res = await readPage(offset, limit)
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
    [agentId, items.length, memoryAvailable, readPage],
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
    if (!memoryAvailable || journalActive) return
    const reqId = ++listReqRef.current
    const targetAgent = agentId
    setLoadingMore(false)
    setListLoading(true)
    setListError(null)
    void readPage(0, Math.max(PAGE_LIMIT, loadedLimitRef.current))
      .then(res => {
        if (!mountedRef.current || activeAgentRef.current !== targetAgent || reqId !== listReqRef.current) {
          return
        }
        setItems(res.items)
        setTotalItems(res.total)
        setHasMore(res.hasMore)
        setListLoading(false)
        setLoadingMore(false)
      })
      .catch(err => {
        if (!mountedRef.current || activeAgentRef.current !== targetAgent || reqId !== listReqRef.current) {
          return
        }
        setListError(formatErrorMessage(err))
        setListLoading(false)
        setLoadingMore(false)
      })
  }, [agentId, memoryAvailable, revision, readPage, journalActive])

  // Single search runner triggered on submit, filter changes, or snapshot revision updates
  useEffect(() => {
    if (!activeSearchQuery || !memoryAvailable || journalActive) return
    void runSearch(activeSearchQuery)
  }, [
    journalActive,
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
    if (journalActive || editingItem !== null) return
    const trimmed = searchDraft.trim()
    if (!trimmed) {
      handleClearSearch()
      return
    }
    setActiveSearchQuery(trimmed)
    setSearchSubmitSeq(seq => seq + 1)
  }

  const handleClearSearch = (): void => {
    if (editingItem !== null || journalActive) return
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
    setAlertNotice(null)
    transientNotice.clear()
    try {
      const res = await adapter.memory.rememberItem({
        text: trimmed,
        category: addCategory,
        agentId,
        pinned: addPinned,
      })
      if (!mountedRef.current || activeAgentRef.current !== agentId) return
      if (!res.saved) {
        if (res.rejectedReason === 'blocked_by_tombstone') {
          setAddError(t('memoryPage.memories.addBlockedByTombstone'))
        } else {
          setAddError(res.hint || t('settings.common.errorPrefix'))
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
      setAddPinned(false)
      setAddOpen(false)
      await refreshActiveView()
    } catch (err) {
      if (!mountedRef.current || activeAgentRef.current !== agentId) return
      setAddError(formatErrorMessage(err))
    } finally {
      if (mountedRef.current) {
        setAddBusy(false)
      }
    }
  }

  const startEdit = (item: ApsisMemoryBrowserItemLike): void => {
    setEditingItem(item)
    setEditText(item.text)
    setEditPinned(item.pinned)
    setEditError(null)
    setEditCasConflict(false)
  }

  const cancelEdit = useCallback((): void => {
    setEditingItem(null)
    setEditText('')
    setEditPinned(false)
    setEditError(null)
    setEditCasConflict(false)
  }, [])

  // Never let an in-flight search/list/filter response strand an off-screen `editingItem` or
  // `journalAction` whose cancel button vanished while keeping search and filter controls locked (`P2-09`).
  // Preserve unsaved drafts across transient search/list errors and search timeouts so Retry restores the editor.
  useEffect(() => {
    if (editingItem && !editBusy) {
      if (journalView) {
        cancelEdit()
      } else {
        const inSearch = activeSearchQuery.length > 0
        const transientFailure = inSearch
          ? searchLoading || searchError !== null || searchResult === null || searchResult.timedOut
          : listLoading || listError !== null
        if (!transientFailure) {
          const visibleItems: readonly { readonly itemId: string; readonly scope?: string }[] =
            inSearch ? searchResult!.hits : items
          const stillVisible = visibleItems.some(
            item => item.itemId === editingItem.itemId && item.scope === editingItem.scope,
          )
          if (!stillVisible) {
            cancelEdit()
          }
        }
      }
    }
    if (journalAction) {
      const inSearch = activeSearchQuery.length > 0
      const transientFailure = inSearch
        ? searchLoading || searchError !== null || searchResult === null || searchResult.timedOut
        : listLoading || listError !== null
      if (!transientFailure) {
        const visibleIds = inSearch
          ? (searchResult!.hits.filter(h => h.category === 'journal').map(h => h.itemId))
          : (journalView ? items.filter(r => r.category === 'journal').map(r => r.itemId) : [])
        if (!visibleIds.includes(journalAction.entry.entryId)) {
          setJournalAction(null)
        }
      }
    }
  }, [
    editingItem,
    editBusy,
    journalAction,
    journalView,
    activeSearchQuery,
    searchLoading,
    searchError,
    searchResult,
    listLoading,
    listError,
    items,
    cancelEdit,
  ])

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
        agentId: editingItem.scope === 'shared' ? undefined : editingItem.agentId,
        scope: editingItem.scope,
        expectedFileMtimeMs: editingItem.fileMtimeMs,
        ...(editingItem.fileSha256 ? { expectedFileSha256: editingItem.fileSha256 } : {}),
        pinned: editPinned,
      })
      if (!mountedRef.current || activeAgentRef.current !== agentId) return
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
      await refreshActiveView()
    } catch (err) {
      if (!mountedRef.current || activeAgentRef.current !== agentId) return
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
      const res = await readPage(0, Math.max(PAGE_LIMIT, loadedLimitRef.current))
      if (reqId !== listReqRef.current || !mountedRef.current) return
      setItems(res.items)
      setTotalItems(res.total)
      setHasMore(res.hasMore)
      if (targetId) {
        const refreshed = res.items.find(i => i.itemId === targetId)
        if (refreshed && refreshed.category !== 'journal') {
          setEditingItem(refreshed)
          setEditText(refreshed.text)
          setEditPinned(refreshed.pinned)
        } else {
          cancelEdit()
        }
      }
    } catch (err) {
      if (reqId !== listReqRef.current || !mountedRef.current) return
      setListError(formatErrorMessage(err))
    } finally {
      if (reqId === listReqRef.current && mountedRef.current) {
        setListLoading(false)
      }
    }
  }

  const handleTogglePin = async (item: ApsisMemoryBrowserItemLike): Promise<void> => {
    if (!memoryEnabled || pinBusyId) return
    setPinBusyId(item.itemId)
    setPinCasConflict(false)
    setAlertNotice(null)
    transientNotice.clear()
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
      if (!mountedRef.current || activeAgentRef.current !== agentId) return
      if (res.derivedRefreshDegraded) {
        setAlertNotice({ tone: 'warn', message: t('memoryPage.memories.derivedDegraded') })
      }
      await refreshActiveView()
    } catch (err) {
      if (!mountedRef.current || activeAgentRef.current !== agentId) return
      if (isMemoryCasConflictError(err)) {
        setPinCasConflict(true)
      } else {
        setAlertNotice({ tone: 'danger', message: formatErrorMessage(err) })
      }
    } finally {
      if (mountedRef.current) {
        setPinBusyId(prev => (prev === item.itemId ? null : prev))
      }
    }
  }

  const handleConfirmForget = async (target: {
    readonly key: string
    readonly itemId: string
    readonly scope: 'agent' | 'shared'
    readonly agentId?: string
    readonly category: ApsisMemoryBrowserItemLike['category']
    readonly expectedText: string
  }): Promise<void> => {
    const rowKey = target.key
    if (forgetBusyKey) return
    setConfirmingForget(null)
    setForgetBusyKey(rowKey)
    setAlertNotice(null)
    transientNotice.clear()
    try {
      const targetScope = target.scope
      const res = await adapter.memory.forgetItem(target.itemId, {
        agentId: targetScope === 'shared' ? undefined : target.agentId,
        scope: targetScope,
        expectedText: target.expectedText,
      })
      if (!mountedRef.current || activeAgentRef.current !== agentId) return
      if (!res.found) {
        setAlertNotice({
          tone: 'warn',
          message:
            targetScope === 'shared'
              ? t('memoryPage.shared.forgetNotFound')
              : t('memoryPage.memories.emptyTitle'),
        })
        await refreshActiveView()
        return
      }
      recordForgottenMemory({
        agentId: targetScope === 'shared' ? undefined : (res.agentId || target.agentId),
        scope: targetScope,
        category: target.category,
        itemId: target.itemId,
        status: 'forgotten',
        text: target.expectedText,
      })
      if (editingItem?.itemId === target.itemId) {
        cancelEdit()
      }
      transientNotice.notify(t('memoryPage.memories.forgottenMovedNotice'), 'info')
      await refreshActiveView()
    } catch (err) {
      if (!mountedRef.current || activeAgentRef.current !== agentId) return
      setAlertNotice({ tone: 'danger', message: formatErrorMessage(err) })
    } finally {
      if (mountedRef.current) {
        setForgetBusyKey(prev => (prev === rowKey ? null : prev))
      }
    }
  }

  if (!memoryAvailable) {
    return <SettingsEmptyState message={t('memoryPage.unavailable.memory')} />
  }

  const isSearchMode = activeSearchQuery.length > 0
  const displayedItems: readonly (BrowserRow | ApsisMemorySearchHitLike)[] =
    isSearchMode ? (searchResult?.hits ?? []) : items
  const isLoading = isSearchMode ? searchLoading : listLoading
  const activeError = isSearchMode ? searchError : listError

  const indexStats = agentView?.indexStats
  const hasAnyStoredMemories = indexStats
    ? indexStats.activeItemCount > 0 || (indexStats.invalidatedItemCount ?? 0) > 0
    : displayedItems.length > 0
  const isFreshEmpty =
    !isSearchMode &&
    categoryFilter === 'all' &&
    !includeInvalidated &&
    !includeArchived &&
    !isLoading &&
    displayedItems.length === 0 &&
    !hasAnyStoredMemories
  const atomicCategoryOptions: readonly CategoryFilter[] = [
    'all',
    'facts_and_prefs',
    'experiences',
    'observations',
    'passersby',
  ]
  const selectCategory = (next: CategoryFilter): void => {
    if (next === categoryFilter) return
    listReqRef.current++
    setItems([])
    setHasMore(false)
    setConfirmingForget(null)
    setCategoryFilter(next)
  }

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
                disabled={journalActive || editingItem !== null}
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
              disabled={journalActive || editingItem !== null || searchLoading || !searchDraft.trim()}
              data-testid="memory-search-submit"
            >
              {t('memoryPage.memories.searchAction')}
            </SettingsButton>
            {(isSearchMode || searchDraft.trim().length > 0) && (
              <SettingsButton
                size="sm"
                variant="ghost"
                onClick={handleClearSearch}
                disabled={journalActive || editingItem !== null}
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
            {!journalView && (
              <SettingsButton
                size="sm"
                variant={addOpen ? 'default' : 'primary'}
                disabled={!memoryEnabled || journalActive}
                title={!memoryEnabled ? t('memoryPage.memories.addDisabledHint') : undefined}
                onClick={() => {
                  setAddOpen(prev => !prev)
                  setAddError(null)
                }}
                data-testid="memory-add-toggle-btn"
              >
                {t('memoryPage.memories.addButton')}
              </SettingsButton>
            )}
          </div>
        </div>

        <div className={css.toolbarFilterRow}>
          {!isSearchMode && (
            <div className={css.filterPrimaryGroup}>
              <SettingsSegment<CategoryFilter>
                compact
                value={categoryFilter}
                disabled={journalActive || editingItem !== null || addBusy}
                ariaLabel={t('memoryPage.memories.addCategory')}
                options={atomicCategoryOptions.map(value => ({
                  value,
                  label: t(value === 'all' ? 'memoryPage.memories.filterAll' : memoryCategoryLabelKey(value)),
                }))}
                onChange={selectCategory}
              />
              <span className={css.filterDivider} aria-hidden="true" />
              <SettingsSegment<CategoryFilter>
                compact
                value={categoryFilter}
                disabled={journalActive || editingItem !== null || addBusy}
                ariaLabel={t('memoryPage.memories.category.journal')}
                data-testid="memory-filter-journal"
                options={[
                  { value: 'journal', label: t('memoryPage.memories.category.journal') },
                ]}
                onChange={selectCategory}
              />
            </div>
          )}

          {!journalView && (
            <>
              <div
                className={css.filterOverlayGroup}
                role="group"
                aria-label={t('memoryPage.memories.filterOverlayLabel')}
              >
                <span className={css.filterOverlayLabel}>
                  {t('memoryPage.memories.filterOverlayLabel')}
                </span>
                <div className={css.filterChips}>
                  {isSearchMode && (
                    <button
                      type="button"
                      disabled={journalActive || editingItem !== null}
                      aria-pressed={includeSharedInSearch}
                      className={cx(css.toggleChip, includeSharedInSearch && css.toggleChipActive)}
                      onClick={() => {
                        if (editingItem !== null) return
                        setIncludeSharedInSearch(prev => !prev)
                      }}
                    >
                      <span className={css.toggleChipCheck} aria-hidden="true">
                        {includeSharedInSearch && (
                          <svg
                            className={css.toggleChipCheckIcon}
                            viewBox="0 0 16 16"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M3.25 8.4L6.5 11.6L12.75 4.8" />
                          </svg>
                        )}
                      </span>
                      <span>{t('memoryPage.memories.includeShared')}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={journalActive || editingItem !== null}
                    aria-pressed={includeInvalidated}
                    title={t('memoryPage.memories.includeInvalidatedHint')}
                    className={cx(css.toggleChip, includeInvalidated && css.toggleChipActive)}
                    data-testid="memory-filter-invalidated"
                    onClick={() => {
                      if (editingItem !== null) return
                      setIncludeInvalidated(prev => !prev)
                    }}
                  >
                    <span className={css.toggleChipCheck} aria-hidden="true">
                      {includeInvalidated && (
                        <svg
                          className={css.toggleChipCheckIcon}
                          viewBox="0 0 16 16"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <path d="M3.25 8.4L6.5 11.6L12.75 4.8" />
                        </svg>
                      )}
                    </span>
                    <span>{t('memoryPage.memories.includeInvalidated')}</span>
                  </button>
                  {!isSearchMode && (
                    <button
                      type="button"
                      disabled={editingItem !== null}
                      aria-pressed={includeArchived}
                      className={cx(css.toggleChip, includeArchived && css.toggleChipActive)}
                      data-testid="memory-filter-archived"
                      onClick={() => {
                        if (editingItem !== null) return
                        setIncludeArchived(prev => !prev)
                      }}
                    >
                      <span className={css.toggleChipCheck} aria-hidden="true">
                        {includeArchived && (
                          <svg
                            className={css.toggleChipCheckIcon}
                            viewBox="0 0 16 16"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M3.25 8.4L6.5 11.6L12.75 4.8" />
                          </svg>
                        )}
                      </span>
                      <span>{t('memoryPage.memories.includeArchived')}</span>
                    </button>
                  )}
                </div>
              </div>
            </>
          )}
        </div>

        {!journalView && (indexStats || (isSearchMode && searchResult)) && (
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
        <SettingsBanner
          tone="warn"
          action={
            <SettingsButton size="sm" variant="default" onClick={() => void refreshActiveView()}>
              {t('memoryPage.common.retry')}
            </SettingsButton>
          }
        >
          {t('memoryPage.memories.searchTimedOut')}
        </SettingsBanner>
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

      {alertNotice && (
        <SettingsBanner
          tone={alertNotice.tone}
          data-testid="memory-notice-banner"
          action={
            <SettingsButton
              size="sm"
              variant="ghost"
              data-testid="memory-notice-dismiss"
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
            <SettingsButton size="sm" variant="default" onClick={() => void refreshActiveView()}>
              {t('memoryPage.common.retry')}
            </SettingsButton>
          }
        >
          {activeError}
        </SettingsBanner>
      )}

      {/* Collapsible Add Memory Inline Panel */}
      {addOpen && !journalView && (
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

                <SettingsCheckbox
                  checked={addPinned}
                  disabled={addBusy}
                  label={t('memoryPage.memories.addPinned')}
                  onChange={setAddPinned}
                />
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
        ) : journalView && displayedItems.length === 0 ? (
          <div className={css.emptyCardBody} data-testid="journal-empty">
            {!activeError && <p className={css.emptyTitle}>{t('memoryPage.journal.empty')}</p>}
          </div>
        ) : displayedItems.length === 0 ? (
          <div className={css.emptyCardBody} data-testid="memory-items-empty">
            <p className={css.emptyTitle}>
              {isFreshEmpty
                ? t('memoryPage.memories.emptyFreshTitle')
                : t('memoryPage.memories.emptyTitle')}
            </p>
            <p className={css.emptyDesc}>{t('memoryPage.memories.emptyDesc')}</p>
            {editingItem !== null ? (
              <SettingsButton size="sm" variant="default" onClick={cancelEdit}>
                {t('memoryPage.common.cancel')}
              </SettingsButton>
            ) : journalAction !== null ? (
              <SettingsButton size="sm" variant="default" onClick={() => setJournalAction(null)}>
                {t('memoryPage.common.cancel')}
              </SettingsButton>
            ) : isSearchMode ? (
              <SettingsButton size="sm" variant="default" onClick={handleClearSearch}>
                {t('memoryPage.memories.clearSearch')}
              </SettingsButton>
            ) : null}
          </div>
        ) : (
          <div className={css.listRows}>
            {displayedItems.map(item => {
              if (item.category === 'journal') {
                return item.journalEntry && (
                  <JournalRow key={item.itemId} adapter={adapter} entry={item.journalEntry}
                    agentId={agentId} t={t} search={isSearchMode} enabled={memoryEnabled && !editingItem && !addBusy}
                    action={journalAction} onAction={next => {
                      if (next && !journalAction) {
                        listReqRef.current++
                        searchReqRef.current++
                        setSearchLoading(false)
                        setListLoading(false)
                      }
                      setJournalAction(next)
                    }}
                    onComplete={message => {
                      setJournalAction(null)
                      if (message) transientNotice.notify(message, 'success')
                    }}
                  />
                )
              }
              const targetScope: 'agent' | 'shared' = item.scope ?? 'agent'
              const rowKey = `${targetScope}:${item.itemId}`
              const isEditing = editingItem?.itemId === item.itemId
              const isConfirmingForget =
                confirmingForget?.key === rowKey &&
                confirmingForget.expectedText === item.text &&
                confirmingForget.scope === targetScope
              const isForgetting = forgetBusyKey === rowKey
              const isInvalidated = Boolean(item.invalidAt)
              const isInactive = isInvalidated || item.archived
              const searchChannel = 'channel' in item ? item.channel : undefined

              return (
                <article
                  key={rowKey}
                  className={cx(
                    css.itemRow,
                    item.pinned && !isInactive && css.itemRowPinned,
                    isInactive && css.itemRowDimmed,
                    (isEditing || isConfirmingForget) && css.itemRowEditing,
                  )}
                  data-editing={isEditing ? 'true' : undefined}
                  data-testid={`memory-item-${item.itemId}`}
                >
                  {isEditing ? (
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
                        <SettingsCheckbox
                          checked={editPinned}
                          disabled={editBusy}
                          label={t('memoryPage.memories.addPinned')}
                          onChange={setEditPinned}
                        />
                        <div className={css.formActions}>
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
                            {editBusy
                              ? t('memoryPage.common.saving')
                              : t('memoryPage.common.save')}
                          </SettingsButton>
                        </div>
                      </div>
                    </div>
                  ) : (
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
                          {item.invalidAt && (
                            <span className={css.metaToken}>
                              {t('memoryPage.memories.meta.invalidAt', { date: item.invalidAt })}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className={css.itemActions}>
                        {isConfirmingForget ? (
                          <>
                            <SettingsButton
                              size="sm"
                              variant="danger"
                              disabled={isForgetting}
                              data-testid={`memory-forget-confirm-${item.itemId}`}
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
                              data-testid={`memory-forget-cancel-${item.itemId}`}
                              onClick={() => setConfirmingForget(null)}
                            >
                              {t('memoryPage.common.cancel')}
                            </SettingsButton>
                          </>
                        ) : (
                          <>
                            {!isInactive && (
                              <SettingsButton
                                size="sm"
                                variant="default"
                                disabled={!memoryEnabled || pinBusyId === item.itemId || isForgetting}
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
                                variant="default"
                                disabled={!memoryEnabled || isForgetting}
                                onClick={() => {
                                  setConfirmingForget(null)
                                  startEdit(item)
                                }}
                              >
                                {t('memoryPage.memories.action.edit')}
                              </SettingsButton>
                            )}
                            <SettingsButton
                              size="sm"
                              variant="danger"
                              disabled={isForgetting}
                              data-testid={`memory-forget-btn-${item.itemId}`}
                              onClick={() =>
                                setConfirmingForget({
                                  key: rowKey,
                                  itemId: item.itemId,
                                  scope: targetScope,
                                  ...(targetScope === 'shared' ? {} : { agentId: item.agentId }),
                                  category: item.category,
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

        {!isSearchMode && hasMore && (
          <div className={css.paginationRow}>
            <SettingsButton
              size="sm"
              variant="default"
              disabled={loadingMore || journalActive}
              onClick={() => void loadList({ append: true })}
              data-testid="memory-load-more-btn"
            >
              {loadingMore ? t('memoryPage.common.loading') : t('memoryPage.common.loadMore')}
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
            data-testid="memory-notice-banner"
            dismissTestId="memory-notice-dismiss"
          />
        </div>
      )}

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
