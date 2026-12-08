const APSIS_FAVICON_ATTR = 'data-apsis-favicon'

interface SuspendedLinkEntry {
  readonly element: HTMLLinkElement
  readonly parent: Node
  readonly nextSibling: ChildNode | null
}

/**
 * Mount Apsis's adaptive light/dark SVG favicon (plus ICO & Apple touch fallbacks) into
 * `document.head` while `@apsis-ai/ui-shell` is active, and restore any prior host favicon
 * links cleanly with zero DOM residue upon hot-disable.
 */
export function mountApsisBrandFavicons(doc: Document | undefined = typeof document !== 'undefined' ? document : undefined): () => void {
  if (
    !doc ||
    !doc.head ||
    typeof doc.head.querySelectorAll !== 'function' ||
    typeof doc.createElement !== 'function'
  ) {
    return () => {}
  }

  const head = doc.head
  const suspended: SuspendedLinkEntry[] = []

  // Remove stale Apsis favicon nodes if any survived a previous hard error
  for (const stale of Array.from(head.querySelectorAll(`link[${APSIS_FAVICON_ATTR}]`))) {
    stale.remove()
  }

  // Temporarily detach host icon links so modern browsers deterministically adopt the adaptive SVG icon
  for (const existing of Array.from(head.querySelectorAll('link[rel]'))) {
    const linkEl = existing as HTMLLinkElement
    const relTokens = (linkEl.getAttribute('rel') ?? '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
    const isIconLink =
      relTokens.includes('icon') ||
      relTokens.includes('apple-touch-icon') ||
      (relTokens.includes('shortcut') && relTokens.includes('icon'))
    if (!isIconLink || linkEl.hasAttribute(APSIS_FAVICON_ATTR)) continue
    const parent = linkEl.parentNode
    if (!parent) continue
    suspended.push({
      element: linkEl,
      parent,
      nextSibling: linkEl.nextSibling,
    })
    linkEl.remove()
  }

  const created: HTMLLinkElement[] = []
  const specs: ReadonlyArray<Readonly<Record<string, string>>> = [
    {
      rel: 'icon',
      type: 'image/svg+xml',
      href: '/apsis-brand/favicon.svg',
      [APSIS_FAVICON_ATTR]: 'svg',
    },
    {
      rel: 'icon',
      type: 'image/x-icon',
      sizes: 'any',
      href: '/apsis-brand/favicon.ico',
      [APSIS_FAVICON_ATTR]: 'ico',
    },
    {
      rel: 'apple-touch-icon',
      sizes: '180x180',
      href: '/apsis-brand/apple-touch-icon.png',
      [APSIS_FAVICON_ATTR]: 'apple',
    },
  ]

  for (const spec of specs) {
    const el = doc.createElement('link')
    for (const [k, v] of Object.entries(spec)) {
      el.setAttribute(k, v)
    }
    head.appendChild(el)
    created.push(el)
  }

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const el of created) {
      el.remove()
    }
    for (let i = suspended.length - 1; i >= 0; i--) {
      const entry = suspended[i]!
      try {
        if (entry.nextSibling && entry.nextSibling.parentNode === entry.parent) {
          entry.parent.insertBefore(entry.element, entry.nextSibling)
        } else {
          entry.parent.appendChild(entry.element)
        }
      } catch {
        // Ignore if document head was torn down
      }
    }
  }
}
