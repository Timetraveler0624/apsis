/**
 * Lifecycle-managed mitigation for upstream `@deepseek-ai/dsh-client-ui-sidebar-files`
 * universal-subject `:has()` rules (`[data-files-navigator-row]:has(...) > :not(...)`).
 *
 * Blink registers rules with a universal rightmost compound (`:not(.class)`) following `:has()`
 * into the global `UniversalBucket`, forcing ancestor `:has()` evaluation on every element during
 * `RecalcStyle` even when `[data-files-navigator-row]` is not visible in the document.
 *
 * While no visible `[data-files-navigator-row]` is active, this guard parks ONLY those two
 * universal-subject `:has()` rules and restores the exact original `<style>` text byte-for-byte
 * the instant a Files/DocumentPreview navigator becomes visible (docked or detached float),
 * when a parked `<style>` leaves `document.head` (so reinsertion starts clean), OR on `dispose()`
 * (zero residue on hot-disable), without clobbering external live edits to `<style>` content.
 */

const TARGET_MARKER = '[data-files-navigator-row]:has('
const RIGHTBAR_SLOT_SELECTOR = "[data-apsis-slot='rightbar']"
const RIGHTBAR_OBSERVER_ATTRS = [
  'data-sidebar-right-open',
  'data-apsis-rightbar-surface',
  'hidden',
]
const FLOAT_OBSERVER_ATTRS = ['hidden']

export interface UpstreamUniversalHasGuard {
  /** Re-sync parked vs restored state (e.g. when rightbar visibility/mode changes). */
  sync(): void
  /** Unconditionally restore every touched `<style>` byte-for-byte and stop observing. */
  dispose(): void
}

interface TrackedStyleEntry {
  original: string
  stripped: string
  observer: MutationObserver | null
}

function isRowVisibleInRightbar(row: Element): boolean {
  const closest = typeof row.closest === 'function' ? row.closest.bind(row) : undefined
  if (!closest) return true

  // Hidden tab bodies (e.g. dockkit inactive retained tabs `[hidden]`) or hidden ancestors
  // do not render the navigator row on screen.
  if (closest('[hidden]') !== null) return false

  // Detached floating dockkit windows remain visible even while the docked column is collapsed.
  if (closest('[data-dockkit-float]') !== null) return true

  // Inside a collapsed Apsis rightbar surface, docked panes stay mounted off-screen and do not
  // need universal `:has()` rules while the user scrolls or expands chat turns.
  if (closest("[data-apsis-rightbar-surface='collapsed']") !== null) return false

  // Upstream `ui-sidebar-right` keeps docked panes mounted without `data-sidebar-right-open`
  // while collapsed; only treat the row as active when its panel is open.
  const panel = closest('[data-sidebar-right-panel]')
  if (panel !== null) {
    return panel.hasAttribute('data-sidebar-right-open')
  }

  return true
}

/**
 * Returns true when at least one `[data-files-navigator-row]` is currently mounted and visible
 * (open docked Files/DocumentPreview tab or detached floating pane).
 */
export function isFilesNavigatorRowActive(doc: Document | undefined): boolean {
  if (!doc) return false
  if (typeof doc.querySelectorAll === 'function') {
    const rows = Array.from(doc.querySelectorAll('[data-files-navigator-row]'))
    if (rows.length === 0) return false
    return rows.some(isRowVisibleInRightbar)
  }
  if (typeof doc.querySelector === 'function') {
    const row = doc.querySelector('[data-files-navigator-row]')
    return row !== null && isRowVisibleInRightbar(row)
  }
  return false
}

/**
 * Removes `[data-files-navigator-row]:has(...) > :not(...) { ... }` rules (including nested
 * `:not(...)` parens inside `:has(...)` and inside `@media` blocks) while leaving all other
 * declarations untouched.
 */
