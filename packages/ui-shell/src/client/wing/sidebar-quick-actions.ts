import type { ShellTranslate } from '../i18n.js'
import type { HostObservable } from '../shell/layout-store.js'
import { normalizeApsisSessionId } from '../chat/apsis-stores.js'

/** Upstream DSH tab kind for `ui-sidebar-files`. */
export const SIDEBAR_FILES_TAB_KIND = 'files'
/** Upstream DSH tab kind for `ui-sidebar-terminal`. */
export const SIDEBAR_TERMINAL_TAB_KIND = 'terminal'
/** Upstream DSH shortcut ID for opening the workspace file tree. */
export const SIDEBAR_FILES_SHORTCUT_ID = 'workspace.files'
/** Upstream DSH shortcut ID for opening a terminal. */
export const SIDEBAR_TERMINAL_SHORTCUT_ID = 'terminal.new'

export type SidebarTabHostKind = 'dock' | 'float'

export interface SidebarQuickActionTabLike {
  readonly id: string
  readonly kind: string
}

export interface SidebarQuickActionOpenTabLike {
  readonly sessionId: string
  readonly tabId: string
  readonly kind: string
}

export interface SidebarRightPaneNodeLike {
  readonly kind?: string
  readonly id?: string
  readonly host?: SidebarTabHostKind
  readonly tabs?: readonly string[]
  readonly activeTabId?: string
}

export interface SidebarRightLayoutLike {
  readonly expanded?: boolean
  readonly activePaneId?: string
  readonly floats?: readonly string[]
  readonly nodes?: Readonly<Record<string, SidebarRightPaneNodeLike | undefined>>
  readonly tabs?: Readonly<Record<string, SidebarQuickActionTabLike | undefined>>
}

export interface SidebarRightSurfaceSnapshotLike {
  readonly bySession?: Readonly<
    Record<string, { readonly layout?: SidebarRightLayoutLike } | undefined>
  >
}

export interface SidebarRightSurfaceStoreLike {
  getSnapshot(): SidebarRightSurfaceSnapshotLike | undefined
  subscribe(listener: () => void): () => void
}

export interface SidebarQuickActionServiceLike {
  readonly mounted?: HostObservable<string | undefined>
  readonly openTabs?: HostObservable<readonly SidebarQuickActionOpenTabLike[]>
  openTab(kind: string, options?: Record<string, unknown>): void
  tabsIn?(sessionId: string): readonly SidebarQuickActionTabLike[]
  active?(): SidebarQuickActionTabLike | undefined
  focus?(tabId: string): void
  isExpanded?(): boolean
  toggleExpanded?(): void
  /** Optional layout/host hooks exposed by hosts or test doubles. */
  layoutOf?(sessionId: string): SidebarRightLayoutLike | undefined
  tabHost?(tabId: string): SidebarTabHostKind | undefined
  subscribe?(listener: () => void): () => void
  subscribeSession?(sessionId: string, listener: () => void): () => void
  readonly tabDomain?: {
    occurrence?(
      sessionId: string,
      tab: { readonly id: string },
    ): { readonly paneId?: string | undefined } | undefined
  }
  /** Runtime adoption map present on upstream `SidebarRightController` (read-only defensive access). */
  readonly adopted?: ReadonlyMap<string, { readonly store?: SidebarRightSurfaceStoreLike }>
}

export interface SidebarShortcutCatalogEntryLike {
  readonly id: string
  readonly keys?: readonly string[]
  readonly aria?: string
}

export interface SidebarShortcutsServiceLike {
  readonly catalog?: HostObservable<readonly SidebarShortcutCatalogEntryLike[]>
}

export interface SessionCwdRecordLike {
  readonly id?: string
  readonly cwd?: string
}

export interface SidebarQuickActionsState {
  readonly available: boolean
  readonly hasWorkspace: boolean
  readonly filesActive: boolean
  readonly terminalActive: boolean
  readonly hasOpenTerminal: boolean
  readonly filesShortcutDisplay?: string
  readonly filesShortcutAria?: string
  readonly terminalShortcutDisplay?: string
  readonly terminalShortcutAria?: string
}

