/**
 * Apsis global theme DOM presenter (`@apsis-ai/ui-shell`).
 *
 * Parity with native `@deepseek-ai/dsh-client-ui-layout` `ThemePresenter` plus Apsis Phase 4 Batch 0
 * requirements (`collab/23_phase4_batch0_brief_clair.md` §3):
 * - Forces dark DOM projection (`html.style.colorScheme = 'dark'`,
 *   `html[data-ds-theme-source="dark"]`, `body[data-ds-dark-theme=""]`) even when the user's
 *   persisted native preference resolves to `light`.
 * - Projects live user font sizes (`--dsh-content-font-size`, `--dsh-code-font-size`,
 *   `--dsh-terminal-font-size`) and font families (`--dsh-font-family-{text,code,terminal}`).
 * - Applies `snapshot.active.tokens` onto `document.body.style` and tracks exact retraction sets.
 * - Maintains one presenter-owned `<meta name="theme-color">` synchronized with computed body
 *   background (falling back to `[data-apsis-theme]` / `:root` `--apsis-canvas` when transparent).
 * - Observes `document.head` `<style>` changes AND `data-apsis-theme` attribute changes on
 *   `document.documentElement` / `document.body` so switching Apsis themes updates `meta[name="theme-color"]`
 *   and triggers `onApsisThemeChange` (allowing `index.tsx` to refresh `overrideTokens` for
 *   `ui-sidebar-terminal` and `home-whale`).
 * - Idempotent zero-residue `dispose()` retracting ONLY properties, attributes, and nodes written
 *   by this presenter instance.
 */

export const DARK_ATTRIBUTE = 'data-ds-dark-theme'
export const THEME_SOURCE_ATTRIBUTE = 'data-ds-theme-source'
export const APSIS_THEME_ATTRIBUTE = 'data-apsis-theme'
export const DESKTOP_CHROME_SYNC_EVENT = 'apsis:shell-chrome-sync'

export type FontRole = 'text' | 'code' | 'terminal'

const FONT_SIZE_VARIABLES: Readonly<Record<FontRole, string>> = Object.freeze({
  text: '--dsh-content-font-size',
  code: '--dsh-code-font-size',
  terminal: '--dsh-terminal-font-size',
})

const FONT_FAMILY_VARIABLES: Readonly<Record<FontRole, string>> = Object.freeze({
  text: '--dsh-font-family-text',
  code: '--dsh-font-family-code',
  terminal: '--dsh-font-family-terminal',
})

export interface ThemeSnapshotLike {
  readonly preference?: string
  readonly active: {
    readonly colorScheme: 'light' | 'dark'
    readonly tokens: Record<string, string>
  }
  readonly fontSizes?: Record<'text' | 'code' | 'terminal', number>
  readonly fontFamilies?: Record<'text' | 'code' | 'terminal', string>
}

export interface ApsisThemePresenterOptions {
  readonly doc?: Document
  readonly onApsisThemeChange?: () => void
}

function isTransparentColor(value: string): boolean {
  const normalized = value.trim().toLowerCase()
  if (normalized === '' || normalized === 'transparent') return true
  if (/^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0(?:\.0+)?\s*\)$/u.test(normalized)) return true
  if (/^rgb\(\s*0\s+0\s+0\s*\/\s*0(?:\.0+)?%?\s*\)$/u.test(normalized)) return true
  return false
}

function isStyleNode(node: Node | null | undefined): boolean {
  return node != null && node.nodeName.toUpperCase() === 'STYLE'
}

function notifyDesktopChromeSync(doc: Document | undefined): void {
  const win = doc?.defaultView ?? (typeof window !== 'undefined' ? window : undefined)
  if (!win || typeof win.dispatchEvent !== 'function') return
  try {
    const EventCtor = (win as unknown as { Event?: typeof Event }).Event ?? globalThis.Event
    if (typeof EventCtor === 'function') {
      win.dispatchEvent(new EventCtor(DESKTOP_CHROME_SYNC_EVENT))
    }
  } catch {
    // Ignore environments without Event constructor
  }
}

