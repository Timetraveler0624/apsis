import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import type { ShellTranslate } from '../../i18n.js'
import type { SettingsDiscoveredModel, SettingsProviderModelEntry } from '../types.js'
import {
  ApsisPageCloseButton,
  SettingsBanner,
  SettingsButton,
  SettingsEmptyState,
  SettingsInput,
  SettingsSegment,
} from './SettingsControls.js'
import css from './ModelsSection.module.css'

export const PICKER_BATCH_ADD_MAX_FILTERED = 25

export type ModelPickerFilterMode = 'all' | 'selected'

export interface ModelPickerCandidateGroup {
  readonly key: string
  readonly label: string
  readonly items: readonly SettingsDiscoveredModel[]
}

export interface ModelPickerGroupingResult {
  readonly grouped: boolean
  readonly groups: readonly ModelPickerCandidateGroup[]
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'

function extractVendorPrefix(modelId: string): string | null {
  const slashIdx = modelId.indexOf('/')
  if (slashIdx <= 0 || slashIdx >= modelId.length - 1) return null
  // Strip leading OpenRouter routing markers like `~` (`~anthropic/...` -> `anthropic`).
  const rawPrefix = modelId.slice(0, slashIdx).replace(/^~+/u, '').trim()
  return rawPrefix.length > 0 ? rawPrefix : null
}

/**
 * Auto-groups candidate models by `/` vendor prefix (e.g. `anthropic/...`, `~anthropic/...`,
 * `google/...`) whenever any candidate contains a vendor prefix; otherwise keeps a clean flat list.
 */
export function groupPickerCandidates(
  candidates: readonly SettingsDiscoveredModel[],
  otherGroupLabel: string,
  formatGroupLabel?: (prefix: string) => string,
): ModelPickerGroupingResult {
  let hasSlashPrefix = false
  for (const item of candidates) {
    if (extractVendorPrefix(item.id) !== null) {
      hasSlashPrefix = true
      break
    }
  }
  if (!hasSlashPrefix) {
    return {
      grouped: false,
      groups: candidates.length > 0 ? [{ key: '__flat__', label: '', items: candidates }] : [],
    }
  }

  const byPrefix = new Map<string, SettingsDiscoveredModel[]>()
  const ungrouped: SettingsDiscoveredModel[] = []
  for (const item of candidates) {
    const prefix = extractVendorPrefix(item.id)
    if (!prefix) {
      ungrouped.push(item)
      continue
    }
    const key = prefix.toLowerCase()
    const bucket = byPrefix.get(key)
    if (bucket) {
      bucket.push(item)
    } else {
      byPrefix.set(key, [item])
    }
  }

  const sortedKeys = [...byPrefix.keys()].sort((a, b) => a.localeCompare(b))
  const groups: ModelPickerCandidateGroup[] = sortedKeys.map(key => ({
    key,
    label: formatGroupLabel ? formatGroupLabel(key) : key,
    items: byPrefix.get(key)!,
  }))
  if (ungrouped.length > 0) {
    groups.push({
      key: '__other__',
      label: otherGroupLabel,
      items: ungrouped,
    })
  }
  return { grouped: true, groups }
}

function findThemeHost(anchor: HTMLElement | null): Element | null {
  const fromAnchor = anchor?.closest?.('[data-apsis-theme]') ?? null
  if (fromAnchor) return fromAnchor
  if (typeof document !== 'undefined') {
    if (document.documentElement?.getAttribute?.('data-apsis-theme')) {
      return document.documentElement
    }
    return document.querySelector?.('[data-apsis-theme]') ?? null
  }
  return null
}

function resolveActiveApsisTheme(anchor: HTMLElement | null): string {
  const host = findThemeHost(anchor)
  const attr = host?.getAttribute?.('data-apsis-theme')
  return attr && attr.trim().length > 0 ? attr : 'nord'
}

function restoreFocusAfterClose(prev: HTMLElement | null, providerId: string): void {
  const isDocumentRoot =
    typeof document !== 'undefined' &&
    (prev === document.body || prev === document.documentElement)
  if (prev && !isDocumentRoot && typeof prev.focus === 'function' && prev.isConnected) {
    prev.focus()
    return
  }
  if (typeof document === 'undefined' || !providerId) return
  const escaped = providerId.replace(/["\\]/gu, '\\$&')
  const fallbackSelectors = [
    `[data-testid="provider-select-models-${escaped}"]`,
    `[data-testid="provider-discover-${escaped}"]`,
    `[data-testid="provider-expand-${escaped}"]`,
    `[data-apsis-provider-row="${escaped}"] button`,
  ]
  for (const selector of fallbackSelectors) {
    const candidate = document.querySelector?.(selector) as HTMLElement | null
    if (candidate && typeof candidate.focus === 'function') {
      candidate.focus()
      return
    }
  }
}

function listFocusableElements(root: HTMLElement | null): HTMLElement[] {
  if (!root || typeof root.querySelectorAll !== 'function') return []
  const raw = Array.from(root.querySelectorAll(FOCUSABLE_SELECTOR)) as HTMLElement[]
  return raw.filter(el => {
    const asButton = el as HTMLButtonElement
    return !asButton.disabled && el.getAttribute?.('aria-hidden') !== 'true'
  })
}

export interface ModelCatalogPickerModalProps {
  readonly open: boolean
  readonly providerId: string
  readonly providerDisplayName: string
  readonly candidates: readonly SettingsDiscoveredModel[]
  readonly selectedModels: readonly SettingsProviderModelEntry[]
  readonly loading: boolean
  readonly error: string | null
  readonly writable: boolean
  readonly formatGroupLabel?: (prefix: string) => string
  readonly onToggleModel: (model: SettingsDiscoveredModel, nextSelected: boolean) => void
  readonly onAddBatchModels: (models: readonly SettingsDiscoveredModel[]) => void
  readonly onRediscover: () => void
  readonly onClose: () => void
  readonly t: ShellTranslate
}

export function ModelCatalogPickerModal({
  open,
  providerId,
  providerDisplayName,
  candidates,
  selectedModels,
  loading,
  error,
  writable,
  formatGroupLabel,
  onToggleModel,
  onAddBatchModels,
  onRediscover,
  onClose,
  t,
}: ModelCatalogPickerModalProps): ReactNode {
  const titleId = useId()
  const searchInputId = useId()
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const prevFocusRef = useRef<HTMLElement | null>(null)
  const searchQueryRef = useRef('')

  const [searchQuery, setSearchQuery] = useState('')
  searchQueryRef.current = searchQuery
  const [filterMode, setFilterMode] = useState<ModelPickerFilterMode>('all')
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set())
  const [portalTheme, setPortalTheme] = useState<string>('nord')

  // Initial open focus, theme snapshot, live MutationObserver theme sync & focus restoration.
  useEffect(() => {
    if (!open) return
    setSearchQuery('')
    setFilterMode('all')
    setCollapsedGroups(new Set())
    const syncTheme = (): void => {
      setPortalTheme(resolveActiveApsisTheme(anchorRef.current))
    }
    syncTheme()

    if (typeof document !== 'undefined') {
      const activeEl = document.activeElement
      prevFocusRef.current = activeEl instanceof HTMLElement ? activeEl : null
    }

    const raf =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => {
            searchInputRef.current?.focus()
          })
        : null
    if (raf === null) {
      searchInputRef.current?.focus()
    }

    let observer: MutationObserver | null = null
    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(syncTheme)
      const targets = new Set<Node>()
      const host = findThemeHost(anchorRef.current)
      if (host) targets.add(host)
      if (typeof document !== 'undefined' && document.documentElement) {
        targets.add(document.documentElement)
      }
      for (const target of targets) {
        try {
          observer.observe(target, { attributes: true, attributeFilter: ['data-apsis-theme'] })
        } catch {
          // Ignore minimal DOM shims without MutationObserver.observe support
        }
      }
    }

    const targetProviderId = providerId
    return () => {
      observer?.disconnect()
      if (raf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(raf)
      }
      const prev = prevFocusRef.current
      prevFocusRef.current = null
      restoreFocusAfterClose(prev, targetProviderId)
    }
  }, [open, providerId])