const RIGHTBAR_SLOT_SELECTOR = "[data-apsis-slot='rightbar']"
const RIGHTBAR_LAYOUT_ATTR_FILTER = [
  'data-dockkit-pane-active',
  'data-dockkit-float-active',
  'data-dockkit-host',
  'data-dockkit-float',
  'data-sidebar-right-open',
  'aria-selected',
  'hidden',
]

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function safeCall<T>(fn: () => T): T | undefined {
  try {
    return fn()
  } catch {
    return undefined
  }
}

/**
 * Resolves the bound workspace path (`cwd`) for `sessionId` across direct `useSession`
 * state and global `sessions.byId` map (defending against `s_` prefix differences).
 */
export function resolveSessionCwd(
  sessionId: string | undefined | null,
  directCwd?: string | null,
  sessionsById?: Readonly<Record<string, SessionCwdRecordLike | undefined>> | null,
): string | null {
  const direct = nonEmptyString(directCwd)
  if (direct) return direct
  const rawId = nonEmptyString(sessionId)
  if (!rawId || !sessionsById) return null

  const exact = nonEmptyString(sessionsById[rawId]?.cwd)
  if (exact) return exact

  const norm = normalizeApsisSessionId(rawId)
  if (!norm) return null
  if (norm !== rawId) {
    const normalizedHit = nonEmptyString(sessionsById[norm]?.cwd)
    if (normalizedHit) return normalizedHit
  }
  const prefixedHit = nonEmptyString(sessionsById[`s_${norm}`]?.cwd)
  if (prefixedHit) return prefixedHit

  for (const record of Object.values(sessionsById)) {
    if (!record) continue
    const recId = nonEmptyString(record.id)
    if (recId && normalizeApsisSessionId(recId) === norm) {
      const hit = nonEmptyString(record.cwd)
      if (hit) return hit
    }
  }
  return null
}

const SYMBOL_MODIFIERS = new Set(['⌘', '⌥', '⇧', '⌃'])

/**
 * Formats shortcut key caps (`['Ctrl', 'P']` -> `'Ctrl+P'`, `['⌘', 'P']` -> `'⌘P'`).
 */
export function formatShortcutKeys(keys: readonly string[] | undefined | null): string | undefined {
  if (!Array.isArray(keys) || keys.length === 0) return undefined
  const clean = keys.map(k => (typeof k === 'string' ? k.trim() : '')).filter(Boolean)
  if (clean.length === 0) return undefined
  const compactSymbols = clean.slice(0, -1).every(part => SYMBOL_MODIFIERS.has(part))
  return compactSymbols ? clean.join('') : clean.join('+')
}

export function resolveSidebarQuickShortcut(
  catalog: readonly SidebarShortcutCatalogEntryLike[] | undefined | null,
  shortcutId: string,
): { readonly display?: string; readonly aria?: string } {
  if (!Array.isArray(catalog) || catalog.length === 0) return {}
  const entry = catalog.find(item => item?.id === shortcutId)
  if (!entry) return {}
  const display = formatShortcutKeys(entry.keys)
  const aria = nonEmptyString(entry.aria) ?? undefined
  return {
    ...(display ? { display } : {}),
    ...(aria ? { aria } : {}),
  }
}

function resolveEffectiveSessionId(
  sidebarRight: SidebarQuickActionServiceLike,
  sessionId?: string | null,
): string | null {
  return (
    nonEmptyString(sessionId) ??
    nonEmptyString(safeCall(() => sidebarRight.mounted?.getSnapshot()))
  )
}

