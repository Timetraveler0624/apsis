import type { ReactNode } from 'react'
import { triggerBlobDownload } from '../artifacts/export-utils.js'
import { normalizeApsisSessionId } from '../chat/apsis-stores.js'
import type { ShellTranslate } from '../i18n.js'
import type { HostObservable } from '../shell/layout-store.js'
import type { NavigationSessionItem } from './session-model.js'

const SESSION_MARKDOWN_ROUTE = 'api/apsis/ui-shell/session.markdown'
const CLEAN_MD_COPY_ICON_KEY = 'session-log-download.copy'
const CLEAN_MD_COPY_ICON_ATTR = 'data-apsis-clean-md-copy-icon'
const INVALID_FILENAME_CHARS_RE = /[<>:"/\\|?*\u0000-\u001f\u007f]/g
const MULTI_SPACE_RE = /\s+/g
const MAX_EXPORT_TITLE_LEN = 80

export type SessionMarkdownLangLike = 'zh' | 'en'

export type DesktopWriteClipboardTextFn = (
  text: string,
) => Promise<{ readonly ok?: boolean } | boolean | void>

export interface ClipboardAdapterLike {
  writeDeferred?(blobPromise: Promise<Blob>): Promise<void>
  writeText?(text: string): Promise<void>
}

export type CopySessionMarkdownResult =
  | { readonly status: 'copied'; readonly markdown: string }
  | { readonly status: 'canceled' }

export class CopySessionMarkdownError extends Error {
  readonly phase: 'preparation' | 'clipboard'

  constructor(phase: 'preparation' | 'clipboard', message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'CopySessionMarkdownError'
    this.phase = phase
  }
}

export interface CopySessionMarkdownOptions {
  readonly sessionId: string
  readonly lang?: SessionMarkdownLangLike
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
  readonly clipboard?: ClipboardAdapterLike | null
  readonly desktopWriteClipboardText?: DesktopWriteClipboardTextFn | null
  readonly baseUri?: string
}

export interface DesktopSaveFileFilterLike {
  readonly name: string
  readonly extensions: readonly string[]
}

export interface DesktopSaveTextFileRequestLike {
  readonly title?: string
  readonly defaultFileName?: string
  readonly content: string
  readonly filters?: readonly DesktopSaveFileFilterLike[]
}

export interface DesktopSaveTextFileResultLike {
  readonly ok: boolean
  readonly canceled: boolean
  readonly path: string | null
  readonly error?: string
}

export type DesktopSaveTextFileFn = (
  options: DesktopSaveTextFileRequestLike,
) => Promise<DesktopSaveTextFileResultLike>

export type ExportSessionMarkdownResult =
  | { readonly status: 'saved'; readonly path: string }
  | { readonly status: 'downloaded'; readonly filename: string }
  | { readonly status: 'canceled' }

export interface ExportSessionMarkdownOptions {
  readonly sessionId: string
  readonly sessionTitle?: string | null
  readonly lang?: SessionMarkdownLangLike
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
  readonly desktopSaveTextFile?: DesktopSaveTextFileFn | null
  readonly downloadBlob?: (filename: string, blob: Blob) => void
  readonly baseUri?: string
  readonly t: ShellTranslate
}

export function buildSessionMarkdownFilename(
  sessionTitle: string | null | undefined,
  sessionId: string,
): string {
  const safeId = sessionId.replace(/[^A-Za-z0-9_-]/g, '_') || 'session'
  const rawTitle = typeof sessionTitle === 'string' ? sessionTitle.trim() : ''
  const cleaned = rawTitle
    .replace(INVALID_FILENAME_CHARS_RE, '_')
    .replace(MULTI_SPACE_RE, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim()
  const base =
    cleaned.length > 0
      ? cleaned.slice(0, MAX_EXPORT_TITLE_LEN).trim()
      : `apsis-session-${safeId}`
  if (!base) return `apsis-session-${safeId}.md`
  return /\.md$/i.test(base) ? base : `${base}.md`
}

export function resolveSessionMarkdownUrl(
  sessionId: string,
  options?: string | { readonly lang?: SessionMarkdownLangLike; readonly baseUri?: string },
): string {
  const baseUri = typeof options === 'string' ? options : options?.baseUri
  const lang = typeof options === 'object' && options !== null ? options.lang : undefined
  const effectiveBase =
    baseUri ??
    (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI
      ? document.baseURI
      : typeof window !== 'undefined' && window.location?.href
        ? window.location.href
        : 'http://127.0.0.1/')
  const params = new URLSearchParams({ sessionId })
  if (lang === 'zh' || lang === 'en') {
    params.set('lang', lang)
  }
  const query = params.toString()
  try {
    return new URL(`${SESSION_MARKDOWN_ROUTE}?${query}`, effectiveBase).toString()
  } catch {
    return `${SESSION_MARKDOWN_ROUTE}?${query}`
  }
}

function readWindowDesktopSaveTextFile(): DesktopSaveTextFileFn | null {
  if (typeof window === 'undefined') return null
  const desktop = (
    window as unknown as {
      readonly apsisDesktop?: { readonly saveTextFile?: unknown }
    }
  ).apsisDesktop
  if (desktop && typeof desktop.saveTextFile === 'function') {
    return desktop.saveTextFile.bind(desktop) as DesktopSaveTextFileFn
  }
  return null
}

function readWindowDesktopWriteClipboardText(): DesktopWriteClipboardTextFn | null {
  if (typeof window === 'undefined') return null
  const desktop = (
    window as unknown as {
      readonly apsisDesktop?: { readonly writeClipboardText?: unknown }
    }
  ).apsisDesktop
  if (desktop && typeof desktop.writeClipboardText === 'function') {
    return desktop.writeClipboardText.bind(desktop) as DesktopWriteClipboardTextFn
  }
  return null
}

function readBrowserClipboardAdapter(): ClipboardAdapterLike | null {
  if (typeof navigator === 'undefined') return null
  const navClipboard = navigator.clipboard as
    | {
        write?(items: unknown[]): Promise<void>
        writeText?(text: string): Promise<void>
      }
    | undefined
  if (!navClipboard || typeof navClipboard !== 'object') return null

  const adapter: {
    writeDeferred?: (blobPromise: Promise<Blob>) => Promise<void>
    writeText?: (text: string) => Promise<void>
  } = {}

  if (
    typeof globalThis.ClipboardItem === 'function' &&
    typeof navClipboard.write === 'function'
  ) {
    adapter.writeDeferred = (blobPromise: Promise<Blob>) =>
      navClipboard.write!([
        new globalThis.ClipboardItem({ 'text/plain': blobPromise }),
      ])
  }
  if (typeof navClipboard.writeText === 'function') {
    adapter.writeText = (text: string) => navClipboard.writeText!(text)
  }

  return adapter.writeDeferred || adapter.writeText ? adapter : null
}

async function fetchCleanSessionMarkdown(options: {
  readonly sessionId: string
  readonly lang?: SessionMarkdownLangLike
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
  readonly baseUri?: string
}): Promise<string> {
  const trimmedId = options.sessionId.trim()
  if (!trimmedId) {
    throw new Error('Missing sessionId for Markdown export.')
  }
  const doFetch = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined)
  if (!doFetch) {
    throw new Error('Fetch API unavailable.')
  }
  const url = resolveSessionMarkdownUrl(trimmedId, {
    ...(options.lang ? { lang: options.lang } : {}),
    ...(options.baseUri ? { baseUri: options.baseUri } : {}),
  })
  const response = await doFetch(url, {
    credentials: 'same-origin',
    ...(options.signal ? { signal: options.signal } : {}),
  })
  if (!response.ok) {
    throw new Error(`Session Markdown request failed: HTTP ${String(response.status)}`)
  }
  return response.text()
}

/**
 * Copies Apsis's clean readable Markdown transcript (`/api/apsis/ui-shell/session.markdown`)
 * to the system clipboard, using user-gesture-safe deferred `ClipboardItem` write first,
 * falling back to `navigator.clipboard.writeText` and Electron's `apsisDesktop.writeClipboardText`.
 */
export async function copySessionAsMarkdown(
  options: CopySessionMarkdownOptions,
): Promise<CopySessionMarkdownResult> {
  const trimmedId = options.sessionId.trim()
  if (!trimmedId) {
    throw new CopySessionMarkdownError('preparation', 'Missing sessionId for Markdown copy.')
  }

  const clipboard =
    options.clipboard !== undefined ? options.clipboard : readBrowserClipboardAdapter()
  const desktopWrite =
    options.desktopWriteClipboardText !== undefined
      ? options.desktopWriteClipboardText
      : readWindowDesktopWriteClipboardText()

  const markdownPromise = fetchCleanSessionMarkdown({
    sessionId: trimmedId,
    ...(options.lang ? { lang: options.lang } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.baseUri ? { baseUri: options.baseUri } : {}),
  })

  // Start deferred clipboard write synchronously inside the user activation gesture when supported.
  let deferredWritePromise: Promise<void> | null = null
  if (clipboard?.writeDeferred) {
    const blobPromise = markdownPromise.then(md => {
      if (options.signal?.aborted) {
        throw new Error('Session Markdown copy canceled')
      }
      return new Blob([md], { type: 'text/plain' })
    })
    // Prevent unhandled rejection if caller inspects `markdownPromise` first.
    blobPromise.catch(() => {})
    try {
      deferredWritePromise = clipboard.writeDeferred(blobPromise)
      deferredWritePromise.catch(() => {})
    } catch {
      deferredWritePromise = null
    }
  }

  let markdown: string
  try {
    markdown = await markdownPromise
  } catch (err) {
    if (options.signal?.aborted) {
      return { status: 'canceled' }
    }
    throw new CopySessionMarkdownError(
      'preparation',
      err instanceof Error ? err.message : 'Failed to fetch clean session Markdown.',
      err,
    )
  }

  if (options.signal?.aborted) {
    return { status: 'canceled' }
  }

  if (deferredWritePromise !== null) {
    try {
      await deferredWritePromise
      return { status: 'copied', markdown }
    } catch {
      // Fall through to `writeText` / Electron IPC fallback.
    }
  }

  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(markdown)
      return { status: 'copied', markdown }
    } catch {
      // Fall through to Electron IPC fallback.
    }
  }

  if (desktopWrite) {
    try {
      const res = await desktopWrite(markdown)
      const ok =
        res === undefined ||
        res === true ||
        (typeof res === 'object' && res !== null && res.ok !== false)
      if (ok) {
        return { status: 'copied', markdown }
      }
    } catch (err) {
      throw new CopySessionMarkdownError(
        'clipboard',
        err instanceof Error ? err.message : 'Failed to write Markdown to clipboard.',
        err,
      )
    }
  }

  throw new CopySessionMarkdownError('clipboard', 'Clipboard write failed.')
}

