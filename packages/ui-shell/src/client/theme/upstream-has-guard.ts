/**
 * Lifecycle-managed mitigation for upstream `@deepseek-ai/dsh-client-ui-sidebar-files`
 * universal-subject `:has()` rules (`[data-files-navigator-row]:has(...) > :not(...)`).
 *
 * Blink registers rules with a universal rightmost compound (`:not(.class)`) following `:has()`
 * into the global `UniversalBucket`, forcing ancestor `:has()` evaluation on every element during
 * `RecalcStyle` even when `[data-files-navigator-row]` is not mounted in the document.
 *
 * While `[data-files-navigator-row]` is absent from the DOM, this guard parks ONLY those two
 * universal-subject `:has()` rules and restores the exact original `<style>` text byte-for-byte
 * the instant `[data-files-navigator-row]` mounts (e.g. Files tab opened) OR on `dispose()`
 * (zero residue on hot-disable).
 */

const TARGET_MARKER = '[data-files-navigator-row]:has('

export interface UpstreamUniversalHasGuard {
  /** Re-sync parked vs restored state (e.g. when rightbar visibility/mode changes). */
  sync(): void
  /** Unconditionally restore every touched `<style>` byte-for-byte and stop observing. */
  dispose(): void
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

export function createUpstreamUniversalHasGuard(
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): UpstreamUniversalHasGuard {
  const originals = new Map<HTMLStyleElement, string>()
  let headObserver: MutationObserver | null = null
  let rightbarObserver: MutationObserver | null = null
  let observedRightbar: Element | null = null
  let disposed = false

  const restoreAll = (): void => {
    for (const [styleEl, original] of originals) {
      if (styleEl.textContent !== original) {
        styleEl.textContent = original
      }
    }
    originals.clear()
  }

  const sync = (): void => {
    if (disposed || !doc || !doc.head) return
    const navRowPresent =
      typeof doc.querySelector === 'function' &&
      doc.querySelector('[data-files-navigator-row]') !== null

    if (navRowPresent) {
      restoreAll()
      return
    }

    const styles =
      typeof doc.head.querySelectorAll === 'function'
        ? Array.from(doc.head.querySelectorAll('style'))
        : []

    for (const styleEl of styles) {
      if (styleEl.hasAttribute('data-apsis-style')) continue
      const current = styleEl.textContent ?? ''
      if (!current.includes(TARGET_MARKER)) continue
      const stripped = stripFilesNavigatorUniversalHas(current)
      if (stripped !== current) {
        if (!originals.has(styleEl)) {
          originals.set(styleEl, current)
        }
        styleEl.textContent = stripped
      }
    }

    // Lazily attach a scoped observer ONLY to `[data-apsis-slot='rightbar']` (never chat flow)
    // so opening the Files navigator tab restores the upstream rule synchronously.
    if (typeof MutationObserver === 'function' && typeof doc.querySelector === 'function') {
      const rightbar = doc.querySelector("[data-apsis-slot='rightbar']")
      if (rightbar && rightbar !== observedRightbar) {
        rightbarObserver?.disconnect()
        rightbarObserver = new MutationObserver(() => {
          sync()
        })
        rightbarObserver.observe(rightbar, { childList: true, subtree: true })
        observedRightbar = rightbar
      }
    }
  }

  if (doc && doc.head) {
    sync()
    if (typeof MutationObserver === 'function') {
      headObserver = new MutationObserver((records) => {
        if (disposed) return
        const addedStyle = records.some((r) =>
          Array.from(r.addedNodes).some(
            (n) => n.nodeName.toUpperCase() === 'STYLE',
          ),
        )
        if (addedStyle) {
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
      observedRightbar = null
      restoreAll()
    },
  }
}