function resolveAdoptedSessionStore(
  sidebarRight: SidebarQuickActionServiceLike,
  sessionId?: string | null,
): { readonly key: string; readonly store: SidebarRightSurfaceStoreLike } | undefined {
  const adopted = sidebarRight.adopted
  if (!adopted || typeof adopted.get !== 'function') return undefined

  const sid = resolveEffectiveSessionId(sidebarRight, sessionId)
  if (!sid) return undefined

  const direct = adopted.get(sid)?.store
  if (direct && typeof direct.getSnapshot === 'function') {
    return { key: sid, store: direct }
  }

  const norm = normalizeApsisSessionId(sid)
  if (norm && norm !== sid) {
    const normStore = adopted.get(norm)?.store
    if (normStore && typeof normStore.getSnapshot === 'function') {
      return { key: norm, store: normStore }
    }
  }
  if (norm && !sid.startsWith('s_')) {
    const prefKey = `s_${norm}`
    const prefStore = adopted.get(prefKey)?.store
    if (prefStore && typeof prefStore.getSnapshot === 'function') {
      return { key: prefKey, store: prefStore }
    }
  }
  return undefined
}

function readSessionLayout(
  sidebarRight: SidebarQuickActionServiceLike,
  sessionId?: string | null,
): SidebarRightLayoutLike | undefined {
  const sid = resolveEffectiveSessionId(sidebarRight, sessionId)
  if (sid && typeof sidebarRight.layoutOf === 'function') {
    const direct = safeCall(() => sidebarRight.layoutOf?.(sid))
    if (direct) return direct
  }
  const adopted = resolveAdoptedSessionStore(sidebarRight, sid)
  if (adopted) {
    const snapshot = safeCall(() => adopted.store.getSnapshot())
    const surface = snapshot?.bySession?.[adopted.key] ?? (sid ? snapshot?.bySession?.[sid] : undefined)
    if (surface?.layout) return surface.layout
  }
  return undefined
}

function findTabHostInLayout(
  layout: SidebarRightLayoutLike | undefined,
  tabId: string,
): SidebarTabHostKind | undefined {
  if (!layout?.nodes) return undefined
  for (const node of Object.values(layout.nodes)) {
    if (!node || node.kind !== 'pane') continue
    if (Array.isArray(node.tabs) && node.tabs.includes(tabId)) {
      if (node.host === 'float' || node.host === 'dock') return node.host
      if (node.id && Array.isArray(layout.floats) && layout.floats.includes(node.id)) {
        return 'float'
      }
      return 'dock'
    }
  }
  return undefined
}

function findTabHostInDom(
  tabId: string,
  doc: Document | undefined,
): SidebarTabHostKind | undefined {
  if (!doc || typeof doc.querySelectorAll !== 'function') return undefined
  const nodes = safeCall(() => Array.from(doc.querySelectorAll('[data-dockkit-content]')))
  if (!nodes) return undefined
  for (const el of nodes) {
    if (el.getAttribute('data-dockkit-content') !== tabId) continue
    if (el.hasAttribute('data-dockkit-float')) return 'float'
    if (typeof el.closest === 'function') {
      if (el.closest('[data-dockkit-float]') !== null) return 'float'
      if (el.closest("[data-dockkit-host='float']") !== null) return 'float'
      if (el.closest("[data-dockkit-host='dock']") !== null) return 'dock'
    }
    return 'dock'
  }
  return undefined
}

/**
 * Resolves whether `tabId` currently resides in a docked pane (`'dock'`) or detached
 * floating window (`'float'`), checking explicit hooks, layout state, tabDomain, and DOM.
 */
export function resolveSidebarTabHost(
  sidebarRight: SidebarQuickActionServiceLike | null | undefined,
  sessionId: string | null | undefined,
  tabId: string,
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): SidebarTabHostKind | undefined {
  if (!sidebarRight || !tabId) return undefined

  if (typeof sidebarRight.tabHost === 'function') {
    const explicit = safeCall(() => sidebarRight.tabHost?.(tabId))
    if (explicit === 'dock' || explicit === 'float') return explicit
  }

  const layout = readSessionLayout(sidebarRight, sessionId)
  const fromLayout = findTabHostInLayout(layout, tabId)
  if (fromLayout) return fromLayout

  const sid = resolveEffectiveSessionId(sidebarRight, sessionId)
  if (sid && typeof sidebarRight.tabDomain?.occurrence === 'function') {
    const occ = safeCall(() => sidebarRight.tabDomain?.occurrence?.(sid, { id: tabId }))
    if (occ && 'paneId' in occ) {
      return occ.paneId === undefined ? 'float' : 'dock'
    }
  }

  return findTabHostInDom(tabId, doc)
}