/**
 * Fetches Apsis's clean readable Markdown transcript (`/api/apsis/ui-shell/session.markdown`)
 * and saves it via Electron's native Save dialog when available, falling back seamlessly
 * to a browser `.md` Blob download.
 */
export async function exportSessionAsMarkdown(
  options: ExportSessionMarkdownOptions,
): Promise<ExportSessionMarkdownResult> {
  const trimmedId = options.sessionId.trim()
  if (!trimmedId) {
    throw new Error('Missing sessionId for Markdown export.')
  }

  const markdown = await fetchCleanSessionMarkdown({
    sessionId: trimmedId,
    ...(options.lang ? { lang: options.lang } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.baseUri ? { baseUri: options.baseUri } : {}),
  })
  if (options.signal?.aborted) {
    return { status: 'canceled' }
  }

  const defaultFileName = buildSessionMarkdownFilename(options.sessionTitle, trimmedId)
  const desktopSave =
    options.desktopSaveTextFile !== undefined
      ? options.desktopSaveTextFile
      : readWindowDesktopSaveTextFile()

  if (desktopSave) {
    const saveResult = await desktopSave({
      title: options.t('header.session.saveDialogTitle'),
      defaultFileName,
      content: markdown,
      filters: [
        {
          name: options.t('header.session.saveDialogFilterMarkdown'),
          extensions: ['md'],
        },
      ],
    })
    if (saveResult.canceled) {
      return { status: 'canceled' }
    }
    if (!saveResult.ok) {
      throw new Error(saveResult.error || 'Failed to save Markdown file.')
    }
    return {
      status: 'saved',
      path: saveResult.path ?? defaultFileName,
    }
  }

  const doDownload = options.downloadBlob ?? triggerBlobDownload
  doDownload(defaultFileName, new Blob([markdown], { type: 'text/markdown;charset=utf-8' }))
  return {
    status: 'downloaded',
    filename: defaultFileName,
  }
}

