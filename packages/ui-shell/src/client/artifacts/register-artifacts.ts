import {
  createElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import {
  APSIS_SHELL_LOCALE_NS,
  createShellTranslator,
  type ShellTranslate,
} from '../i18n.js'
import type { HostObservable } from '../shell/layout-store.js'
import {
  buildSessionFileAddress,
  type RightWingContextLike,
  type SidebarRightServiceLike,
  type SidebarRightTabInfoLike,
  type SidebarRightTabsRegistryLike,
} from '../wing/register-right-wing.js'
import { isTransientTempFilePath } from '../wing/wing-model.js'
import { ApsisArtifactIcon } from '../wing/ApsisRightbarIcons.js'
import { ApsisEmbeddedArtifactOpenContext } from './artifact-open-context.js'
import { ArtifactCanvasTab } from './ArtifactCanvasTab.js'
import { ArtifactCardBlock } from './ArtifactCardBlock.js'
import { DocumentMarkdownMermaid, type DocumentMarkdownContentLike } from './DocumentMarkdownMermaid.js'
import { MermaidInlineBlock } from './MermaidInlineBlock.js'
import type { MermaidApiLike } from './runtime-loader.js'
import {
  createArtifactStore,
  normalizeArtifactSessionKey,
  resolveSessionArtifactAssistantTexts,
  resolveSessionPresentedFiles,
  scanArtifactsFromSources,
  type ArtifactStore,
} from './scanner.js'
import { pruneTabKindsFromPersistedSidebarLayouts } from '../wing/sidebar-layout-pruner.js'
import type { ArtifactKind } from './types.js'
import canvasCss from './ArtifactCanvasTab.module.css'

/** Stage 1 tab definition ID & Stage 2 keyed slot key for Apsis Artifact Canvas. */
export const APSIS_ARTIFACT_TAB_ID = 'apsis-artifact-canvas-tab'

/** Tab kind passed to `ctx.sidebarRight.openTab('apsis-artifact', { params })`. */
export const APSIS_ARTIFACT_TAB_KIND = 'apsis-artifact'

/** Extension document preview ID for `.md` / `.markdown` files with Mermaid support. */
export const APSIS_DOC_PREVIEW_MARKDOWN_MERMAID_ID = 'apsis-markdown-mermaid'

/** Fenced code languages routed to `<ArtifactCardBlock>` (user-clicked right canvas). */
export const ARTIFACT_CARD_FENCE_LANGS = Object.freeze([
  'html',
  'htm',
  'svg',
  'jsx',
  'tsx',
  'react',
  'markdown',
  'md',
] as const)

export interface DocumentPreviewDefinitionLike {
  readonly id: string
  readonly extensions: readonly string[]
  readonly priority?: 'builtin' | 'extension'
  readonly loading: 'text-pages' | 'bytes-complete' | 'renderer'
  readonly title: () => string
  readonly wrap?: boolean
  readonly sourceLines?: boolean
}

export interface DocumentPreviewRegistryLike {
  register(definition: DocumentPreviewDefinitionLike): () => void
}

export interface ArtifactsContextLike extends RightWingContextLike {
  readonly documentPreviews?: DocumentPreviewRegistryLike
  inject?(
    deps: readonly string[],
    callback: (child: ArtifactsContextLike & { effect?(fn: () => (() => void) | void, label?: string): void }) => void,
  ): (() => void) | { dispose?(): void } | void
}

export interface FenceLayerRuntimeProps {
  readonly lang?: string
  readonly code?: string
  readonly streaming?: boolean
  readonly meta?: string
  readonly children?: ReactNode
  readonly sessionId?: string
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface ArtifactCanvasSlotRuntimeProps {
  readonly sessionId?: string
  readonly useTabInfo?: () =>
    | (SidebarRightTabInfoLike & {
        readonly tab?: SidebarRightTabInfoLike['tab'] & {
          readonly navigation?: {
            readonly revision?: number
            readonly params?: Readonly<Record<string, unknown>>
          }
        }
      })
    | undefined
  readonly useChat?: <R>(selector: (snapshot: unknown) => R) => R
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface DocumentResourceSnapshotLike {
  readonly value?: {
    readonly absolutePath?: string
  }
}

export interface DocumentPreviewSlotRuntimeProps {
  readonly content?: DocumentMarkdownContentLike
  readonly resourceAddress?: string
  readonly useResource?: (address: string) => DocumentResourceSnapshotLike | undefined
  readonly sessionId?: string
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export type ResolveArtifactsTranslate = (
  slotT?: (key: string, params?: Record<string, unknown>) => string,
) => ShellTranslate

export interface RegisterArtifactsOptions {
  readonly resolveT?: ResolveArtifactsTranslate
  readonly store?: ArtifactStore
  readonly fetchImpl?: typeof fetch
  readonly mermaidApi?: MermaidApiLike
}

export interface ArtifactsControllerHandle {
  readonly store: ArtifactStore
  readonly openInCanvas: (
    sessionId: string | undefined,
    params: {
      readonly kind: ArtifactKind
      readonly lang: string
      readonly code: string
      readonly meta?: string
      readonly origin?: 'chat' | 'document'
    },
  ) => boolean
  readonly dispose: () => void
}

const EMPTY_STRING_ARRAY: readonly string[] = Object.freeze([])

const NOOP_OBSERVABLE: HostObservable<unknown> = {
  getSnapshot: () => undefined,
  subscribe: () => () => {},
}

/**
 * Safely resolve an optional Cordis service without crashing on Cordis strict Proxy getters
 * (`Error: cannot get property "..." without inject`). Always prefers `ctx.get?.(key)` inside
 * `try/catch` and only falls back to direct property lookup inside `try/catch` for test mocks.
 */
function resolveCordisServiceSafe<T>(
  ctx: ArtifactsContextLike,
  key: 'sidebarRight' | 'sidebarRightTabs' | 'documentPreviews',
): T | undefined {
  if (typeof ctx.get === 'function') {
    try {
      const svc = ctx.get(key) as T | undefined
      if (svc !== undefined) return svc
    } catch {
      // Uninjected service or strict proxy guard.
    }
  }
  try {
    return (ctx as unknown as Record<string, unknown>)[key] as T | undefined
  } catch {
    return undefined
  }
}

interface SessionsServiceForArtifactsLike {
  binding?(id: string): { readonly eventSource?: HostObservable<unknown> } | undefined
  retainInfo?(id: string): HostObservable<unknown> | undefined
  readonly list?: {
    subscribe?(listener: () => void): () => void
    getSnapshot?(): {
      readonly byId?: Readonly<
        Record<string, { readonly id?: string; readonly cwd?: string } | undefined>
      >
    }
  }
}

function resolveSessionsServiceSafe(
  ctx: ArtifactsContextLike,
): SessionsServiceForArtifactsLike | undefined {
  if (typeof ctx.get !== 'function') return undefined
  try {
    return ctx.get('sessions') as SessionsServiceForArtifactsLike | undefined
  } catch {
    return undefined
  }
}

function resolveCanonicalArtifactSessionId(
  sessionsSvc: SessionsServiceForArtifactsLike | undefined,
  sessionId: string | undefined,
): string | undefined {
  if (!sessionId) return undefined
  if (sessionsSvc?.binding?.(sessionId)?.eventSource) return sessionId
  const targetNorm = normalizeArtifactSessionKey(sessionId)
  const byId = sessionsSvc?.list?.getSnapshot?.()?.byId
  if (byId) {
    for (const [key, entry] of Object.entries(byId)) {
      const candidate = entry?.id ?? key
      if (normalizeArtifactSessionKey(candidate) === targetNorm) {
        return candidate
      }
    }
  }
  if (!sessionId.startsWith('s_') && sessionsSvc?.binding?.(`s_${sessionId}`)?.eventSource) {
    return `s_${sessionId}`
  }
  return sessionId
}

function subscribeSessionBindingChanges(
  ctx: ArtifactsContextLike,
  sessionId: string | undefined,
  listener: () => void,
): () => void {
  if (!sessionId || typeof ctx.get !== 'function') return () => {}
  const unsubs: Array<() => void> = []
  try {
    const sessionsSvc = ctx.get('sessions') as SessionsServiceForArtifactsLike | undefined
    if (!sessionsSvc) return () => {}
    // Subscribe to canonical, raw, and `s_`-prefixed retainInfo observables (plus sessions.list)
    // so short-ID fallback (`btw` -> `s_btw`) never stays stranded on an unretained raw ID (`R2-05`).
    const candidateIds = new Set<string>()
    const canonical = resolveCanonicalArtifactSessionId(sessionsSvc, sessionId)
    if (canonical) candidateIds.add(canonical)
    candidateIds.add(sessionId)
    if (!sessionId.startsWith('s_')) {
      candidateIds.add(`s_${sessionId}`)
    }
    if (typeof sessionsSvc.retainInfo === 'function') {
      for (const id of candidateIds) {
        const infoObs = sessionsSvc.retainInfo(id)
        if (infoObs && typeof infoObs.subscribe === 'function') {
          unsubs.push(infoObs.subscribe(listener))
        }
      }
    }
    if (typeof sessionsSvc.list?.subscribe === 'function') {
      unsubs.push(sessionsSvc.list.subscribe(listener))
    }
  } catch {
    // Session retainInfo may be unavailable in minimal hosts.
  }
  return () => {
    for (const unsub of unsubs) {
      try {
        unsub()
      } catch {
        // Ignore teardown errors.
      }
    }
  }
}

function resolveSessionEventSource(
  ctx: ArtifactsContextLike,
  sessionId: string | undefined,
): HostObservable<unknown> {
  if (!sessionId || typeof ctx.get !== 'function') return NOOP_OBSERVABLE
  try {
    const sessionsSvc = ctx.get('sessions') as SessionsServiceForArtifactsLike | undefined
    if (!sessionsSvc?.binding) return NOOP_OBSERVABLE
    const canonical = resolveCanonicalArtifactSessionId(sessionsSvc, sessionId)
    let eventSource = canonical ? sessionsSvc.binding(canonical)?.eventSource : undefined
    if (!eventSource && canonical !== sessionId) {
      eventSource = sessionsSvc.binding(sessionId)?.eventSource
    }
    if (!eventSource && !sessionId.startsWith('s_')) {
      eventSource = sessionsSvc.binding(`s_${sessionId}`)?.eventSource
    }
    if (
      eventSource &&
      typeof eventSource.getSnapshot === 'function' &&
      typeof eventSource.subscribe === 'function'
    ) {
      return eventSource
    }
  } catch {
    // Session binding may not exist yet.
  }
  return NOOP_OBSERVABLE
}

function resolveSidebarRight(ctx: ArtifactsContextLike): SidebarRightServiceLike | undefined {
  return resolveCordisServiceSafe<SidebarRightServiceLike>(ctx, 'sidebarRight')
}

function resolveSidebarRightTabs(
  ctx: ArtifactsContextLike,
): SidebarRightTabsRegistryLike | undefined {
  return resolveCordisServiceSafe<SidebarRightTabsRegistryLike>(ctx, 'sidebarRightTabs')
}

function resolveDocumentPreviews(
  ctx: ArtifactsContextLike,
): DocumentPreviewRegistryLike | undefined {
  return resolveCordisServiceSafe<DocumentPreviewRegistryLike>(ctx, 'documentPreviews')
}

function closeOpenArtifactTabs(sidebarRight: SidebarRightServiceLike | undefined): void {
  const knownSessionIds = new Set<string>()
  if (sidebarRight) {
    const mountedSession = sidebarRight.mounted?.getSnapshot?.()
    if (mountedSession) knownSessionIds.add(mountedSession)
    const closedKeys = new Set<string>()

    const tryClose = (tabSessionId: string | undefined, tabId: string): void => {
      if (tabSessionId) knownSessionIds.add(tabSessionId)
      const key = `${tabSessionId ?? ''}:${tabId}`
      if (closedKeys.has(key)) return
      closedKeys.add(key)
      try {
        if (tabSessionId && typeof sidebarRight.closeIn === 'function') {
          sidebarRight.closeIn(tabSessionId, tabId)
          return
        }
        if (
          typeof sidebarRight.close === 'function' &&
          (!tabSessionId || tabSessionId === mountedSession)
        ) {
          sidebarRight.close(tabId)
        }
      } catch {
        // Ignore unmounted/non-adopted sessions during teardown.
      }
    }

    const inventory = sidebarRight.openTabs?.getSnapshot?.() ?? []
    for (const entry of inventory) {
      if (entry.kind === APSIS_ARTIFACT_TAB_KIND) {
        tryClose(entry.sessionId, entry.tabId)
      }
    }

    if (mountedSession && typeof sidebarRight.tabsIn === 'function') {
      try {
        for (const tab of sidebarRight.tabsIn(mountedSession)) {
          if (tab.kind === APSIS_ARTIFACT_TAB_KIND) {
            tryClose(mountedSession, tab.id)
          }
        }
      } catch {
        // Ignore non-adopted session.
      }
    }

    try {
      const active = sidebarRight.active?.()
      if (active && active.kind === APSIS_ARTIFACT_TAB_KIND) {
        tryClose(mountedSession, active.id)
      }
    } catch {
      // Ignore active lookup failure during teardown.
    }
  }

  // Also prune cold (non-adopted) persisted layouts so switching to Native UI leaves zero orphan tabs (`UX4-P2-09`).
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      pruneTabKindsFromPersistedSidebarLayouts(
        window.localStorage,
        [APSIS_ARTIFACT_TAB_KIND],
        'dsh.sidebar-right.v1.',
        knownSessionIds,
      )
    }
  } catch {
    // Ignore storage access errors in restricted environments.
  }
}

function registerSlotSafe(
  ctx: ArtifactsContextLike,
  slotName: string,
  options: { readonly name: string; readonly key?: string; readonly id?: string; readonly locale?: string },
  component: (props: never) => ReactNode,
): () => void {
  const doRegister = (): (() => void) => ctx.slots.register(options, component)
  if (typeof ctx.slots.inject === 'function') {
    return ctx.slots.inject(slotName, doRegister)
  }
  return doRegister()
}

function disposeScopeHandle(handle: unknown): void {
  if (typeof handle === 'function') {
    ;(handle as () => void)()
  } else if (handle && typeof (handle as { dispose?: () => void }).dispose === 'function') {
    ;(handle as { dispose: () => void }).dispose()
  }
}

/**
 * Register the full Step 5C Track A Right-Side Live Preview Canvas (Artifacts) system:
 * 1. `conversation.chat.markdown.fence` HOC layers for `mermaid`, `html`/`htm`, `svg`,
 *    `jsx`/`tsx`/`react`, and substantial `markdown`/`md` blocks.
 * 2. Two-stage right-sidebar tab (`id: 'apsis-artifact-canvas-tab'`, `kind: 'apsis-artifact'`)
 *    plus tab title slot.
 * 3. Native `.md` / `.markdown` workspace preview extension (`id: 'apsis-markdown-mermaid'`).
 * 4. Symmetric hot-disable disposal closing open `apsis-artifact` tabs cleanly per sidebar scope.
 */
export function createArtifactsController(
  ctx: ArtifactsContextLike,
  options: RegisterArtifactsOptions = {},
): ArtifactsControllerHandle {
  const fallbackT = createShellTranslator()
  const resolveT: ResolveArtifactsTranslate =
    options.resolveT ??
    ((slotT) => {
      if (slotT) {
        return (key, params) => slotT(key, params as Record<string, unknown> | undefined)
      }
      return fallbackT
    })
  const store = options.store ?? createArtifactStore()
  const disposers: Array<() => void> = []
  let disposed = false
  let liveSidebarRight: SidebarRightServiceLike | undefined =
    typeof ctx.inject === 'function' ? undefined : resolveSidebarRight(ctx)
  const activeScopeTabClosers = new Set<() => void>()

  const openInCanvas = (
    sessionId: string | undefined,
    params: {
      readonly kind: ArtifactKind
      readonly lang: string
      readonly code: string
      readonly meta?: string
      readonly origin?: 'chat' | 'document'
    },
  ): boolean => {
    const sr = liveSidebarRight ?? resolveSidebarRight(ctx)
    const resolvedSessionId = sessionId ?? sr?.mounted?.getSnapshot?.()
    const sessionKey = normalizeArtifactSessionKey(resolvedSessionId)
    const fp = store.registerLiveBlock(sessionKey, {
      kind: params.kind,
      lang: params.lang,
      code: params.code,
      ...(params.meta ? { meta: params.meta } : {}),
      ...(params.origin ? { origin: params.origin } : {}),
    })
    store.selectArtifact(sessionKey, { fingerprint: fp })

    if (sr && typeof sr.openTab === 'function') {
      try {
        sr.openTab(APSIS_ARTIFACT_TAB_KIND, {
          params: {
            fingerprint: fp,
            ...(resolvedSessionId ? { sourceSessionId: resolvedSessionId } : {}),
          },
        })
        return true
      } catch {
        // Host rightbar may not yet be mounted/adopted for the newly opened session.
        return false
      }
    }
    return false
  }

  // 1. Register `conversation.chat.markdown.fence` HOC layers
  const MermaidFenceLayer = memo(function MermaidFenceLayer(
    props: FenceLayerRuntimeProps,
  ): ReactNode {
    const t = resolveT(props.t)
    const embeddedOpener = useContext(ApsisEmbeddedArtifactOpenContext)
    const code = props.code ?? ''
    const meta = props.meta
    const streaming = Boolean(props.streaming)
    const sessionKey = normalizeArtifactSessionKey(props.sessionId)

    const handleSettledRegister = useCallback(() => {
      store.registerLiveBlock(sessionKey, {
        kind: 'mermaid',
        lang: 'mermaid',
        code,
        ...(meta ? { meta } : {}),
        origin: 'chat',
      })
    }, [sessionKey, code, meta])

    const handleOpen = useCallback(() => {
      if (embeddedOpener) {
        embeddedOpener({
          sessionId: props.sessionId,
          kind: 'mermaid',
          lang: 'mermaid',
          code,
          ...(meta ? { meta } : {}),
          origin: 'chat',
        })
        return
      }
      openInCanvas(props.sessionId, {
        kind: 'mermaid',
        lang: 'mermaid',
        code,
        ...(meta ? { meta } : {}),
        origin: 'chat',
      })
    }, [embeddedOpener, props.sessionId, code, meta])

    return createElement(MermaidInlineBlock, {
      code,
      ...(meta ? { meta } : {}),
      streaming,
      t,
      onSettledRegister: handleSettledRegister,
      onOpenInCanvas: handleOpen,
      ...(options.mermaidApi ? { mermaidApi: options.mermaidApi } : {}),
      children: props.children,
    })
  })

  disposers.push(
    registerSlotSafe(
      ctx,
      'conversation.chat.markdown.fence',
      {
        name: 'conversation.chat.markdown.fence',
        key: 'mermaid',
        id: '@apsis-ai/ui-shell/fence/mermaid',
        locale: APSIS_SHELL_LOCALE_NS,
      },
      MermaidFenceLayer as (props: never) => ReactNode,
    ),
  )

  const ArtifactCardFenceLayer = memo(function ArtifactCardFenceLayer(
    props: FenceLayerRuntimeProps,
  ): ReactNode {
    const t = resolveT(props.t)
    const embeddedOpener = useContext(ApsisEmbeddedArtifactOpenContext)
    const lang = (props.lang ?? '').toLowerCase()
    const code = props.code ?? ''
    const meta = props.meta
    const streaming = Boolean(props.streaming)
    const sessionKey = normalizeArtifactSessionKey(props.sessionId)

    const handleSettledRegister = useCallback(
      (kind: ArtifactKind) => {
        store.registerLiveBlock(sessionKey, {
          kind,
          lang,
          code,
          ...(meta ? { meta } : {}),
          origin: 'chat',
        })
      },
      [sessionKey, lang, code, meta],
    )

    const handleOpen = useCallback(() => {
      const normalizedKind: ArtifactKind =
        lang === 'svg'
          ? 'svg'
          : lang === 'jsx' || lang === 'tsx' || lang === 'react'
            ? 'react'
            : lang === 'markdown' || lang === 'md'
              ? 'markdown'
              : 'html'
      if (embeddedOpener) {
        embeddedOpener({
          sessionId: props.sessionId,
          kind: normalizedKind,
          lang,
          code,
          ...(meta ? { meta } : {}),
          origin: 'chat',
        })
        return
      }
      openInCanvas(props.sessionId, {
        kind: normalizedKind,
        lang,
        code,
        ...(meta ? { meta } : {}),
        origin: 'chat',
      })
    }, [embeddedOpener, props.sessionId, lang, code, meta])

    return createElement(ArtifactCardBlock, {
      lang,
      code,
      ...(meta ? { meta } : {}),
      streaming,
      t,
      onOpenInCanvas: handleOpen,
      onSettledRegister: handleSettledRegister,
      children: props.children,
    })
  })

  for (const lang of ARTIFACT_CARD_FENCE_LANGS) {
    disposers.push(
      registerSlotSafe(
        ctx,
        'conversation.chat.markdown.fence',
        {
          name: 'conversation.chat.markdown.fence',
          key: lang,
          id: `@apsis-ai/ui-shell/fence/${lang}`,
          locale: APSIS_SHELL_LOCALE_NS,
        },
        ArtifactCardFenceLayer as (props: never) => ReactNode,
      ),
    )
  }

  // 2. Register Right-Sidebar Artifact Canvas tab (two-stage)
  const ArtifactCanvasSlot = memo(function ArtifactCanvasSlot(
    props: ArtifactCanvasSlotRuntimeProps,
  ): ReactNode {
    const t = resolveT(props.t)
    const tabInfo = props.useTabInfo?.()
    const mountedSessionId =
      props.sessionId ?? (liveSidebarRight ?? resolveSidebarRight(ctx))?.mounted?.getSnapshot?.()
    const rawSourceSessionId = tabInfo?.tab?.navigation?.params?.sourceSessionId
    const navSourceSessionId =
      typeof rawSourceSessionId === 'string' && rawSourceSessionId.trim().length > 0
        ? rawSourceSessionId.trim()
        : undefined
    const effectiveSessionId = navSourceSessionId ?? mountedSessionId
    const sessionKey = normalizeArtifactSessionKey(effectiveSessionId)
    const isForeignSession = Boolean(
      navSourceSessionId &&
        mountedSessionId &&
        normalizeArtifactSessionKey(navSourceSessionId) !==
          normalizeArtifactSessionKey(mountedSessionId),
    )

    const rawChatSnapshot = props.useChat ? props.useChat((snap) => snap) : undefined
    const chatSnapshot = isForeignSession ? undefined : rawChatSnapshot
    const storeSnap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
    const navRevision = tabInfo?.tab?.navigation?.revision
    // Resolve the live `eventSource` directly as a `useSyncExternalStore` snapshot subscribed to
    // canonical/raw/prefixed `sessions.retainInfo` + `sessions.list`, closing both the render-to-
    // subscribe gap and short-ID fallback blind spot (`R2-05`).
    const subscribeBinding = useCallback(
      (listener: () => void) => subscribeSessionBindingChanges(ctx, effectiveSessionId, listener),
      [effectiveSessionId],
    )
    const getLiveEventSource = useCallback(
      () => resolveSessionEventSource(ctx, effectiveSessionId),
      [effectiveSessionId, navRevision, storeSnap.revision],
    )
    const eventSource = useSyncExternalStore(
      subscribeBinding,
      getLiveEventSource,
      getLiveEventSource,
    )
    // Preserve `this` binding on DSH `eventSource` methods (class instances reading `this.snapshot`/`this.listeners`).
    const subscribeEventSource = useCallback(
      (listener: () => void) => eventSource.subscribe(listener),
      [eventSource],
    )
    const getEventSourceSnapshot = useCallback(
      () => eventSource.getSnapshot(),
      [eventSource],
    )
    const eventSourceSnap = useSyncExternalStore(
      subscribeEventSource,
      getEventSourceSnapshot,
      getEventSourceSnapshot,
    )

    const chatTexts = useMemo(() => {
      const resolved = resolveSessionArtifactAssistantTexts(chatSnapshot, eventSourceSnap)
      return resolved.length > 0 ? resolved : EMPTY_STRING_ARRAY
    }, [chatSnapshot, eventSourceSnap])

    const sessionsSvc = resolveSessionsServiceSafe(ctx)
    const canonicalSessionId =
      resolveCanonicalArtifactSessionId(sessionsSvc, effectiveSessionId) ?? effectiveSessionId
    const sessionCwd = canonicalSessionId
      ? sessionsSvc?.list?.getSnapshot?.()?.byId?.[canonicalSessionId]?.cwd
      : undefined

    const presentedFiles = useMemo(
      () =>
        resolveSessionPresentedFiles(
          chatSnapshot,
          eventSourceSnap,
          (filePath) => !isTransientTempFilePath(filePath, sessionCwd),
          sessionCwd,
        ),
      [chatSnapshot, eventSourceSnap, sessionCwd],
    )

    const handleOpenPresentedFile = useCallback(
      (_sid: string, filePath: string) => {
        const targetSid = canonicalSessionId ?? effectiveSessionId
        if (!targetSid) return
        const address = buildSessionFileAddress(targetSid, filePath)
        if (!address) return
        const openViaTab = tabInfo?.tab?.actions?.openResource
        if (typeof openViaTab === 'function') {
          openViaTab(address)
          return
        }
        const sr = liveSidebarRight ?? resolveSidebarRight(ctx)
        sr?.openResource?.(address)
      },
      [canonicalSessionId, effectiveSessionId, tabInfo],
    )

    useEffect(() => {
      store.setActiveSession?.(sessionKey)
    }, [sessionKey])

    const liveBlocks = storeSnap.liveBySession[sessionKey] ?? []
    const scanned = useMemo(
      () => scanArtifactsFromSources(chatTexts, liveBlocks),
      [chatTexts, liveBlocks],
    )

    return createElement(ArtifactCanvasTab, {
      sessionId: effectiveSessionId,
      groups: scanned.groups,
      entries: scanned.entries,
      store,
      navigationParams: tabInfo?.tab?.navigation?.params,
      ...(typeof tabInfo?.tab?.navigation?.revision === 'number'
        ? { navigationRevision: tabInfo.tab.navigation.revision }
        : {}),
      t,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.mermaidApi ? { mermaidApi: options.mermaidApi } : {}),
      ...(presentedFiles.length > 0 ? { presentedFiles } : {}),
      onOpenPresentedFile: handleOpenPresentedFile,
    })
  })

  const ArtifactCanvasTitleSlot = memo(function ArtifactCanvasTitleSlot(
    props: ArtifactCanvasSlotRuntimeProps,
  ): ReactNode {
    const t = resolveT(props.t)
    return createElement(
      'span',
      { className: canvasCss.tabTitleChip },
      createElement(ApsisArtifactIcon, { size: 14 }),
      createElement('span', null, t('artifact.tab.title')),
    )
  })

  const registerSidebarRightTab = (
    targetCtx: ArtifactsContextLike,
    tabsRegistry: SidebarRightTabsRegistryLike | undefined,
    srService: SidebarRightServiceLike | undefined,
  ): (() => void) => {
    if (srService) liveSidebarRight = srService
    const localDisposers: Array<() => void> = []

    // Per-scope tab closer flag so sidebar remounts still close newly opened tabs cleanly.
    let scopeTabsClosed = false
    const closeScopeTabsOnce = (): void => {
      if (scopeTabsClosed) return
      scopeTabsClosed = true
      closeOpenArtifactTabs(srService ?? liveSidebarRight)
    }
    activeScopeTabClosers.add(closeScopeTabsOnce)

    if (tabsRegistry && typeof tabsRegistry.register === 'function') {
      localDisposers.push(
        tabsRegistry.register({
          id: APSIS_ARTIFACT_TAB_ID,
          kind: APSIS_ARTIFACT_TAB_KIND,
          priority: 'extension',
          title: () => resolveT()('artifact.tab.title'),
          guide: [
            {
              id: 'apsis-artifact-canvas',
              order: 25,
              title: () => resolveT()('artifact.tab.guideTitle'),
              description: () => resolveT()('artifact.tab.guideDesc'),
              icon: ApsisArtifactIcon,
            },
          ],
        }),
      )
    }

    localDisposers.push(
      registerSlotSafe(
        targetCtx,
        'sidebar.right.pane.tab',
        {
          name: 'sidebar.right.pane.tab',
          key: APSIS_ARTIFACT_TAB_ID,
          locale: APSIS_SHELL_LOCALE_NS,
        },
        ArtifactCanvasSlot as (props: never) => ReactNode,
      ),
    )

    localDisposers.push(
      registerSlotSafe(
        targetCtx,
        'sidebar.right.pane.tab.title',
        {
          name: 'sidebar.right.pane.tab.title',
          key: APSIS_ARTIFACT_TAB_ID,
          locale: APSIS_SHELL_LOCALE_NS,
        },
        ArtifactCanvasTitleSlot as (props: never) => ReactNode,
      ),
    )

    return () => {
      closeScopeTabsOnce()
      activeScopeTabClosers.delete(closeScopeTabsOnce)
      if (srService && liveSidebarRight === srService) {
        liveSidebarRight = undefined
      }
      for (let i = localDisposers.length - 1; i >= 0; i -= 1) {
        localDisposers[i]?.()
      }
      localDisposers.length = 0
    }
  }

  if (typeof ctx.inject === 'function') {
    const scope = ctx.inject(['sidebarRightTabs', 'sidebarRight'], (child) => {
      const mount = (): (() => void) =>
        registerSidebarRightTab(
          child,
          resolveSidebarRightTabs(child),
          resolveSidebarRight(child),
        )
      if (typeof child.effect === 'function') {
        child.effect(mount, 'apsis-ui-shell: apsis-artifact right-sidebar tab')
      } else {
        disposers.push(mount())
      }
    })
    disposers.push(() => disposeScopeHandle(scope))
  } else {
    disposers.push(
      registerSidebarRightTab(
        ctx,
        resolveSidebarRightTabs(ctx),
        resolveSidebarRight(ctx),
      ),
    )
  }

  // 3. Register Native Workspace `.md` / `.markdown` Mermaid Extension Preview
  const DocumentMarkdownMermaidSlot = memo(function DocumentMarkdownMermaidSlot(
    props: DocumentPreviewSlotRuntimeProps,
  ): ReactNode {
    const t = resolveT(props.t)
    const content = props.content
    const resourceSnapshot =
      typeof props.useResource === 'function' && typeof props.resourceAddress === 'string'
        ? props.useResource(props.resourceAddress)
        : undefined
    const documentAbsolutePath = resourceSnapshot?.value?.absolutePath

    const handleOpenMermaid = useCallback(
      (code: string, meta?: string) => {
        openInCanvas(props.sessionId, {
          kind: 'mermaid',
          lang: 'mermaid',
          code,
          ...(meta ? { meta } : {}),
          origin: 'document',
        })
      },
      [props.sessionId],
    )
    if (!content) return null
    return createElement(DocumentMarkdownMermaid, {
      content,
      t,
      ...(documentAbsolutePath ? { documentAbsolutePath } : {}),
      onOpenMermaidInCanvas: handleOpenMermaid,
      ...(options.mermaidApi ? { mermaidApi: options.mermaidApi } : {}),
    })
  })

  const registerDocPreview = (
    targetCtx: ArtifactsContextLike,
    registry: DocumentPreviewRegistryLike | undefined,
  ): (() => void) => {
    const localDisposers: Array<() => void> = []
    if (registry && typeof registry.register === 'function') {
      localDisposers.push(
        registry.register({
          id: APSIS_DOC_PREVIEW_MARKDOWN_MERMAID_ID,
          extensions: ['md', 'markdown'],
          priority: 'extension',
          loading: 'text-pages',
          title: () => resolveT()('artifact.docPreview.markdownMermaid'),
        }),
      )
    }
    localDisposers.push(
      registerSlotSafe(
        targetCtx,
        'sidebar.right.tab.document',
        {
          name: 'sidebar.right.tab.document',
          key: APSIS_DOC_PREVIEW_MARKDOWN_MERMAID_ID,
          locale: APSIS_SHELL_LOCALE_NS,
        },
        DocumentMarkdownMermaidSlot as (props: never) => ReactNode,
      ),
    )
    return () => {
      for (let i = localDisposers.length - 1; i >= 0; i -= 1) {
        localDisposers[i]?.()
      }
      localDisposers.length = 0
    }
  }

  if (typeof ctx.inject === 'function') {
    const docScope = ctx.inject(['documentPreviews'], (child) => {
      const mount = (): (() => void) =>
        registerDocPreview(child, resolveDocumentPreviews(child))
      if (typeof child.effect === 'function') {
        child.effect(mount, 'apsis-ui-shell: markdown mermaid document preview')
      } else {
        disposers.push(mount())
      }
    })
    disposers.push(() => disposeScopeHandle(docScope))
  } else {
    disposers.push(registerDocPreview(ctx, resolveDocumentPreviews(ctx)))
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    try {
      for (const closeTabs of [...activeScopeTabClosers]) {
        try {
          closeTabs()
        } catch {
          // Isolate tab-close / cold-storage pruning errors (`UX4-P2-09`).
        }
      }
      activeScopeTabClosers.clear()
    } finally {
      for (let i = disposers.length - 1; i >= 0; i -= 1) {
        try {
          disposers[i]?.()
        } catch {
          // Never abort remaining slot/tab unregistrations.
        }
      }
      disposers.length = 0
      liveSidebarRight = undefined
      activeArtifactStores.delete(store)
      store.clear()
    }
  }

  activeArtifactStores.add(store)

  return {
    store,
    openInCanvas,
    dispose,
  }
}

const activeArtifactStores = new Set<ArtifactStore>()

/**
 * Registers an `ArtifactStore` instance for automatic session-deletion cleanup (`U03`).
 */
export function registerArtifactStoreForCleanup(store: ArtifactStore): () => void {
  activeArtifactStores.add(store)
  return () => {
    activeArtifactStores.delete(store)
  }
}

/**
 * Releases cached artifact source blocks, selections, and per-artifact external-asset toggles
 * across all active artifact registries when sessions (and cascaded children) are deleted (`U03`).
 */
export function clearRegisteredArtifactSessions(
  sessionIds: Iterable<string | null | undefined>,
): void {
  const cleanedIds: string[] = []
  for (const raw of sessionIds) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed.length > 0) cleanedIds.push(trimmed)
  }
  if (cleanedIds.length === 0 || activeArtifactStores.size === 0) return
  for (const store of [...activeArtifactStores]) {
    for (const sid of cleanedIds) {
      try {
        store.clearSession(sid)
      } catch {
        // Isolate store cleanup errors so every deleted session ID is processed.
      }
    }
  }
}

export function registerArtifacts(
  ctx: ArtifactsContextLike,
  options: RegisterArtifactsOptions = {},
): () => void {
  const controller = createArtifactsController(ctx, options)
  return controller.dispose
}