function findExistingTabIdByKind(
  sidebarRight: SidebarQuickActionServiceLike,
  kind: string,
  sessionId?: string | null,
): string | undefined {
  const activeTab = safeCall(() => sidebarRight.active?.())
  if (activeTab?.kind === kind && activeTab.id) {
    return activeTab.id
  }

  const layout = readSessionLayout(sidebarRight, sessionId)
  if (layout?.tabs) {
    for (const tab of Object.values(layout.tabs)) {
      if (tab && tab.kind === kind && tab.id) return tab.id
    }
  }

  const sid = resolveEffectiveSessionId(sidebarRight, sessionId)
  if (sid && typeof sidebarRight.tabsIn === 'function') {
    const tabs = safeCall(() => sidebarRight.tabsIn?.(sid))
    const match = tabs?.find(tab => tab.kind === kind && Boolean(tab.id))
    if (match) return match.id
  }

  const inventory = safeCall(() => sidebarRight.openTabs?.getSnapshot())
  if (sid && Array.isArray(inventory)) {
    const norm = normalizeApsisSessionId(sid)
    const match = inventory.find(
      entry =>
        entry.kind === kind &&
        Boolean(entry.tabId) &&
        (entry.sessionId === sid ||
          (norm !== '' && normalizeApsisSessionId(entry.sessionId) === norm)),
    )
    if (match) return match.tabId
  }

  return undefined
}

/**
 * Subscribes to active tab/pane/float/expand changes for `sessionId` across:
 * 1. `sidebarRight.mounted` and `sidebarRight.openTabs`
 * 2. Optional `sidebarRight.subscribe` / `sidebarRight.subscribeSession` hooks
 * 3. Upstream `SidebarRightController`'s per-session adopted surface store (dynamically rebound)
 * 4. Scoped DOM `MutationObserver` on `[data-apsis-slot='rightbar']` (and any body-portaled
 *    `[data-dockkit-float]` windows) as a zero-coupling fallback.
 */
export function subscribeSidebarRightLayout(
  sidebarRight: SidebarQuickActionServiceLike | null | undefined,
  sessionId: string | null | undefined,
  listener: () => void,
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): () => void {
  if (!sidebarRight) return () => {}

  let disposed = false
  const emit = (): void => {
    if (!disposed) listener()
  }

  const cleanups: Array<() => void> = []
  let boundStore: SidebarRightSurfaceStoreLike | null = null
  let unsubStore: (() => void) | null = null

  const syncAdoptedStoreSubscription = (): void => {
    if (disposed) return
    const resolved = resolveAdoptedSessionStore(sidebarRight, sessionId)
    const nextStore = resolved?.store ?? null
    if (nextStore === boundStore) return
    unsubStore?.()
    unsubStore = null
    boundStore = nextStore
    if (nextStore && typeof nextStore.subscribe === 'function') {
      unsubStore = nextStore.subscribe(emit)
    }
  }

  const handleInventoryOrMountChange = (): void => {
    syncAdoptedStoreSubscription()
    emit()
  }

  if (sidebarRight.mounted && typeof sidebarRight.mounted.subscribe === 'function') {
    cleanups.push(sidebarRight.mounted.subscribe(handleInventoryOrMountChange))
  }
  if (sidebarRight.openTabs && typeof sidebarRight.openTabs.subscribe === 'function') {
    cleanups.push(sidebarRight.openTabs.subscribe(handleInventoryOrMountChange))
  }
  if (typeof sidebarRight.subscribe === 'function') {
    cleanups.push(sidebarRight.subscribe(emit))
  }
  const sid = resolveEffectiveSessionId(sidebarRight, sessionId)
  if (sid && typeof sidebarRight.subscribeSession === 'function') {
    cleanups.push(sidebarRight.subscribeSession(sid, emit))
  }

  syncAdoptedStoreSubscription()

  // Scoped DOM observer fallback so active tab/pane/float changes stay reactive even when the
  // host hides its internal session store behind private fields.
  let rightbarObserver: MutationObserver | null = null
  if (doc && typeof MutationObserver === 'function' && typeof doc.querySelector === 'function') {
    const rightbar = doc.querySelector(RIGHTBAR_SLOT_SELECTOR)
    if (rightbar) {
      rightbarObserver = new MutationObserver(() => {
        syncAdoptedStoreSubscription()
        emit()
      })
      rightbarObserver.observe(rightbar, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: RIGHTBAR_LAYOUT_ATTR_FILTER,
      })
    }
  }

  return () => {
    if (disposed) return
    disposed = true
    unsubStore?.()
    unsubStore = null
    boundStore = null
    rightbarObserver?.disconnect()
    rightbarObserver = null
    for (const dispose of cleanups) {
      try {
        dispose()
      } catch {
        // Isolate subscriber cleanup failures.
      }
    }
    cleanups.length = 0
  }
}

