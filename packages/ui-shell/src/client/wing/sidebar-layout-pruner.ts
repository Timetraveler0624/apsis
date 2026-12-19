/**
 * Schema-faithful pruner for cold (non-adopted) DSH `ui-sidebar-right` persisted layouts
 * in `localStorage` (`dsh.sidebar-right.v1.<sessionId>`).
 *
 * When Apsis UI is disabled or switched back to Native DSH UI, `sidebarRight.closeIn(...)`
 * only closes tabs in already-adopted sessions; cold sessions would otherwise restore dead
 * Apsis tab kinds (`apsis-context`, `apsis-btw`, `apsis-artifact`) on next visit.
 *
 * Every mutation preserves DSH `persistence.ts` `validateReferences` invariants:
 * - Float panes require `tabs.length === 1` (removed cleanly if their sole tab is pruned).
 * - Split root (`axis: 'row'`, 2 dock children) collapses into the surviving non-empty child
 *   when one branch empties.
 * - `activeTabId` stays within `pane.tabs` (or `undefined` when empty), and `activePaneId`
 *   always references a surviving pane.
 * - If zero tabs remain after pruning, the session's storage key is removed cleanly so Native
 *   UI opens its fresh default sidebar without orphan tabs.
 */

export interface SidebarLayoutStorageLike {
  readonly length?: number
  key?(index: number): string | null
  getItem(key: string): string | null
  setItem?(key: string, value: string): void
  removeItem?(key: string): void
}

interface PersistedTabRecord {
  readonly id: string
  readonly kind: string
  readonly contentId: string
  readonly title: string
}

interface PersistedPaneNode {
  readonly kind: 'pane'
  readonly id: string
  readonly host: 'dock' | 'float'
  readonly tabs: readonly string[]
  readonly activeTabId?: string
  readonly rect?: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
}

interface PersistedSplitNode {
  readonly kind: 'split'
  readonly id: string
  readonly axis: 'row' | 'column'
  readonly children: readonly string[]
  readonly sizes: readonly number[]
}

type PersistedLayoutNode = PersistedPaneNode | PersistedSplitNode

interface PersistedLayoutState {
  readonly nodes: Record<string, PersistedLayoutNode>
  readonly tabs: Record<string, PersistedTabRecord>
  readonly rootId: string
  readonly floats: readonly string[]
  readonly activePaneId: string
  readonly expanded: boolean
  readonly mode: 'push' | 'fullscreen'
}

