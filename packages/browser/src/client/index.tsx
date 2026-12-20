import { createElement, useSyncExternalStore, type ComponentType, type CSSProperties, type ReactElement, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import {
  BrowserPreviewTab,
  INITIAL_BROWSER_PREVIEW_STATE,
  acquireBrowserPreviewStyles,
  fetchBrowserSnapshot,
  forceReleaseBrowserPreviewStyles,
  normalizeInputUrl,
  parseBrowserSseEvent,
  postBrowserAction,
  reduceBrowserPreviewState,
  scaleCanvasPointerCoords,
  type BrowserPreviewState,
  type BrowserPreviewTabProps,
} from './BrowserPreviewTab.js'
import {
  LOCALE_DICTS,
  LOCALE_NS,
  createBrowserTranslator,
  en,
  zh,
  type BrowserLocaleKey,
  type BrowserTranslator,
} from './i18n.js'

export {
  BrowserPreviewTab,
  INITIAL_BROWSER_PREVIEW_STATE,
  LOCALE_DICTS,
  LOCALE_NS,
  acquireBrowserPreviewStyles,
  createBrowserTranslator,
  en as localeEn,
  fetchBrowserSnapshot,
  forceReleaseBrowserPreviewStyles,
  normalizeInputUrl,
  parseBrowserSseEvent,
  postBrowserAction,
  reduceBrowserPreviewState,
  scaleCanvasPointerCoords,
  zh as localeZh,
  type BrowserLocaleKey,
  type BrowserPreviewState,
  type BrowserPreviewTabProps,
  type BrowserTranslator,
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'apsis.browser': BrowserLocaleKey
  }
}

/** Stage 1 tab definition ID & Stage 2 keyed slot key (`sidebar.right.pane.tab`). */
export const APSIS_BROWSER_TAB_ID = 'apsis-browser-preview-tab'

/** Distinct tab kind so `@apsis-ai/browser` never collides with DSH's desktop-only `'browser'` tab. */
export const APSIS_BROWSER_TAB_KIND = 'apsis-browser'

// ---------------------------------------------------------------------------
// Defensive DSH right-sidebar interfaces (zero hard coupling to ui-shell)
// ---------------------------------------------------------------------------

interface SidebarRightGuideIconProps {
  readonly size?: number | string
  readonly className?: string
  readonly style?: CSSProperties
}

function ApsisBrowserGuideIcon({ size, className, style }: SidebarRightGuideIconProps): ReactElement {
  const dim = size ?? 16
  return createElement(
    'svg',
    {
      width: dim,
      height: dim,
      viewBox: '0 0 20 20',
      fill: 'none',
      className,
      style,
      'aria-hidden': true,
    },
    createElement('circle', {
      cx: 10,
      cy: 10,
      r: 7.25,
      stroke: 'currentColor',
      strokeWidth: 1.45,
    }),
    createElement('ellipse', {
      cx: 10,
      cy: 10,
      rx: 3.5,
      ry: 7.25,
      stroke: 'currentColor',
      strokeWidth: 1.35,
    }),
    createElement('path', {
      d: 'M3.1 7.75H16.9M3.1 12.25H16.9',
      stroke: 'currentColor',
      strokeWidth: 1.35,
      strokeLinecap: 'round',
    }),
  )
}

interface SidebarRightGuideEntryLike {
  readonly id: string
  readonly order: number
  readonly title: () => string
  readonly description?: () => string
  readonly icon?: ComponentType<SidebarRightGuideIconProps>
}

interface SidebarRightTabDefinitionLike {
  readonly id: string
  readonly kind: string
  readonly multiple?: boolean
  readonly priority?: 'extension' | 'builtin' | 'fallback'
  readonly title: () => string
  readonly guide?: readonly SidebarRightGuideEntryLike[]
}

interface SidebarRightTabsRegistryLike {
  register(definition: SidebarRightTabDefinitionLike): () => void
}

interface SidebarRightOpenTabEntryLike {
  readonly sessionId: string
  readonly tabId: string
  readonly kind: string
}

interface SidebarRightTabRecordLike {
  readonly id: string
  readonly kind: string
}

interface SidebarRightServiceLike {
  readonly mounted?: { getSnapshot(): string | undefined }
  readonly openTabs?: { getSnapshot(): readonly SidebarRightOpenTabEntryLike[] }
  tabsIn?(sessionId: string): readonly SidebarRightTabRecordLike[]
  active?(): SidebarRightTabRecordLike | undefined
  close?(tabId: string): void
  closeIn?(sessionId: string, tabId: string): void
}

interface SlotRegistryLike {
  register(
    options: { readonly name: string; readonly key?: string; readonly locale?: string },
    component: (props: never) => ReactNode,
  ): () => void
  inject?(slotName: string, callback: () => () => void): () => void
}