/**
 * Resolves quick-entry availability, workspace readiness, active state (supporting both docked
 * panes and detached floating windows), and live shortcut hints for native Files & Terminal tabs.
 */
export function resolveSidebarQuickActionsState(input: {
  readonly sessionId?: string | null
  readonly sidebarRight?: SidebarQuickActionServiceLike | null
  readonly cwd?: string | null
  readonly shortcutCatalog?: readonly SidebarShortcutCatalogEntryLike[] | null
  readonly doc?: Document
}): SidebarQuickActionsState {
  const sidebarRight = input.sidebarRight ?? null
  const available = Boolean(sidebarRight && typeof sidebarRight.openTab === 'function')
  const hasWorkspace = nonEmptyString(input.cwd) !== null

  const layout = available && sidebarRight ? readSessionLayout(sidebarRight, input.sessionId) : undefined
  const expanded = available
    ? typeof layout?.expanded === 'boolean'
      ? layout.expanded
      : Boolean(safeCall(() => sidebarRight?.isExpanded?.()))
    : false

  const activeTab = available ? safeCall(() => sidebarRight?.active?.()) : undefined
  const activeHost =
    available && sidebarRight && activeTab?.id
      ? resolveSidebarTabHost(sidebarRight, input.sessionId, activeTab.id, input.doc)
      : undefined
  // Detached floating dockkit panes are visible even while the docked column is collapsed.
  const activeTabVisible =
    activeTab !== undefined && (activeHost === 'float' || expanded)

  const hasOpenTerminal =
    available && sidebarRight
      ? findExistingTabIdByKind(sidebarRight, SIDEBAR_TERMINAL_TAB_KIND, input.sessionId) !== undefined
      : false

  const filesShortcut = resolveSidebarQuickShortcut(input.shortcutCatalog, SIDEBAR_FILES_SHORTCUT_ID)
  const terminalShortcut = resolveSidebarQuickShortcut(
    input.shortcutCatalog,
    SIDEBAR_TERMINAL_SHORTCUT_ID,
  )

  return {
    available,
    hasWorkspace,
    filesActive: activeTabVisible && activeTab.kind === SIDEBAR_FILES_TAB_KIND,
    terminalActive: activeTabVisible && activeTab.kind === SIDEBAR_TERMINAL_TAB_KIND,
    hasOpenTerminal,
    ...(filesShortcut.display ? { filesShortcutDisplay: filesShortcut.display } : {}),
    ...(filesShortcut.aria ? { filesShortcutAria: filesShortcut.aria } : {}),
    ...(terminalShortcut.display ? { terminalShortcutDisplay: terminalShortcut.display } : {}),
    ...(terminalShortcut.aria ? { terminalShortcutAria: terminalShortcut.aria } : {}),
  }
}