export function stripFilesNavigatorUniversalHas(cssText: string): string {
  if (!cssText.includes(TARGET_MARKER)) return cssText
  let out = ''
  let cursor = 0
  while (cursor < cssText.length) {
    const idx = cssText.indexOf(TARGET_MARKER, cursor)
    if (idx === -1) {
      out += cssText.slice(cursor)
      break
    }
    // Walk from the opening `(` of `:has(` with balanced parens to find the rule body `{ ... }`
    let i = idx + TARGET_MARKER.length
    let parenDepth = 1
    while (i < cssText.length && parenDepth > 0) {
      const ch = cssText[i]
      if (ch === '(') parenDepth += 1
      else if (ch === ')') parenDepth -= 1
      i += 1
    }
    const openBrace = cssText.indexOf('{', i)
    const closeBrace = openBrace === -1 ? -1 : cssText.indexOf('}', openBrace + 1)
    if (parenDepth === 0 && openBrace !== -1 && closeBrace !== -1) {
      const tailSelector = cssText.slice(i, openBrace)
      if (tailSelector.includes(':not(')) {
        out += cssText.slice(cursor, idx)
        cursor = closeBrace + 1
        continue
      }
    }
    out += cssText.slice(cursor, idx + TARGET_MARKER.length)
    cursor = idx + TARGET_MARKER.length
  }
  return out
}

function isDetachedFloatCandidate(node: Node, observedRightbar: Element | null): node is Element {
  if (!node || typeof node !== 'object') return false
  const el = node as Element
  if (typeof el.hasAttribute !== 'function') return false
  // Never attach a subtree observer to `#root` or the Apsis shell root (which contains chat flow).
  if (el.id === 'root' || el.hasAttribute('data-apsis-root-shell')) return false
  if (observedRightbar && (el === observedRightbar || el.contains?.(observedRightbar))) {
    return false
  }
  if (typeof el.querySelector === 'function') {
    if (el.querySelector("[data-apsis-root-shell], [data-apsis-slot='rightbar']") !== null) {
      return false
    }
  }
  if (el.hasAttribute('data-dockkit-float') || el.hasAttribute('data-files-navigator-row')) {
    return true
  }
  if (typeof el.querySelector === 'function') {
    return el.querySelector('[data-dockkit-float], [data-files-navigator-row]') !== null
  }
  return false
}