interface PersistedSurfaceSnapshot {
  readonly layout: PersistedLayoutState
  readonly minted: number
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pruneLayoutObject(
  layout: PersistedLayoutState,
  kindsToRemove: ReadonlySet<string>,
): { readonly changed: boolean; readonly removeKey: boolean; readonly nextLayout?: PersistedLayoutState } {
  if (!isPlainRecord(layout.tabs) || !isPlainRecord(layout.nodes)) {
    return { changed: false, removeKey: false }
  }
  if (typeof layout.rootId !== 'string' || typeof layout.activePaneId !== 'string') {
    return { changed: false, removeKey: false }
  }

  const removedTabIds = new Set<string>()
  const nextTabs: Record<string, PersistedTabRecord> = {}
  for (const [tabId, tab] of Object.entries(layout.tabs)) {
    if (isPlainRecord(tab) && typeof tab.kind === 'string' && kindsToRemove.has(tab.kind)) {
      removedTabIds.add(tabId)
    } else {
      nextTabs[tabId] = tab
    }
  }

  if (removedTabIds.size === 0) {
    return { changed: false, removeKey: false }
  }

  // Zero surviving tabs -> delete the storage key so Native UI starts clean.
  if (Object.keys(nextTabs).length === 0) {
    return { changed: true, removeKey: true }
  }

  const nextNodes: Record<string, PersistedLayoutNode> = {}
  const removedFloatIds = new Set<string>()

  for (const [nodeId, rawNode] of Object.entries(layout.nodes)) {
    if (!isPlainRecord(rawNode)) {
      nextNodes[nodeId] = rawNode
      continue
    }
    if (rawNode.kind === 'split') {
      if (!Array.isArray(rawNode.children) || !Array.isArray(rawNode.sizes)) {
        return { changed: false, removeKey: false }
      }
      nextNodes[nodeId] = {
        ...rawNode,
        children: [...rawNode.children],
        sizes: [...rawNode.sizes],
      }
      continue
    }
    if (rawNode.kind === 'pane') {
      const remainingTabs = Array.isArray(rawNode.tabs)
        ? rawNode.tabs.filter(tid => !removedTabIds.has(tid) && nextTabs[tid] !== undefined)
        : []
      if (rawNode.host === 'float') {
        if (remainingTabs.length !== 1) {
          removedFloatIds.add(nodeId)
          continue
        }
        nextNodes[nodeId] = {
          ...rawNode,
          tabs: remainingTabs,
          activeTabId: remainingTabs[0]!,
        }
        continue
      }
      const nextActiveTabId =
        remainingTabs.length === 0
          ? undefined
          : rawNode.activeTabId && remainingTabs.includes(rawNode.activeTabId)
            ? rawNode.activeTabId
            : remainingTabs[0]!
      const nextPane: PersistedPaneNode = {
        kind: 'pane',
        id: rawNode.id,
        host: 'dock',
        tabs: remainingTabs,
        ...(nextActiveTabId !== undefined ? { activeTabId: nextActiveTabId } : {}),
      }
      nextNodes[nodeId] = nextPane
    }
  }

  const nextFloats = Array.isArray(layout.floats)
    ? layout.floats.filter(fid => !removedFloatIds.has(fid) && nextNodes[fid]?.kind === 'pane')
    : []

  // Collapse a 2-child root split if one dock child became empty and the other still has tabs.
  let nextRootId = layout.rootId
  const rootNode = nextNodes[nextRootId]
  if (rootNode && rootNode.kind === 'split' && rootNode.children.length === 2) {
    const leftId = rootNode.children[0]!
    const rightId = rootNode.children[1]!
    const leftNode = nextNodes[leftId]
    const rightNode = nextNodes[rightId]
    const leftEmpty = leftNode?.kind === 'pane' && leftNode.tabs.length === 0
    const rightEmpty = rightNode?.kind === 'pane' && rightNode.tabs.length === 0
    if (leftEmpty && !rightEmpty && rightNode) {
      delete nextNodes[nextRootId]
      delete nextNodes[leftId]
      nextRootId = rightId
    } else if (rightEmpty && !leftEmpty && leftNode) {
      delete nextNodes[nextRootId]
      delete nextNodes[rightId]
      nextRootId = leftId
    } else if (leftEmpty && rightEmpty && leftNode) {
      // Both dock panes empty (only floats remain) -> collapse to a single empty dock root pane
      delete nextNodes[nextRootId]
      delete nextNodes[rightId]
      nextRootId = leftId
    }
  }

  // Pick a valid surviving activePaneId.
  let nextActivePaneId = layout.activePaneId
  const currentActiveNode = nextNodes[nextActivePaneId]
  const currentActiveEmptyDock =
    currentActiveNode?.kind === 'pane' &&
    currentActiveNode.host === 'dock' &&
    currentActiveNode.tabs.length === 0
  if (!currentActiveNode || currentActiveNode.kind !== 'pane' || currentActiveEmptyDock) {
    const survivingPanes = Object.values(nextNodes).filter(
      (n): n is PersistedPaneNode => n.kind === 'pane',
    )
    const nonEmptyDock = survivingPanes.find(p => p.host === 'dock' && p.tabs.length > 0)
    const nonEmptyAny = survivingPanes.find(p => p.tabs.length > 0)
    const anyDock = survivingPanes.find(p => p.host === 'dock')
    nextActivePaneId = (nonEmptyDock ?? nonEmptyAny ?? anyDock ?? survivingPanes[0])?.id ?? nextRootId
  }

  return {
    changed: true,
    removeKey: false,
    nextLayout: {
      ...layout,
      nodes: nextNodes,
      tabs: nextTabs,
      rootId: nextRootId,
      floats: nextFloats,
      activePaneId: nextActivePaneId,
    },
  }
}

/**
 * Removes specified tab kinds from all persisted `dsh.sidebar-right.v1.<sessionId>` layouts
 * in browser `localStorage`, preserving native tabs and valid split/float invariants.
 */
export function pruneTabKindsFromPersistedSidebarLayouts(
  storage: SidebarLayoutStorageLike | null | undefined,
  kindsToRemove: readonly string[],
  storagePrefix = 'dsh.sidebar-right.v1.',
  knownSessionIds?: Iterable<string>,
): number {
  if (!storage || typeof storage.getItem !== 'function' || kindsToRemove.length === 0) {
    return 0
  }

  const kindsSet = new Set(kindsToRemove)
  const keys = new Set<string>()

  try {
    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i)
        if (typeof k === 'string' && k.startsWith(storagePrefix)) {
          keys.add(k)
        }
      }
    }
  } catch {
    // Storage enumeration may be restricted in sandboxed contexts; fall back to `knownSessionIds`.
  }

  if (knownSessionIds) {
    for (const sid of knownSessionIds) {
      if (typeof sid === 'string' && sid.length > 0) {
        keys.add(`${storagePrefix}${sid}`)
      }
    }
  }

  let modifiedCount = 0

  for (const key of keys) {
    const sessionId = key.slice(storagePrefix.length)
    if (!sessionId) continue
    let raw: string | null = null
    try {
      raw = storage.getItem(key)
    } catch {
      continue
    }
    if (!raw) continue

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      continue
    }

    if (!isPlainRecord(parsed) || !isPlainRecord(parsed.bySession)) continue
    const savedSurface = parsed.bySession[sessionId] as PersistedSurfaceSnapshot | undefined
    if (!isPlainRecord(savedSurface) || !isPlainRecord(savedSurface.layout)) continue

    let result: ReturnType<typeof pruneLayoutObject>
    try {
      result = pruneLayoutObject(savedSurface.layout, kindsSet)
    } catch {
      // Isolate malformed/corrupted layout entries so remaining valid keys still prune cleanly (`UX4-P2-09`).
      continue
    }
    if (!result.changed) continue

    try {
      if (result.removeKey) {
        if (typeof storage.removeItem === 'function') {
          storage.removeItem(key)
          modifiedCount += 1
        }
      } else if (result.nextLayout && typeof storage.setItem === 'function') {
        const nextEnvelope = {
          bySession: {
            [sessionId]: {
              layout: result.nextLayout,
              minted: savedSurface.minted,
            },
          },
        }
        storage.setItem(key, JSON.stringify(nextEnvelope))
        modifiedCount += 1
      }
    } catch {
      // Ignore quota or storage write errors during teardown.
    }
  }

  return modifiedCount
}