function matchesSessionScope(el: Element, sessionId: string | null | undefined): boolean {
  const sid = nonEmptyString(sessionId)
  if (!sid || typeof el.closest !== 'function') return true
  const owner = el.closest('[data-sidebar-right-session]')
  if (!owner) return true
  const ownerId = nonEmptyString(owner.getAttribute('data-sidebar-right-session'))
  if (!ownerId) return true
  if (ownerId === sid) return true
  const normSid = normalizeApsisSessionId(sid)
  return normSid !== '' && normalizeApsisSessionId(ownerId) === normSid
}

function hasInertAncestor(el: Element): boolean {
  let cur: Element | null = el
  while (cur) {
    if (
      cur.hasAttribute('inert') ||
      (cur as HTMLElement & { readonly inert?: boolean }).inert === true
    ) {
      return true
    }
    cur = cur.parentElement ?? null
  }
  return false
}

function isContainerVisibleForFocus(container: Element): boolean {
  if ('isConnected' in container && container.isConnected === false) return false
  if (container.hasAttribute('hidden') || container.getAttribute('aria-hidden') === 'true') {
    return false
  }
  if (hasInertAncestor(container)) return false
  if (typeof container.closest === 'function') {
    if (
      container.closest('[hidden]') !== null ||
      container.closest('[aria-hidden="true"]') !== null ||
      container.closest('[inert]') !== null
    ) {
      return false
    }
    const inFloat =
      container.hasAttribute('data-dockkit-float') ||
      container.closest('[data-dockkit-float]') !== null ||
      container.closest("[data-dockkit-host='float']") !== null
    if (!inFloat) {
      if (container.closest("[data-apsis-rightbar-surface='collapsed']") !== null) return false
      const panel = container.closest('[data-sidebar-right-panel]')
      if (panel !== null && !panel.hasAttribute('data-sidebar-right-open')) return false
    }
  }
  return true
}

function findVisibleTerminalContainer(
  tabId: string,
  sessionId: string | null | undefined,
  doc: Document,
): Element | null {
  if (typeof doc.querySelectorAll !== 'function') return null

  const dockkitHosts = safeCall(() => Array.from(doc.querySelectorAll('[data-dockkit-content]'))) ?? []
  for (const el of dockkitHosts) {
    if (el.getAttribute('data-dockkit-content') !== tabId) continue
    if (!matchesSessionScope(el, sessionId)) continue
    if (isContainerVisibleForFocus(el)) return el
  }

  // Fallback for wrappers exposing `data-sidebar-right-tab` without `data-dockkit-content`;
  // require `[data-sidebar-terminal]` so we skip the tab strip title `<span>`.
  const sidebarTabNodes =
    safeCall(() => Array.from(doc.querySelectorAll('[data-sidebar-right-tab]'))) ?? []
  for (const el of sidebarTabNodes) {
    if (el.getAttribute('data-sidebar-right-tab') !== tabId) continue
    if (!matchesSessionScope(el, sessionId)) continue
    if (!isContainerVisibleForFocus(el)) continue
    if (
      el.hasAttribute('data-sidebar-terminal') ||
      (typeof el.querySelector === 'function' && el.querySelector('[data-sidebar-terminal]') !== null)
    ) {
      return el
    }
  }

  return null
}

function isDisabledControl(el: Element): boolean {
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return true
  return (el as { readonly disabled?: boolean }).disabled === true
}