export function createUpstreamUniversalHasGuard(
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): UpstreamUniversalHasGuard {
  const tracked = new Map<HTMLStyleElement, TrackedStyleEntry>()
  const selfWriting = new WeakSet<HTMLStyleElement>()
  const floatObservers = new Map<Element, MutationObserver>()
  let headObserver: MutationObserver | null = null
  let rightbarObserver: MutationObserver | null = null
  let bodyObserver: MutationObserver | null = null
  let observedRightbar: Element | null = null
  let disposed = false

  const isStyleDisconnected = (styleEl: HTMLStyleElement): boolean =>
    'isConnected' in styleEl && styleEl.isConnected === false

  const hasPendingExternalRecords = (observer: MutationObserver | null): boolean =>
    Boolean(observer && typeof observer.takeRecords === 'function' && observer.takeRecords().length > 0)

  const writeStyleText = (
    styleEl: HTMLStyleElement,
    text: string,
    observer?: MutationObserver | null,
  ): void => {
    if (styleEl.textContent === text) return
    selfWriting.add(styleEl)
    try {
      styleEl.textContent = text
      // Drain records produced by our own write synchronously so an async MutationObserver
      // never mistakes a self-write for an external edit (and synchronous test observers skip
      // via `selfWriting.has(styleEl)`).
      if (observer && typeof observer.takeRecords === 'function') {
        observer.takeRecords()
      }
    } finally {
      selfWriting.delete(styleEl)
    }
  }

  const restoreAndUntrack = (styleEl: HTMLStyleElement): void => {
    const entry = tracked.get(styleEl)
    if (!entry) return
    // Flush any queued external mutation records before disconnecting so a same-tick external
    // edit that deleted only the `:has()` rule (leaving `textContent === entry.stripped`) is
    // never mistaken for our own untouched parked CSS and resurrected on restore/dispose.
    const hadPendingExternalMutation = hasPendingExternalRecords(entry.observer)
    entry.observer?.disconnect()
    tracked.delete(styleEl)
    if (!hadPendingExternalMutation && (styleEl.textContent ?? '') === entry.stripped) {
      writeStyleText(styleEl, entry.original)
    }
  }

  const restoreAll = (): void => {
    for (const styleEl of [...tracked.keys()]) {
      restoreAndUntrack(styleEl)
    }
  }

  const reconcileDisconnectedStyles = (): void => {
    for (const styleEl of [...tracked.keys()]) {
      if (isStyleDisconnected(styleEl)) {
        // Restore before untracking so a later reinsertion of the same `<style>` node
        // carries its intact original rules instead of permanently lost CSS.
        restoreAndUntrack(styleEl)
      }
    }
  }

  const handleTrackedStyleMutation = (styleEl: HTMLStyleElement): void => {
    if (disposed || selfWriting.has(styleEl)) return
    const entry = tracked.get(styleEl)
    if (!entry) return
    if (isStyleDisconnected(styleEl)) {
      // Confirmed external mutation on an already-disconnected `<style>`: untrack WITHOUT
      // restoring `entry.original`, so a same-tick external edit + `style.remove()` never
      // resurrects the deleted `:has()` rule onto the detached node.
      entry.observer?.disconnect()
      tracked.delete(styleEl)
      return
    }
    const current = styleEl.textContent ?? ''

    // Verified external live edit (self-writes are filtered via `selfWriting` + `takeRecords()`):
    // treat `current` as the new authoritative baseline — even if `current === entry.stripped`
    // because the external edit deleted *only* the parked `:has()` rule!
    if (isFilesNavigatorRowActive(doc)) {
      entry.observer?.disconnect()
      tracked.delete(styleEl)
      return
    }
    const nextStripped = stripFilesNavigatorUniversalHas(current)
    if (nextStripped === current) {
      // External script removed the universal `:has()` rule itself; stop tracking so later
      // restores or `dispose()` never resurrect the deleted rule.
      entry.observer?.disconnect()
      tracked.delete(styleEl)
      return
    }
    entry.original = current
    entry.stripped = nextStripped
    writeStyleText(styleEl, nextStripped, entry.observer)
  }

  const parkStyleElement = (styleEl: HTMLStyleElement): void => {
    if (styleEl.hasAttribute('data-apsis-style')) return
    const existing = tracked.get(styleEl)
    const current = styleEl.textContent ?? ''
    if (existing) {
      const pendingExternal = hasPendingExternalRecords(existing.observer)
      if (!pendingExternal && current === existing.stripped) return
      handleTrackedStyleMutation(styleEl)
      return
    }
    if (!current.includes(TARGET_MARKER)) return
    const stripped = stripFilesNavigatorUniversalHas(current)
    if (stripped === current) return

    writeStyleText(styleEl, stripped)

    let styleObserver: MutationObserver | null = null
    if (typeof MutationObserver === 'function') {
      styleObserver = new MutationObserver(() => {
        if (selfWriting.has(styleEl)) return
        handleTrackedStyleMutation(styleEl)
      })
      styleObserver.observe(styleEl, {
        characterData: true,
        childList: true,
        subtree: true,
      })
    }
    tracked.set(styleEl, {
      original: current,
      stripped,
      observer: styleObserver,
    })
  }

  const syncBodyFloatObservers = (): void => {
    if (disposed || !doc?.body || typeof MutationObserver !== 'function') return

    for (const [el, obs] of [...floatObservers]) {
      const disconnected = 'isConnected' in el && el.isConnected === false
      if (disconnected || el.parentNode !== doc.body || !isDetachedFloatCandidate(el, observedRightbar)) {
        obs.disconnect()
        floatObservers.delete(el)
      }
    }

    const bodyChildren = doc.body.childNodes ? Array.from(doc.body.childNodes) : []
    for (const child of bodyChildren) {
      if (!isDetachedFloatCandidate(child, observedRightbar)) continue
      if (floatObservers.has(child)) continue
      const obs = new MutationObserver(() => {
        sync()
      })
      obs.observe(child, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: FLOAT_OBSERVER_ATTRS,
      })
      floatObservers.set(child, obs)
    }
  }

  const ensureDomObservers = (): void => {
    if (disposed || !doc || typeof MutationObserver !== 'function') {
      return
    }
    if (typeof doc.querySelector === 'function') {
      const rightbar = doc.querySelector(RIGHTBAR_SLOT_SELECTOR)
      if (
        observedRightbar &&
        (observedRightbar !== rightbar ||
          ('isConnected' in observedRightbar && observedRightbar.isConnected === false))
      ) {
        rightbarObserver?.disconnect()
        rightbarObserver = null
        observedRightbar = null
      }
      if (rightbar && rightbar !== observedRightbar) {
        // Strictly scoped to `[data-apsis-slot='rightbar']` (never chat flow): catches opening/closing
        // Files/DocumentPreview tabs, dockkit tab switches (`hidden`), and rightbar collapse/expand.
        rightbarObserver = new MutationObserver(() => {
          sync()
        })
        rightbarObserver.observe(rightbar, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: RIGHTBAR_OBSERVER_ATTRS,
        })
        observedRightbar = rightbar
      }
    }

    // Shallow direct-child observer on `document.body` (`subtree: false`, never touches `#root`
    // or chat flow) to detect detached `[data-dockkit-float]` windows portaled outside rightbar.
    if (doc.body && !bodyObserver) {
      bodyObserver = new MutationObserver((records) => {
        if (disposed) return
        let relevant = false
        for (const rec of records) {
          for (const removed of Array.from(rec.removedNodes)) {
            const el = removed as Element
            const obs = floatObservers.get(el)
            if (obs) {
              obs.disconnect()
              floatObservers.delete(el)
              relevant = true
            } else if (isDetachedFloatCandidate(removed, observedRightbar)) {
              relevant = true
            }
          }
          for (const added of Array.from(rec.addedNodes)) {
            if (isDetachedFloatCandidate(added, observedRightbar)) {
              relevant = true
            }
          }
        }
        if (relevant) {
          syncBodyFloatObservers()
          sync()
        }
      })
      bodyObserver.observe(doc.body, { childList: true, subtree: false })
    }
    syncBodyFloatObservers()
  }

  const sync = (): void => {
    if (disposed || !doc || !doc.head) return
    reconcileDisconnectedStyles()
    // Always ensure scoped rightbar & body-float observers are attached BEFORE returning early on
    // `isFilesNavigatorRowActive`, so an already-mounted Files tab still re-stashes when closed.
    ensureDomObservers()

    if (isFilesNavigatorRowActive(doc)) {
      restoreAll()
      return
    }

    const styles =
      typeof doc.head.querySelectorAll === 'function'
        ? Array.from(doc.head.querySelectorAll('style'))
        : []

    for (const styleEl of styles) {
      parkStyleElement(styleEl)
    }
  }

  if (doc && doc.head) {
    sync()
    if (typeof MutationObserver === 'function') {
      headObserver = new MutationObserver((records) => {
        if (disposed) return
        let touchedStyle = false
        for (const r of records) {
          for (const removed of Array.from(r.removedNodes)) {
            if (removed.nodeName.toUpperCase() === 'STYLE') {
              touchedStyle = true
              restoreAndUntrack(removed as HTMLStyleElement)
            }
          }
          for (const added of Array.from(r.addedNodes)) {
            if (added.nodeName.toUpperCase() === 'STYLE') {
              touchedStyle = true
            }
          }
        }
        if (touchedStyle) {
          sync()
        }
      })
      headObserver.observe(doc.head, { childList: true })
    }
  }

  return {
    sync,
    dispose() {
      if (disposed) return
      disposed = true
      headObserver?.disconnect()
      headObserver = null
      rightbarObserver?.disconnect()
      rightbarObserver = null
      bodyObserver?.disconnect()
      bodyObserver = null
      observedRightbar = null
      for (const obs of floatObservers.values()) {
        obs.disconnect()
      }
      floatObservers.clear()
      restoreAll()
    },
  }
}