interface SidebarTabScopeLike {
  get?(name: string): unknown
  readonly sidebarRight?: SidebarRightServiceLike
  readonly sidebarRightTabs?: SidebarRightTabsRegistryLike
  readonly slots?: SlotRegistryLike
  readonly locale?: {
    bind?(ns: string): (key: string) => string
    getLocale?(): { readonly active?: string }
    getSnapshot?(): { readonly active?: string }
    subscribe?(listener: () => void): () => void
  }
  effect?(fn: () => (() => void) | void, label?: string): () => void
}

function closeOpenBrowserPreviewTabs(sidebarRight: SidebarRightServiceLike | undefined): void {
  if (!sidebarRight) return
  const mountedSession = sidebarRight.mounted?.getSnapshot?.()
  const closedKeys = new Set<string>()

  const tryClose = (sessionId: string | undefined, tabId: string): void => {
    const key = `${sessionId ?? ''}:${tabId}`
    if (closedKeys.has(key)) return
    closedKeys.add(key)
    try {
      if (sessionId && typeof sidebarRight.closeIn === 'function') {
        sidebarRight.closeIn(sessionId, tabId)
        return
      }
      if (typeof sidebarRight.close === 'function' && (!sessionId || sessionId === mountedSession)) {
        sidebarRight.close(tabId)
      }
    } catch {
      // Session pane may already be unmounted during teardown.
    }
  }

  // 1. Cross-session inventory
  const openTabs = sidebarRight.openTabs?.getSnapshot?.() ?? []
  for (const entry of openTabs) {
    if (entry.kind === APSIS_BROWSER_TAB_KIND) {
      tryClose(entry.sessionId, entry.tabId)
    }
  }

  // 2. Active session tab list
  if (mountedSession && typeof sidebarRight.tabsIn === 'function') {
    try {
      for (const tab of sidebarRight.tabsIn(mountedSession)) {
        if (tab.kind === APSIS_BROWSER_TAB_KIND) {
          tryClose(mountedSession, tab.id)
        }
      }
    } catch {
      // Ignore un-adopted session teardown.
    }
  }

  // 3. Active tab fallback
  try {
    const active = sidebarRight.active?.()
    if (active && active.kind === APSIS_BROWSER_TAB_KIND) {
      tryClose(mountedSession, active.id)
    }
  } catch {
    // Ignore active lookup errors on teardown.
  }
}

function readOptionalScopeService<
  K extends 'sidebarRight' | 'sidebarRightTabs' | 'slots',
>(scope: SidebarTabScopeLike, key: K): SidebarTabScopeLike[K] {
  try {
    const getFn = scope.get
    if (typeof getFn === 'function') {
      const viaGet = getFn.call(scope, key) as SidebarTabScopeLike[K]
      if (viaGet !== undefined) return viaGet
    }
  } catch {
    // Fall through to direct property lookup inside try/catch for test doubles.
  }
  try {
    return scope[key]
  } catch {
    return undefined
  }
}

interface BrowserPreviewSlotProps {
  readonly t?: (key: string) => string
}

const NOOP_LOCALE_UNSUB = (): void => {}

/**
 * Two-stage right-sidebar registration (`sidebarRightTabs` + keyed `sidebar.right.pane.tab`).
 * Returns an idempotent disposer that closes open `'apsis-browser'` tabs BEFORE unregistering.
 */