  // Bubble-phase Escape & Tab focus-trap handler:
  // - Never steals Escape in capture phase, so non-empty search input clears first!
  // - Traps Tab / Shift+Tab inside the aria-modal dialog panel.
  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const handleKeyDown = (event: KeyboardEvent): void => {
      const keyCode = (event as KeyboardEvent & { readonly keyCode?: number }).keyCode
      if (event.isComposing || keyCode === 229) return

      if (event.key === 'Tab') {
        const focusables = listFocusableElements(panelRef.current)
        if (focusables.length === 0) return
        const firstEl = focusables[0]!
        const lastEl = focusables[focusables.length - 1]!
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null
        const insidePanel =
          activeEl instanceof HTMLElement &&
          Boolean(panelRef.current?.contains?.(activeEl) || focusables.includes(activeEl))

        if (!insidePanel) {
          event.preventDefault()
          ;(event.shiftKey ? lastEl : firstEl).focus()
          return
        }
        if (event.shiftKey && activeEl === firstEl) {
          event.preventDefault()
          lastEl.focus()
          return
        }
        if (!event.shiftKey && activeEl === lastEl) {
          event.preventDefault()
          firstEl.focus()
        }
        return
      }

      if (event.key !== 'Escape') return
      if (event.defaultPrevented) return
      // If search input is currently focused with non-empty text, clear text first instead of closing.
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null
      if (activeEl === searchInputRef.current && searchQueryRef.current.length > 0) {
        event.preventDefault()
        event.stopPropagation()
        setSearchQuery('')
        return
      }
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', handleKeyDown, false)
    return () => {
      window.removeEventListener('keydown', handleKeyDown, false)
    }
  }, [open, onClose])

  const selectedIdSet = useMemo(
    () => new Set(selectedModels.map(item => item.id)),
    [selectedModels],
  )

  // Merge discovered candidates with any manually added selected models so "Selected" view stays complete.
  const combinedCatalog = useMemo<readonly SettingsDiscoveredModel[]>(() => {
    const seen = new Set<string>()
    const merged: SettingsDiscoveredModel[] = []
    for (const item of candidates) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      merged.push(item)
    }
    for (const selected of selectedModels) {
      if (seen.has(selected.id)) continue
      seen.add(selected.id)
      merged.push({
        id: selected.id,
        ...(selected.name ? { name: selected.name } : {}),
        ...(selected.reasoning !== undefined ? { reasoning: selected.reasoning } : {}),
        ...(selected.contextWindow !== undefined ? { contextWindow: selected.contextWindow } : {}),
        ...(selected.maxTokens !== undefined ? { maxTokens: selected.maxTokens } : {}),
      })
    }
    return merged
  }, [candidates, selectedModels])

  const normalizedQuery = searchQuery.trim().toLowerCase()
  const hasSearchQuery = normalizedQuery.length > 0

  const filteredItems = useMemo<readonly SettingsDiscoveredModel[]>(() => {
    const base =
      filterMode === 'selected'
        ? combinedCatalog.filter(item => selectedIdSet.has(item.id))
        : combinedCatalog
    if (!normalizedQuery) return base
    return base.filter(item => {
      if (item.id.toLowerCase().includes(normalizedQuery)) return true
      if (item.name && item.name.toLowerCase().includes(normalizedQuery)) return true
      const prefix = extractVendorPrefix(item.id)
      if (prefix && formatGroupLabel) {
        if (formatGroupLabel(prefix.toLowerCase()).toLowerCase().includes(normalizedQuery)) {
          return true
        }
      }
      return false
    })
  }, [combinedCatalog, filterMode, formatGroupLabel, normalizedQuery, selectedIdSet])

  const unselectedFiltered = useMemo(
    () => filteredItems.filter(item => !selectedIdSet.has(item.id)),
    [filteredItems, selectedIdSet],
  )

  const canBatchAddFiltered =
    writable &&
    !loading &&
    filterMode === 'all' &&
    filteredItems.length > 0 &&
    filteredItems.length <= PICKER_BATCH_ADD_MAX_FILTERED &&
    unselectedFiltered.length > 0

  const grouping = useMemo(
    () =>
      groupPickerCandidates(
        filteredItems,
        t('settings.models.picker.otherGroup'),
        formatGroupLabel,
      ),
    [filteredItems, formatGroupLabel, t],
  )

  const toggleGroup = useCallback((groupKey: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev)
      if (next.has(groupKey)) {
        next.delete(groupKey)
      } else {
        next.add(groupKey)
      }
      return next
    })
  }, [])

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    const nativeEv = event.nativeEvent as KeyboardEvent & { readonly keyCode?: number }
    if (nativeEv.isComposing || nativeEv.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (searchQuery) {
        setSearchQuery('')
      } else {
        onClose()
      }
    }
  }

  if (!open) {
    return <span ref={anchorRef} hidden aria-hidden="true" />
  }

  const renderModelRow = (item: SettingsDiscoveredModel): ReactNode => {
    const isSelected = selectedIdSet.has(item.id)
    const showSecondaryName = Boolean(item.name && item.name.trim() && item.name !== item.id)
    return (
      <div
        key={item.id}
        className={
          isSelected ? `${css.pickerModelRow} ${css.pickerModelRowSelected}` : css.pickerModelRow
        }
        data-picker-model={item.id}
        data-picker-selected={isSelected ? 'true' : 'false'}
      >
        <div className={css.pickerModelInfo}>
          <span className={css.pickerModelId} title={item.id}>
            {item.id}
          </span>
          {showSecondaryName && (
            <span className={css.pickerModelName} title={item.name}>
              {item.name}
            </span>
          )}
        </div>
        <button
          type="button"
          className={
            isSelected
              ? `${css.pickerToggleBtn} ${css.pickerToggleBtnSelected}`
              : css.pickerToggleBtn
          }
          disabled={!writable}
          aria-pressed={isSelected}
          aria-label={
            isSelected
              ? t('settings.models.picker.removeModelAria', { model: item.id })
              : t('settings.models.picker.addModelAria', { model: item.id })
          }
          data-testid={`picker-toggle-${item.id}`}
          onClick={() => onToggleModel(item, !isSelected)}
        >
          {isSelected ? '−' : '+'}
        </button>
      </div>
    )
  }

  const modalNode = (
    <div
      className={css.pickerBackdrop}
      data-apsis-theme={portalTheme}
      data-apsis-modal-portal="true"
      data-testid="model-catalog-picker-backdrop"
      onClick={event => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={css.pickerPanel}
        data-testid="model-catalog-picker-modal"
        data-picker-provider={providerId}
      >
        <header className={css.pickerHeader}>
          <div className={css.pickerTitleGroup}>
            <h3 id={titleId} className={css.pickerTitle}>
              {t('settings.models.picker.title', { provider: providerDisplayName })}
            </h3>
          </div>
          <div className={css.pickerHeaderActions}>
            <SettingsButton
              size="sm"
              variant="default"
              disabled={loading}
              data-testid="model-picker-rediscover"
              onClick={onRediscover}
            >
              {loading
                ? t('settings.models.picker.rediscovering')
                : t('settings.models.picker.rediscover')}
            </SettingsButton>
            <ApsisPageCloseButton
              label={t('settings.models.picker.closeAria')}
              data-testid="model-picker-close"
              onClose={onClose}
            />
          </div>
        </header>

        <div className={css.pickerToolbar}>
          <div className={css.pickerSearchWrap}>
            <SettingsInput
              id={searchInputId}
              inputRef={searchInputRef}
              type="text"
              className={css.pickerSearchInput}
              value={searchQuery}
              placeholder={t('settings.models.picker.searchPlaceholder')}
              aria-label={t('settings.models.picker.searchPlaceholder')}
              data-testid="model-picker-search"
              onChange={e => setSearchQuery(e.target.value)}
              onKeyDown={handleSearchKeyDown}
            />
            {hasSearchQuery && (
              <button
                type="button"
                className={css.pickerSearchClear}
                aria-label={t('settings.models.picker.searchClear')}
                data-testid="model-picker-search-clear"
                onClick={() => {
                  setSearchQuery('')
                  searchInputRef.current?.focus()
                }}
              >
                ×
              </button>
            )}
          </div>

          <div className={css.pickerFilterRow}>
            <SettingsSegment<ModelPickerFilterMode>
              compact
              value={filterMode}
              onChange={setFilterMode}
              ariaLabel={t('settings.models.picker.title', { provider: providerDisplayName })}
              data-testid="model-picker-filter"
              options={[
                {
                  value: 'all',
                  label: t('settings.models.picker.filterAll', { count: combinedCatalog.length }),
                },
                {
                  value: 'selected',
                  label: t('settings.models.picker.filterSelected', {
                    count: selectedModels.length,
                  }),
                },
              ]}
            />

            {canBatchAddFiltered && (
              <SettingsButton
                size="sm"
                variant="default"
                data-testid="model-picker-add-filtered"
                onClick={() => onAddBatchModels(unselectedFiltered)}
              >
                {t('settings.models.picker.addFiltered', { count: unselectedFiltered.length })}
              </SettingsButton>
            )}
          </div>
        </div>

        <div className={css.pickerBody} data-testid="model-picker-list">
          {error && <SettingsBanner tone="danger">{error}</SettingsBanner>}

          {loading && combinedCatalog.length === 0 ? (
            <SettingsEmptyState message={t('settings.models.picker.loading')} />
          ) : combinedCatalog.length === 0 ? (
            <SettingsEmptyState message={t('settings.models.picker.empty')} />
          ) : filteredItems.length === 0 ? (
            <SettingsEmptyState
              message={
                filterMode === 'selected' && !hasSearchQuery
                  ? t('settings.models.picker.noSelected')
                  : t('settings.models.picker.noMatches')
              }
            />
          ) : grouping.grouped ? (
            grouping.groups.map(group => {
              const isOpen = hasSearchQuery || !collapsedGroups.has(group.key)
              return (
                <div
                  key={group.key}
                  className={css.pickerGroup}
                  data-picker-group={group.key}
                >
                  <button
                    type="button"
                    className={css.pickerGroupHeader}
                    aria-expanded={isOpen}
                    data-testid={`picker-group-toggle-${group.key}`}
                    onClick={() => toggleGroup(group.key)}
                  >
                    <span className={css.pickerGroupHeaderLeft}>
                      <span
                        className={
                          isOpen
                            ? `${css.pickerGroupChevron} ${css.pickerGroupChevronOpen}`
                            : css.pickerGroupChevron
                        }
                        aria-hidden="true"
                      >
                        ▸
                      </span>
                      <span>{group.label}</span>
                    </span>
                    <span className={css.pickerGroupCount}>{group.items.length}</span>
                  </button>
                  {isOpen && (
                    <div className={css.pickerGroupList}>
                      {group.items.map(renderModelRow)}
                    </div>
                  )}
                </div>
              )
            })
          ) : (
            <div className={css.pickerGroupList}>
              {grouping.groups[0]?.items.map(renderModelRow)}
            </div>
          )}
        </div>
      </div>
    </div>
  )

  return (
    <>
      <span ref={anchorRef} hidden aria-hidden="true" />
      {typeof document !== 'undefined' && document.body
        ? createPortal(modalNode, document.body)
        : modalNode}
    </>
  )
}