function findTerminalFocusTarget(container: Element): Element | null {
  const query =
    typeof container.querySelector === 'function' ? container.querySelector.bind(container) : undefined
  if (!query) return container

  const terminalRoot = container.hasAttribute('data-sidebar-terminal')
    ? container
    : query('[data-sidebar-terminal]')

  if (terminalRoot && typeof terminalRoot.querySelector === 'function') {
    const xtermInput = terminalRoot.querySelector('.xterm-helper-textarea')
    if (xtermInput && !isDisabledControl(xtermInput)) return xtermInput

    const anyTextarea = terminalRoot.querySelector('textarea')
    if (anyTextarea && !isDisabledControl(anyTextarea)) return anyTextarea

    // Recovery/empty terminal states without an xterm screen expose an action button inside
    // `[data-sidebar-terminal]` (never target buttons outside it, such as tab-strip close buttons).
    const actionButton = terminalRoot.querySelector('button')
    if (actionButton && !isDisabledControl(actionButton)) return actionButton
  } else {
    const xtermInput = query('.xterm-helper-textarea')
    if (xtermInput && !isDisabledControl(xtermInput)) return xtermInput
  }

  return container
}

function focusElementSafely(el: Element): boolean {
  const focusable = el as HTMLElement
  if (typeof focusable.focus !== 'function') return false
  try {
    focusable.focus({ preventScroll: true })
    return true
  } catch {
    try {
      focusable.focus()
      return true
    } catch {
      return false
    }
  }
}

/**
 * Moves DOM keyboard focus into the visible xterm input (`.xterm-helper-textarea`, or recovery/pane
 * fallback) of a mounted `ui-sidebar-terminal` tab. Upstream `sidebarRight.focus(tabId)` only
 * updates dockkit selection state and is a no-op when the tab is already active/visible, leaving
 * keyboard focus on the header quick-entry button unless we explicitly focus xterm here.
 */
export function focusSidebarTerminalDom(
  tabId: string,
  options?: {
    readonly sessionId?: string | null
    readonly doc?: Document
  },
): boolean {
  if (!tabId) return false
  const doc = options?.doc ?? (typeof document !== 'undefined' ? document : undefined)
  if (!doc) return false
  const container = findVisibleTerminalContainer(tabId, options?.sessionId, doc)
  if (!container) return false
  const target = findTerminalFocusTarget(container)
  if (!target) return false
  return focusElementSafely(target)
}

function scheduleTerminalDomFocusRetry(
  tabId: string,
  options: { readonly sessionId?: string | null; readonly doc: Document },
): void {
  const { doc, sessionId } = options
  const originActive = 'activeElement' in doc ? doc.activeElement : null
  const run = (): void => {
    const container = findVisibleTerminalContainer(tabId, sessionId, doc)
    if (!container) return
    const target = findTerminalFocusTarget(container)
    if (!target) return
    const liveActive = 'activeElement' in doc ? doc.activeElement : null
    if (liveActive === target) return
    const activeOutsideUnrelated =
      liveActive !== null &&
      liveActive !== originActive &&
      liveActive !== doc.body &&
      liveActive !== doc.documentElement &&
      !(typeof container.contains === 'function' && container.contains(liveActive))
    if (activeOutsideUnrelated) return
    focusElementSafely(target)
  }
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(run)
  } else if (typeof queueMicrotask === 'function') {
    queueMicrotask(run)
  }
}

function focusExistingTabRespectingHost(
  sidebarRight: SidebarQuickActionServiceLike,
  tabId: string,
  options?: { readonly sessionId?: string | null; readonly doc?: Document },
): boolean {
  if (typeof sidebarRight.focus !== 'function') return false
  const host = resolveSidebarTabHost(sidebarRight, options?.sessionId, tabId, options?.doc)
  // Only expand the collapsed docked column when the target tab actually lives in a docked pane;
  // never expand the unrelated docked column to raise a detached floating window.
  if (host !== 'float' && typeof sidebarRight.isExpanded === 'function' && !sidebarRight.isExpanded()) {
    sidebarRight.toggleExpanded?.()
  }
  sidebarRight.focus(tabId)
  return true
}