// ---------------------------------------------------------------------------
// Shared bridge connecting ApsisSpatialBridge session handlers -> DSH contextMenus
// ---------------------------------------------------------------------------

export interface SessionHeaderActionHandlers {
  readonly getSessions: () => readonly NavigationSessionItem[]
  readonly sessionsStore: HostObservable<readonly NavigationSessionItem[]>
  readonly togglePinSession: (sessionId: string, pinned: boolean) => Promise<void>
  readonly openRenameModal: (session: NavigationSessionItem) => void
  readonly forkSession: (sessionId: string) => Promise<void>
  readonly handoffToTask?: (sessionId: string) => Promise<void>
  readonly archiveSession: (sessionId: string) => Promise<void>
  readonly unarchiveSession: (sessionId: string) => Promise<void>
  readonly openDeleteModal: (session: NavigationSessionItem) => void
}

export interface SessionActionsBridge {
  readonly store: HostObservable<readonly NavigationSessionItem[]>
  getHandlers(): SessionHeaderActionHandlers | null
  connect(handlers: SessionHeaderActionHandlers): () => void
  dispose(): void
}

const EMPTY_SESSIONS: readonly NavigationSessionItem[] = Object.freeze([])

export function createSessionActionsBridge(): SessionActionsBridge {
  let activeHandlers: SessionHeaderActionHandlers | null = null
  let unsubUpstream: (() => void) | null = null
  const listeners = new Set<() => void>()

  const emit = (): void => {
    for (const listener of [...listeners]) {
      listener()
    }
  }

  const detach = (): void => {
    unsubUpstream?.()
    unsubUpstream = null
    activeHandlers = null
  }

  return {
    store: {
      getSnapshot: () => activeHandlers?.sessionsStore.getSnapshot() ?? EMPTY_SESSIONS,
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    getHandlers: () => activeHandlers,
    connect(handlers) {
      if (activeHandlers === handlers && unsubUpstream !== null) {
        return () => {
          if (activeHandlers === handlers) {
            detach()
            emit()
          }
        }
      }
      detach()
      activeHandlers = handlers
      unsubUpstream = handlers.sessionsStore.subscribe(() => {
        emit()
      })
      emit()
      return () => {
        if (activeHandlers === handlers) {
          detach()
          emit()
        }
      }
    },
    dispose() {
      detach()
      listeners.clear()
    },
  }
}

// ---------------------------------------------------------------------------
// DSH `contextMenus` sessionHeader registration (W-18 + W-20)
// ---------------------------------------------------------------------------

export interface DshContextMenuActionLike {
  readonly id: string
  readonly label: string
  readonly disabled?: boolean
  readonly icon?: { readonly key: string }
  readonly danger?: boolean
  readonly separatorBefore?: boolean
  readonly failureLabel?: string
  readonly run?: () => void | Promise<void>
}

export interface DshContextMenuTargetLike {
  readonly kind?: string
  readonly value?: { readonly sessionId?: string }
}

export interface DshContextMenusServiceLike {
  readonly active?: HostObservable<DshContextMenuTargetLike | null>
  register(contribution: {
    readonly id: string
    readonly target: 'sessionHeader'
    readonly order: number
    readonly observe?: (target: { readonly sessionId: string }) => readonly HostObservable<unknown>[]
    readonly resolve: (
      target: { readonly sessionId: string },
      signal: AbortSignal,
    ) => readonly DshContextMenuActionLike[] | Promise<readonly DshContextMenuActionLike[]>
  }): () => void
  notify?(text: string, success?: boolean): void
  close?(): void
}

export interface SessionHeaderMenuContextLike {
  readonly slots: {
    register(
      options: { readonly name: string; readonly key?: string; readonly priority?: number },
      component: (props: never) => ReactNode,
    ): () => void
    inject?(slotName: string, callback: () => () => void): () => void
  }
  readonly locale?: HostObservable<unknown> | unknown
  get?(name: string): unknown
  inject?(
    deps: readonly string[],
    callback: (child: SessionHeaderMenuContextLike & {
      readonly contextMenus?: DshContextMenusServiceLike
      effect?(fn: () => () => void, label?: string): void
    }) => void,
  ): (() => void) | { dispose(): void } | void
}

interface MenuIconProps {
  readonly className?: string
}

function makeMenuSvgIcon(pathNode: ReactNode): (props: MenuIconProps) => ReactNode {
  return function ApsisContextMenuIcon({ className }: MenuIconProps): ReactNode {
    return (
      <svg
        viewBox="0 0 24 24"
        width="14"
        height="14"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        aria-hidden="true"
      >
        {pathNode}
      </svg>
    )
  }
}

function ApsisCleanCopyMarkdownIcon({ className }: MenuIconProps): ReactNode {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      data-apsis-clean-md-copy-icon="true"
    >
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  )
}