export class ApsisThemePresenter {
  private readonly doc: Document | undefined
  private readonly onApsisThemeChange: (() => void) | undefined
  private readonly themeColorMeta: HTMLMetaElement | undefined

  private styleObserver: MutationObserver | undefined
  private themeAttrObserver: MutationObserver | undefined
  private appliedTokens: string[] = []
  private readonly appliedFontSizeVars = new Set<string>()
  private readonly appliedFontFamilyVars = new Set<string>()
  private wroteColorScheme = false
  private wroteThemeSource = false
  private wroteDarkAttribute = false
  private disposed = false

  constructor(options?: ApsisThemePresenterOptions) {
    this.doc = options?.doc ?? (typeof document !== 'undefined' ? document : undefined)
    this.onApsisThemeChange = options?.onApsisThemeChange
    if (this.doc !== undefined) {
      const meta = this.doc.createElement('meta')
      meta.name = 'theme-color'
      this.themeColorMeta = meta
    }
  }

  /**
   * Observe `<style>` changes in `document.head` and `data-apsis-theme` changes on root elements.
   */
  start(): void {
    if (this.disposed || this.doc === undefined) return
    const ObserverCtor = this.doc.defaultView?.MutationObserver ?? globalThis.MutationObserver
    if (typeof ObserverCtor !== 'function') return

    if (this.styleObserver === undefined && this.doc.head !== null) {
      this.styleObserver = new ObserverCtor((changes) => {
        if (this.disposed) return
        const touchesStyle = changes.some((change) => {
          if (isStyleNode(change.target) || isStyleNode(change.target.parentNode)) return true
          for (const node of change.addedNodes) {
            if (isStyleNode(node)) return true
          }
          for (const node of change.removedNodes) {
            if (isStyleNode(node)) return true
          }
          return false
        })
        if (touchesStyle) {
          this.refreshThemeColor()
        }
      })
      this.styleObserver.observe(this.doc.head, {
        childList: true,
        subtree: true,
        characterData: true,
      })
    }

    if (this.themeAttrObserver === undefined) {
      this.themeAttrObserver = new ObserverCtor((changes) => {
        if (this.disposed) return
        const touchedThemeAttr = changes.some(
          change => change.type === 'attributes' && change.attributeName === APSIS_THEME_ATTRIBUTE,
        )
        if (!touchedThemeAttr) return
        this.refreshThemeColor()
        this.onApsisThemeChange?.()
      })
      if (this.doc.documentElement !== null) {
        this.themeAttrObserver.observe(this.doc.documentElement, {
          attributes: true,
          attributeFilter: [APSIS_THEME_ATTRIBUTE],
        })
      }
      if (this.doc.body !== null) {
        this.themeAttrObserver.observe(this.doc.body, {
          attributes: true,
          attributeFilter: [APSIS_THEME_ATTRIBUTE],
        })
      }
    }
  }