/**
 * Opens or focuses `ui-sidebar-files` (`kind: 'files'`) across both docked and floating panes:
 * - Returns `false` cleanly without opening an error view when no workspace is bound.
 * - If a Files tab already exists anywhere in the session (docked or floating), focuses it
 *   without duplicating it or needlessly expanding a collapsed docked column for a floating pane.
 * - Otherwise opens a new Files tab via `openTab('files')`.
 */
export function openOrFocusSidebarFiles(
  sidebarRight: SidebarQuickActionServiceLike | null | undefined,
  options?: {
    readonly sessionId?: string | null
    readonly hasWorkspace?: boolean
    readonly doc?: Document
  },
): boolean {
  if (!sidebarRight || typeof sidebarRight.openTab !== 'function') return false
  if (options?.hasWorkspace === false) return false
  try {
    const existingId = findExistingTabIdByKind(
      sidebarRight,
      SIDEBAR_FILES_TAB_KIND,
      options?.sessionId,
    )
    if (existingId && focusExistingTabRespectingHost(sidebarRight, existingId, options)) {
      return true
    }
    sidebarRight.openTab(SIDEBAR_FILES_TAB_KIND)
    return true
  } catch {
    return false
  }
}

/**
 * Opens or focuses `ui-sidebar-terminal` (`kind: 'terminal'`) across docked and floating panes:
 * - When a terminal tab already exists in the session (and `forceNew` is not set), focuses it
 *   (expanding the docked column ONLY if that terminal is docked and collapsed — never expanding
 *   the docked column for a detached floating terminal) and moves DOM keyboard focus directly into
 *   its xterm input (`.xterm-helper-textarea`), with a post-commit retry when unhiding/expanding.
 * - Otherwise (or when `forceNew` is true, e.g. Shift+click), opens a fresh terminal tab.
 */
export function openOrFocusSidebarTerminal(
  sidebarRight: SidebarQuickActionServiceLike | null | undefined,
  options?: {
    readonly sessionId?: string | null
    readonly forceNew?: boolean
    readonly doc?: Document
  },
): boolean {
  if (!sidebarRight || typeof sidebarRight.openTab !== 'function') return false
  try {
    if (!options?.forceNew) {
      const existingId = findExistingTabIdByKind(
        sidebarRight,
        SIDEBAR_TERMINAL_TAB_KIND,
        options?.sessionId,
      )
      if (existingId && focusExistingTabRespectingHost(sidebarRight, existingId, options)) {
        const doc = options?.doc ?? (typeof document !== 'undefined' ? document : undefined)
        if (doc && !focusSidebarTerminalDom(existingId, { sessionId: options?.sessionId, doc })) {
          scheduleTerminalDomFocusRetry(existingId, { sessionId: options?.sessionId, doc })
        }
        return true
      }
    }
    sidebarRight.openTab(SIDEBAR_TERMINAL_TAB_KIND)
    return true
  } catch {
    return false
  }
}

export function buildFilesQuickTooltip(state: SidebarQuickActionsState, t: ShellTranslate): string {
  if (!state.hasWorkspace) {
    return t('header.quick.filesNoWorkspace')
  }
  if (state.filesShortcutDisplay) {
    return t('header.quick.filesWithShortcut', { shortcut: state.filesShortcutDisplay })
  }
  return t('header.quick.files')
}

export function buildTerminalQuickTooltip(
  state: SidebarQuickActionsState,
  t: ShellTranslate,
): string {
  if (state.hasOpenTerminal) {
    return state.terminalShortcutDisplay
      ? t('header.quick.terminalFocusHintWithShortcut', { shortcut: state.terminalShortcutDisplay })
      : t('header.quick.terminalFocusHint')
  }
  if (!state.hasWorkspace) {
    return state.terminalShortcutDisplay
      ? t('header.quick.terminalDefaultDirWithShortcut', { shortcut: state.terminalShortcutDisplay })
      : t('header.quick.terminalDefaultDir')
  }
  return state.terminalShortcutDisplay
    ? t('header.quick.terminalWithShortcut', { shortcut: state.terminalShortcutDisplay })
    : t('header.quick.terminal')
}