export function registerBrowserPreviewTab(
  scope: SidebarTabScopeLike,
  resolveT: () => BrowserTranslator,
  localeService?: SidebarTabScopeLike['locale'],
): () => void {
  const sidebarRight = readOptionalScopeService(scope, 'sidebarRight')
  const sidebarRightTabs = readOptionalScopeService(scope, 'sidebarRightTabs')
  const slots = readOptionalScopeService(scope, 'slots')

  if (!sidebarRightTabs || !slots) {
    return () => undefined
  }

  const disposers: Array<() => void> = []

  // Stage 1: Register tab definition
  disposers.push(
    sidebarRightTabs.register({
      id: APSIS_BROWSER_TAB_ID,
      kind: APSIS_BROWSER_TAB_KIND,
      multiple: false,
      priority: 'extension',
      title: () => resolveT()('tab.title'),
      guide: [
        {
          id: APSIS_BROWSER_TAB_KIND,
          order: 35,
          title: () => resolveT()('tab.title'),
          description: () => resolveT()('tab.guideDescription'),
          icon: ApsisBrowserGuideIcon,
        },
      ],
    }),
  )

  // Stage 2: Register keyed body under `sidebar.right.pane.tab` with key === definition.id
  const subscribeLocale = (listener: () => void): (() => void) =>
    typeof localeService?.subscribe === 'function'
      ? localeService.subscribe(listener)
      : NOOP_LOCALE_UNSUB
  const readActiveLocale = (): string =>
    localeService?.getLocale?.()?.active ?? localeService?.getSnapshot?.()?.active ?? 'zh'

  const BrowserPreviewTabSlot = (props?: BrowserPreviewSlotProps): ReactNode => {
    const activeLocale = useSyncExternalStore(subscribeLocale, readActiveLocale, readActiveLocale)
    const fallbackLang: 'zh' | 'en' = activeLocale.toLowerCase().startsWith('en') ? 'en' : 'zh'
    const slotT = props?.t
    const effectiveT: BrowserTranslator = slotT
      ? createBrowserTranslator(key => slotT(key), fallbackLang)
      : resolveT()
    return createElement(BrowserPreviewTab, { t: effectiveT })
  }

  const BrowserPreviewTabTitleSlot = (props?: BrowserPreviewSlotProps): ReactNode => {
    const activeLocale = useSyncExternalStore(subscribeLocale, readActiveLocale, readActiveLocale)
    const fallbackLang: 'zh' | 'en' = activeLocale.toLowerCase().startsWith('en') ? 'en' : 'zh'
    const slotT = props?.t
    const effectiveT: BrowserTranslator = slotT
      ? createBrowserTranslator(key => slotT(key), fallbackLang)
      : resolveT()
    return createElement(
      'span',
      {
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 'var(--apsis-space-1, 4px)',
          minWidth: 0,
        },
      },
      createElement(ApsisBrowserGuideIcon, { size: 14 }),
      createElement(
        'span',
        {
          style: {
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
        },
        effectiveT('tab.title'),
      ),
    )
  }

  const registerBodySlot = (): (() => void) =>
    slots.register(
      {
        name: 'sidebar.right.pane.tab',
        key: APSIS_BROWSER_TAB_ID,
        locale: LOCALE_NS,
      },
      BrowserPreviewTabSlot as (props: never) => ReactNode,
    )

  const registerTitleSlot = (): (() => void) =>
    slots.register(
      {
        name: 'sidebar.right.pane.tab.title',
        key: APSIS_BROWSER_TAB_ID,
        locale: LOCALE_NS,
      },
      BrowserPreviewTabTitleSlot as (props: never) => ReactNode,
    )

  if (typeof slots.inject === 'function') {
    disposers.push(slots.inject('sidebar.right.pane.tab', registerBodySlot))
    disposers.push(slots.inject('sidebar.right.pane.tab.title', registerTitleSlot))
  } else {
    disposers.push(registerBodySlot())
    disposers.push(registerTitleSlot())
  }

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    closeOpenBrowserPreviewTabs(sidebarRight)
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      disposers[i]?.()
    }
    disposers.length = 0
  }
}

export const name = 'apsis-browser-client'
export const inject = ['locale'] as const

export function apply(ctx: Context): () => void {
  const rawDisposeLocale = ctx.locale.register(LOCALE_NS, LOCALE_DICTS)
  let localeDisposed = false
  const disposeLocaleOnce = (): void => {
    if (localeDisposed) return
    localeDisposed = true
    rawDisposeLocale()
  }

  const localeSvc = ctx.locale as unknown as SidebarTabScopeLike['locale']
  const localeBind = typeof ctx.locale.bind === 'function' ? ctx.locale.bind(LOCALE_NS) : undefined
  const resolveT = (): BrowserTranslator => {
    const active = localeSvc?.getLocale?.()?.active ?? localeSvc?.getSnapshot?.()?.active ?? 'zh'
    const fallbackLang: 'zh' | 'en' = active.toLowerCase().startsWith('en') ? 'en' : 'zh'
    return createBrowserTranslator(localeBind, fallbackLang)
  }

  const disposers: Array<() => void> = [disposeLocaleOnce]

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => disposeLocaleOnce, 'apsis-browser: locale')
    ctx.effect(() => () => forceReleaseBrowserPreviewStyles(), 'apsis-browser: lazy-styles-cleanup')
  } else {
    disposers.push(() => forceReleaseBrowserPreviewStyles())
  }

  // Optional right-sidebar preview tab (only activates when right-sidebar services are present)
  if (typeof ctx.inject === 'function') {
    const disposeInject = ctx.inject(
      ['sidebarRight', 'sidebarRightTabs', 'slots'] as never,
      (scope: unknown) => {
        const typedScope = scope as SidebarTabScopeLike
        const disposeTab = registerBrowserPreviewTab(typedScope, resolveT, localeSvc)
        if (typeof typedScope.effect === 'function') {
          typedScope.effect(() => disposeTab, 'apsis-browser: preview-tab')
        } else {
          disposers.push(disposeTab)
        }
      },
    ) as unknown as (() => void) | { dispose?: () => void } | undefined

    if (typeof disposeInject === 'function') {
      disposers.push(disposeInject)
    } else if (disposeInject && typeof disposeInject.dispose === 'function') {
      disposers.push(() => disposeInject.dispose?.())
    }
  }

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]?.()
      } catch {
        // Ignore duplicate disposal when Cordis effect disposers already ran.
      }
    }
    disposers.length = 0
  }
}

export default {
  name,
  inject,
  apply,
}