const MENU_ICON_COMPONENTS: Readonly<Record<string, (props: MenuIconProps) => ReactNode>> = {
  'apsis.sessionHeader.exportMd': makeMenuSvgIcon(
    <>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" />
      <path d="M14 3v5h5" />
      <path d="M12 11v6M9.5 14.5 12 17l2.5-2.5" />
    </>,
  ),
  'apsis.sessionHeader.pin': makeMenuSvgIcon(
    <path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 1 1-1V4H8v1a1 1 0 0 1 1 1z" />,
  ),
  'apsis.sessionHeader.rename': makeMenuSvgIcon(
    <>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </>,
  ),
  'apsis.sessionHeader.fork': makeMenuSvgIcon(
    <>
      <circle cx="6" cy="6" r="2.5" />
      <circle cx="18" cy="6" r="2.5" />
      <circle cx="12" cy="18" r="2.5" />
      <path d="M6 8.5v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3v-2M12 13.5v2" />
    </>,
  ),
  'apsis.sessionHeader.handoff': makeMenuSvgIcon(<path d="M7 17 17 7M9 7h8v8" />),
  'apsis.sessionHeader.archive': makeMenuSvgIcon(
    <>
      <rect x="3" y="4" width="18" height="4" rx="1" />
      <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4" />
    </>,
  ),
  'apsis.sessionHeader.unarchive': makeMenuSvgIcon(
    <>
      <rect x="3" y="4" width="18" height="4" rx="1" />
      <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8" />
      <path d="M12 16v-5M9.5 13.5 12 11l2.5 2.5" />
    </>,
  ),
  'apsis.sessionHeader.delete': makeMenuSvgIcon(
    <path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v6M14 11v6" />,
  ),
}