  /**
   * Project one theme snapshot onto the document with forced dark Apsis DOM flags.
   */
  apply(snapshot: ThemeSnapshotLike): void {
    if (this.disposed || this.doc === undefined) return
    const root = this.doc.documentElement
    const body = this.doc.body
    if (root === null || body === null) return

    // Apsis is always dark in Batch 0 regardless of native `light` or `system` (light) preference.
    root.style.colorScheme = 'dark'
    this.wroteColorScheme = true
    root.setAttribute(THEME_SOURCE_ATTRIBUTE, 'dark')
    this.wroteThemeSource = true
    body.setAttribute(DARK_ATTRIBUTE, '')
    this.wroteDarkAttribute = true

    if (snapshot.fontSizes !== undefined) {
      for (const [role, variable] of Object.entries(FONT_SIZE_VARIABLES) as [FontRole, string][]) {
        const size = snapshot.fontSizes[role]
        if (typeof size === 'number' && Number.isFinite(size)) {
          body.style.setProperty(variable, `${size}px`)
          this.appliedFontSizeVars.add(variable)
        }
      }
    }

    if (snapshot.fontFamilies !== undefined) {
      for (const [role, variable] of Object.entries(FONT_FAMILY_VARIABLES) as [FontRole, string][]) {
        const list = snapshot.fontFamilies[role]
        if (typeof list === 'string' && list !== '') {
          body.style.setProperty(variable, list)
          this.appliedFontFamilyVars.add(variable)
        } else if (this.appliedFontFamilyVars.has(variable)) {
          body.style.removeProperty(variable)
          this.appliedFontFamilyVars.delete(variable)
        }
      }
    }

    for (const prev of this.appliedTokens) {
      body.style.removeProperty(prev)
    }
    this.appliedTokens = []

    for (const [name, value] of Object.entries(snapshot.active.tokens)) {
      body.style.setProperty(name, value)
      this.appliedTokens.push(name)
    }

    this.refreshThemeColor()
  }

  /**
   * Re-read computed background color and sync the presenter-owned `<meta name="theme-color">`.
   */
  refreshThemeColor(): void {
    if (this.disposed || this.doc === undefined || this.themeColorMeta === undefined) return
    const body = this.doc.body
    const head = this.doc.head
    if (body === null || head === null) return

    const getComputed = this.doc.defaultView?.getComputedStyle ?? globalThis.getComputedStyle
    if (typeof getComputed !== 'function') return

    let resolved = getComputed(body).backgroundColor
    if (isTransparentColor(resolved)) {
      const themedEl = this.doc.querySelector(`[${APSIS_THEME_ATTRIBUTE}]`) ?? this.doc.documentElement
      if (themedEl !== null) {
        const themedStyle = getComputed(themedEl)
        const themedBg = themedStyle.backgroundColor
        if (!isTransparentColor(themedBg)) {
          resolved = themedBg
        } else {
          const canvasToken = themedStyle.getPropertyValue('--apsis-canvas').trim()
          if (canvasToken !== '') {
            resolved = canvasToken
          }
        }
      }
    }

    if (isTransparentColor(resolved) && this.doc.documentElement !== null) {
      const rootCanvas = getComputed(this.doc.documentElement).getPropertyValue('--apsis-canvas').trim()
      if (rootCanvas !== '') {
        resolved = rootCanvas
      }
    }

    this.themeColorMeta.content = resolved
    if (!this.themeColorMeta.isConnected) {
      head.append(this.themeColorMeta)
    }
    notifyDesktopChromeSync(this.doc)
  }

  /**
   * Disconnect observers and retract ONLY attributes, inline styles, and metadata written by this presenter.
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true

    this.styleObserver?.disconnect()
    this.styleObserver = undefined
    this.themeAttrObserver?.disconnect()
    this.themeAttrObserver = undefined

    if (this.doc !== undefined) {
      const root = this.doc.documentElement
      const body = this.doc.body
      if (root !== null) {
        if (this.wroteColorScheme) {
          root.style.removeProperty('color-scheme')
          this.wroteColorScheme = false
        }
        if (this.wroteThemeSource) {
          root.removeAttribute(THEME_SOURCE_ATTRIBUTE)
          this.wroteThemeSource = false
        }
      }
      if (body !== null) {
        if (this.wroteDarkAttribute) {
          body.removeAttribute(DARK_ATTRIBUTE)
          this.wroteDarkAttribute = false
        }
        for (const name of this.appliedFontSizeVars) {
          body.style.removeProperty(name)
        }
        this.appliedFontSizeVars.clear()
        for (const name of this.appliedFontFamilyVars) {
          body.style.removeProperty(name)
        }
        this.appliedFontFamilyVars.clear()
        for (const name of this.appliedTokens) {
          body.style.removeProperty(name)
        }
        this.appliedTokens = []
      }
    }

    this.themeColorMeta?.remove()
    notifyDesktopChromeSync(this.doc)
  }
}