function isHostObservable(value: unknown): value is HostObservable<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as HostObservable<unknown>).getSnapshot === 'function' &&
    typeof (value as HostObservable<unknown>).subscribe === 'function'
  )
}

function findSessionById(
  sessions: readonly NavigationSessionItem[],
  sessionId: string,
): NavigationSessionItem | null {
  const exact = sessions.find(item => item.id === sessionId)
  if (exact) return exact
  const norm = normalizeApsisSessionId(sessionId)
  if (!norm) return null
  return sessions.find(item => normalizeApsisSessionId(item.id) === norm) ?? null
}

function createExportingSessionsStore(): {
  readonly observable: HostObservable<ReadonlySet<string>>
  isExporting(sessionId: string): boolean
  start(sessionId: string): boolean
  finish(sessionId: string): void
  clear(): void
} {
  let activeSet = new Set<string>()
  const listeners = new Set<() => void>()
  const emit = (): void => {
    for (const listener of [...listeners]) listener()
  }
  return {
    observable: {
      getSnapshot: () => activeSet,
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    isExporting(sessionId) {
      return activeSet.has(sessionId)
    },
    start(sessionId) {
      if (activeSet.has(sessionId)) return false
      activeSet = new Set(activeSet)
      activeSet.add(sessionId)
      emit()
      return true
    },
    finish(sessionId) {
      if (!activeSet.has(sessionId)) return
      activeSet = new Set(activeSet)
      activeSet.delete(sessionId)
      emit()
    },
    clear() {
      if (activeSet.size === 0) return
      activeSet = new Set()
      emit()
    },
  }
}

export interface RegisterSessionHeaderContextMenuOptions {
  readonly bridge: SessionActionsBridge
  readonly getTranslate: () => ShellTranslate
  readonly getLang?: () => SessionMarkdownLangLike
  readonly fetchImpl?: typeof fetch
  readonly clipboard?: ClipboardAdapterLike | null
  readonly desktopWriteClipboardText?: DesktopWriteClipboardTextFn | null
  readonly desktopSaveTextFile?: DesktopSaveTextFileFn | null
  readonly downloadBlob?: (filename: string, blob: Blob) => void
  readonly baseUri?: string
  readonly interceptTarget?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | null
}

/**
 * Registers Apsis's unified session actions (`W-20`), clean Markdown copy interception, and
 * "Export session as Markdown (.md)" (`W-18`) into DSH's native `sessionHeader` (`⋯`) context
 * menu with zero-residue teardown.
 */
export function registerSessionHeaderContextMenu(
  ctx: SessionHeaderMenuContextLike,
  options: RegisterSessionHeaderContextMenuOptions,
): () => void {
  const exportingStore = createExportingSessionsStore()
  const copyingSessionIds = new Set<string>()
  const activeAbortControllers = new Set<AbortController>()
  let disposed = false

  const resolveLang = (): SessionMarkdownLangLike => {
    if (options.getLang) return options.getLang()
    try {
      const userRole = options.getTranslate()('drawer.archived.roleUser')
      return userRole === 'You' ? 'en' : 'zh'
    } catch {
      return 'zh'
    }
  }

  const registerIcons = (): (() => void) => {
    const doRegister = (): (() => void) => {
      const cleanups = [
        ...Object.entries(MENU_ICON_COMPONENTS).map(([key, Icon]) =>
          ctx.slots.register(
            { name: 'contextMenu.icon', key },
            Icon as (props: never) => ReactNode,
          ),
        ),
        // Priority-shadow DSH's native copy icon with a marker attribute so capture-phase click
        // interception redirects `复制会话为 Markdown` cleanly to Apsis's Tier-A formatter with
        // zero duplicate menu items and intact native keyboard navigation.
        ctx.slots.register(
          { name: 'contextMenu.icon', key: CLEAN_MD_COPY_ICON_KEY, priority: -10 },
          ApsisCleanCopyMarkdownIcon as (props: never) => ReactNode,
        ),
      ]
      return () => {
        for (let i = cleanups.length - 1; i >= 0; i -= 1) {
          cleanups[i]?.()
        }
      }
    }
    return typeof ctx.slots.inject === 'function'
      ? ctx.slots.inject('contextMenu.icon', doRegister)
      : doRegister()
  }

  const bindToContextMenus = (contextMenus: DshContextMenusServiceLike): (() => void) => {
    const localeObs = isHostObservable(ctx.locale) ? [ctx.locale] : []

    const eventTarget =
      options.interceptTarget !== undefined
        ? options.interceptTarget
        : typeof window !== 'undefined' && typeof window.addEventListener === 'function'
          ? window
          : null

    const onCaptureClick = (event: Event): void => {
      if (disposed) return
      const rawTarget = event.target as (Node & { closest?(sel: string): Element | null }) | null
      if (!rawTarget) return
      const el =
        typeof rawTarget.closest === 'function'
          ? (rawTarget as unknown as Element)
          : (rawTarget.parentElement ?? null)
      if (!el || typeof el.closest !== 'function') return
      const menuItem = el.closest('[role="menuitem"]')
      if (!menuItem || typeof menuItem.querySelector !== 'function') return
      if (!menuItem.querySelector(`[${CLEAN_MD_COPY_ICON_ATTR}="true"]`)) return
      if (menuItem.hasAttribute('disabled') || menuItem.getAttribute('aria-disabled') === 'true') {
        return
      }

      const activeTarget = contextMenus.active?.getSnapshot?.()
      if (!activeTarget || activeTarget.kind !== 'sessionHeader') return
      const sessionId =
        typeof activeTarget.value?.sessionId === 'string' ? activeTarget.value.sessionId.trim() : ''
      if (!sessionId) return

      event.preventDefault()
      event.stopPropagation()
      if (typeof event.stopImmediatePropagation === 'function') {
        event.stopImmediatePropagation()
      }
      contextMenus.close?.()

      if (copyingSessionIds.has(sessionId)) return
      copyingSessionIds.add(sessionId)
      const abort = new AbortController()
      activeAbortControllers.add(abort)

      void copySessionAsMarkdown({
        sessionId,
        lang: resolveLang(),
        signal: abort.signal,
        fetchImpl: options.fetchImpl,
        clipboard: options.clipboard,
        desktopWriteClipboardText: options.desktopWriteClipboardText,
        baseUri: options.baseUri,
      })
        .then(
          res => {
            if (disposed || abort.signal.aborted) return
            if (res.status === 'copied') {
              contextMenus.notify?.(options.getTranslate()('header.session.copiedMarkdown'), true)
            }
          },
          err => {
            if (disposed || abort.signal.aborted) return
            const t = options.getTranslate()
            const key =
              err instanceof CopySessionMarkdownError && err.phase === 'clipboard'
                ? 'header.session.copyClipboardFailed'
                : 'header.session.copyMarkdownFailed'
            contextMenus.notify?.(t(key), false)
          },
        )
        .finally(() => {
          activeAbortControllers.delete(abort)
          copyingSessionIds.delete(sessionId)
        })
    }

    eventTarget?.addEventListener('click', onCaptureClick, true)

    const disposeExportMd = contextMenus.register({
      id: 'apsis.sessionHeader.exportMarkdown',
      target: 'sessionHeader',
      order: 110,
      observe: () => [exportingStore.observable, ...localeObs],
      resolve: ({ sessionId }) => {
        const t = options.getTranslate()
        const handlers = options.bridge.getHandlers()
        const session = handlers ? findSessionById(handlers.getSessions(), sessionId) : null
        if (session?.blank) return []
        const exporting = exportingStore.isExporting(sessionId)
        return [
          {
            id: 'exportMarkdown',
            label: exporting
              ? t('header.session.exportingMarkdown')
              : t('header.session.exportMarkdown'),
            icon: { key: 'apsis.sessionHeader.exportMd' },
            disabled: exporting,
            failureLabel: t('header.session.exportMarkdownFailed'),
            run: async () => {
              if (disposed || !exportingStore.start(sessionId)) return
              const abort = new AbortController()
              activeAbortControllers.add(abort)
              try {
                const liveTitle =
                  options.bridge.getHandlers()
                    ? findSessionById(options.bridge.getHandlers()!.getSessions(), sessionId)?.title
                    : session?.title
                const res = await exportSessionAsMarkdown({
                  sessionId,
                  sessionTitle: liveTitle,
                  lang: resolveLang(),
                  signal: abort.signal,
                  fetchImpl: options.fetchImpl,
                  desktopSaveTextFile: options.desktopSaveTextFile,
                  downloadBlob: options.downloadBlob,
                  baseUri: options.baseUri,
                  t: options.getTranslate(),
                })
                if (disposed || abort.signal.aborted) return
                if (res.status === 'saved' || res.status === 'downloaded') {
                  contextMenus.notify?.(options.getTranslate()('header.session.exportedMarkdown'), true)
                }
              } finally {
                activeAbortControllers.delete(abort)
                exportingStore.finish(sessionId)
              }
            },
          },
        ]
      },
    })

    const disposeManage = contextMenus.register({
      id: 'apsis.sessionHeader.manage',
      target: 'sessionHeader',
      order: 200,
      observe: () => [options.bridge.store, ...localeObs],
      resolve: ({ sessionId }) => {
        const handlers = options.bridge.getHandlers()
        if (!handlers) return []

        const t = options.getTranslate()
        const matched = findSessionById(handlers.getSessions(), sessionId)
        if (matched?.blank) return []

        const session: NavigationSessionItem = matched ?? {
          id: sessionId,
          title: t('drawer.untitled'),
        }
        const isArchived = Boolean(session.archived)
        const isPinned = Boolean(session.pinned)
        const isTaskLike = session.modeKind === 'task' || session.modeKind === 'creator'
        const canHandoff = !isArchived && !isTaskLike && Boolean(handlers.handoffToTask)
        const actionFailed = t('header.session.actionFailed')

        const actions: DshContextMenuActionLike[] = [
          {
            id: 'pin',
            label: isPinned ? t('drawer.action.unpin') : t('drawer.action.pin'),
            icon: { key: 'apsis.sessionHeader.pin' },
            separatorBefore: true,
            failureLabel: actionFailed,
            run: async () => {
              await handlers.togglePinSession(session.id, !isPinned)
              if (!disposed) {
                contextMenus.notify?.(
                  options.getTranslate()(
                    !isPinned ? 'header.session.pinned' : 'header.session.unpinned',
                  ),
                  true,
                )
              }
            },
          },
          {
            id: 'rename',
            label: t('drawer.action.rename'),
            icon: { key: 'apsis.sessionHeader.rename' },
            run: () => {
              handlers.openRenameModal(session)
            },
          },
          {
            id: 'fork',
            label: t('drawer.action.fork'),
            icon: { key: 'apsis.sessionHeader.fork' },
            failureLabel: actionFailed,
            run: () => handlers.forkSession(session.id),
          },
        ]

        if (canHandoff && handlers.handoffToTask) {
          actions.push({
            id: 'handoff',
            label: t('drawer.action.handoffTask'),
            icon: { key: 'apsis.sessionHeader.handoff' },
            failureLabel: actionFailed,
            run: () => handlers.handoffToTask!(session.id),
          })
        }

        actions.push(
          {
            id: isArchived ? 'unarchive' : 'archive',
            label: isArchived ? t('drawer.action.unarchive') : t('drawer.action.archive'),
            icon: {
              key: isArchived ? 'apsis.sessionHeader.unarchive' : 'apsis.sessionHeader.archive',
            },
            separatorBefore: true,
            failureLabel: actionFailed,
            run: async () => {
              if (isArchived) {
                await handlers.unarchiveSession(session.id)
              } else {
                await handlers.archiveSession(session.id)
              }
              if (!disposed) {
                contextMenus.notify?.(
                  options.getTranslate()(
                    isArchived ? 'header.session.unarchived' : 'header.session.archived',
                  ),
                  true,
                )
              }
            },
          },
          {
            id: 'delete',
            label: isArchived ? t('drawer.action.deletePermanent') : t('drawer.action.delete'),
            icon: { key: 'apsis.sessionHeader.delete' },
            danger: true,
            run: () => {
              if (session.running) {
                contextMenus.notify?.(options.getTranslate()('drawer.delete.liveWarning'), false)
                return
              }
              handlers.openDeleteModal(session)
            },
          },
        )

        return actions
      },
    })

    return () => {
      eventTarget?.removeEventListener('click', onCaptureClick, true)
      disposeManage()
      disposeExportMd()
    }
  }

  const disposers: Array<() => void> = [registerIcons()]

  if (typeof ctx.inject === 'function') {
    const scope = ctx.inject(['contextMenus'], child => {
      const service =
        child.contextMenus ??
        (typeof child.get === 'function'
          ? (child.get('contextMenus') as DshContextMenusServiceLike | undefined)
          : undefined)
      if (!service || typeof service.register !== 'function') return
      if (typeof child.effect === 'function') {
        child.effect(() => bindToContextMenus(service), 'apsis-ui-shell: sessionHeader context menu')
      } else {
        disposers.push(bindToContextMenus(service))
      }
    })
    if (typeof scope === 'function') {
      disposers.push(scope)
    } else if (scope && typeof scope.dispose === 'function') {
      disposers.push(() => scope.dispose())
    }
  } else {
    let direct: DshContextMenusServiceLike | undefined
    try {
      direct = ctx.get?.('contextMenus') as DshContextMenusServiceLike | undefined
    } catch {
      direct = undefined
    }
    if (direct && typeof direct.register === 'function') {
      disposers.push(bindToContextMenus(direct))
    }
  }

  return () => {
    if (disposed) return
    disposed = true
    for (const ctrl of [...activeAbortControllers]) {
      ctrl.abort()
    }
    activeAbortControllers.clear()
    copyingSessionIds.clear()
    exportingStore.clear()
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      disposers[i]?.()
    }
    disposers.length = 0
  }
}
