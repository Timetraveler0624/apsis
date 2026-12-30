import type { HostObservable } from '../shell/layout-store.js'
import type {
  ApsisSettingsAdapter,
  SettingsModelCatalogGroup,
  SettingsModelsState,
  SettingsProviderModelEntry,
} from '../settings/types.js'
import type {
  PrismModelDirectoryLike,
  PrismModelSelectionLike,
} from '../prism/ApsisModelEffortPicker.js'
import type { ONBOARDING_ZH } from './onboarding-i18n.js'

export type QuickModelProviderId =
  | 'deepseek-official'
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'openrouter'

export interface QuickModelProviderSpec {
  readonly id: QuickModelProviderId
  readonly labelKey: keyof typeof ONBOARDING_ZH
  readonly defaultKeyRef: string
  readonly settingsNs: 'llm-deepseek' | 'llm-pi-ai'
  /** Preferred model ID substrings in priority order when auto-selecting the first model. */
  readonly preferredModelMatches: readonly string[]
}

export const QUICK_MODEL_PROVIDERS: readonly QuickModelProviderSpec[] = Object.freeze([
  {
    id: 'deepseek-official',
    labelKey: 'onboarding.provider.deepseek',
    defaultKeyRef: 'DEEPSEEK_API_KEY',
    settingsNs: 'llm-deepseek',
    preferredModelMatches: ['deepseek-chat', 'deepseek-flash', 'deepseek-reasoner'],
  },
  {
    id: 'openai',
    labelKey: 'onboarding.provider.openai',
    defaultKeyRef: 'OPENAI_API_KEY',
    settingsNs: 'llm-pi-ai',
    preferredModelMatches: ['gpt-5', 'gpt-4.1', 'gpt-4o'],
  },
  {
    id: 'anthropic',
    labelKey: 'onboarding.provider.anthropic',
    defaultKeyRef: 'ANTHROPIC_API_KEY',
    settingsNs: 'llm-pi-ai',
    preferredModelMatches: ['claude-sonnet', 'claude-4', 'claude-3-7', 'claude-opus'],
  },
  {
    id: 'google',
    labelKey: 'onboarding.provider.google',
    defaultKeyRef: 'GEMINI_API_KEY',
    settingsNs: 'llm-pi-ai',
    preferredModelMatches: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.0-flash', 'gemini'],
  },
  {
    id: 'openrouter',
    labelKey: 'onboarding.provider.openrouter',
    defaultKeyRef: 'OPENROUTER_API_KEY',
    settingsNs: 'llm-pi-ai',
    preferredModelMatches: ['anthropic/claude-sonnet', 'openai/gpt-4o', 'google/gemini', 'deepseek/deepseek'],
  },
])

export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434/v1'

export type OnboardingPresentation = 'open' | 'collapsed'

export type DeepSeekSignInPhase =
  | 'idle'
  | 'waiting'
  | 'failed'
  | 'expired'
  | 'succeeded'

export interface ApsisOnboardingState {
  readonly status: 'loading' | 'ready'
  readonly hasUsableModel: boolean
  readonly needsModel: boolean
  readonly presentation: OnboardingPresentation
  readonly attentionPulseSeq: number
  /** Ephemeral, granted only to the originating blank session. */
  readonly firstChatSessionId?: string | undefined
  readonly accountAvailable: boolean
  readonly accountPhase: DeepSeekSignInPhase
  readonly accountAuthorizeUrl: string | null
  readonly accountAttemptId: string | null
  readonly accountError: string | null
}

export interface OnboardingAccountAttemptLike {
  readonly id?: string
  readonly phase?: string
  readonly authorizeUrl?: string
  readonly errorCode?: string
}

export interface OnboardingAccountViewLike {
  readonly status?: string
  readonly attempt?: OnboardingAccountAttemptLike | null
}

export interface OnboardingAccountSnapshotLike {
  readonly view?: OnboardingAccountViewLike
  readonly failed?: boolean
  readonly loginFailed?: boolean
}

export interface OnboardingAccountUiServiceLike {
  getSnapshot?(): OnboardingAccountSnapshotLike | undefined
  clientMetadata?(locale: string): {
    readonly version: string
    readonly locale: string
    readonly timezoneOffsetSeconds: number
  }
}

export interface OnboardingRemoteAccountLike {
  startSignIn?(
    client: {
      readonly version: string
      readonly locale: string
      readonly timezoneOffsetSeconds: number
    },
    origin: string,
    mode: 'desktop' | 'web',
  ): Promise<
    | { readonly ok: true; readonly value: OnboardingAccountViewLike }
    | { readonly ok: false; readonly error?: { readonly message?: string } }
  >
  cancelSignIn?(
    id: string,
  ): Promise<
    | { readonly ok: true; readonly value?: unknown }
    | { readonly ok: false; readonly error?: { readonly message?: string } }
  >
}

export interface OnboardingRemoteModelsLike {
  catalog?(): Promise<
    | {
        readonly ok: true
        readonly value: {
          readonly groups: readonly SettingsModelCatalogGroup[]
        }
      }
    | { readonly ok: false; readonly error?: { readonly code?: string; readonly message?: string } }
  >
  initializeDefaultModel?(): Promise<
    | { readonly ok: true }
    | { readonly ok: false; readonly error?: { readonly code?: string; readonly message?: string } }
  >
}

export interface ApsisOnboardingControllerDeps {
  readonly modelsAdapter: ApsisSettingsAdapter['models']
  readonly getActiveSessionId?: () => string | undefined
  /** Host checks the complete session corpus before changing the live preset. */
  readonly startFirstChat?: (sessionId: string) => Promise<boolean>
  readonly getModelDirectory?: (sessionId: string) => PrismModelDirectoryLike | null | undefined
  readonly getAccountUi?: () => OnboardingAccountUiServiceLike | undefined
  readonly getRemoteAccount?: () => OnboardingRemoteAccountLike | undefined
  readonly getRemoteModels?: () => OnboardingRemoteModelsLike | undefined
  readonly getLocale?: () => string
  readonly getColorScheme?: () => 'light' | 'dark'
  readonly subscribeAccountChange?: (
    listener: (snapshot: OnboardingAccountSnapshotLike) => void,
  ) => (() => void) | undefined
  readonly subscribeRemoteEvents?: (listener: () => void) => (() => void) | undefined
  readonly openModelSettings?: () => void
  readonly isDesktopShell?: () => boolean
  readonly openBrowserPopup?: (url: string) => Window | null
  readonly pollCatalogDelayMs?: number
}

export interface ApsisOnboardingController {
  readonly store: HostObservable<ApsisOnboardingState>
  refresh(): Promise<void>
  dismissFirstChat(sessionId: string): void
  /** Report live session model-directory truth so onboarding never contradicts the active picker. */
  reportDirectoryModels?(hasModels: boolean | null): void
  open(): void
  collapse(): void
  toggle(): void
  requestSetup(): void
  startDeepSeekSignIn(): Promise<void>
  cancelDeepSeekSignIn(): Promise<void>
  configureApiKey(providerId: QuickModelProviderId, apiKey: string): Promise<{
    readonly ok: boolean
    readonly errorCode?: 'empty' | 'no-models' | 'error'
    readonly errorMessage?: string
  }>
  detectAndEnableOllama(baseUrl?: string): Promise<{
    readonly ok: boolean
    readonly endpoint: string
    readonly modelCount?: number
    readonly errorCode?: 'not-found' | 'failed'
    readonly errorMessage?: string
  }>
  openFullModelSettings(): void
  dispose(): void
}

const CATALOG_POLL_ATTEMPTS = 8
const DEFAULT_CATALOG_POLL_DELAY_MS = 180

export function normalizeOllamaBaseUrl(raw?: string): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return DEFAULT_OLLAMA_BASE_URL
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    return trimmed
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, '')
  if (!cleanPath || cleanPath === '') {
    parsed.pathname = '/v1'
  } else {
    parsed.pathname = cleanPath
  }
  parsed.hash = ''
  return parsed.toString().replace(/\/+$/u, '')
}

export function deriveHasUsableModel(state: SettingsModelsState): boolean {
  if (state.status !== 'ready') return false
  return state.catalogGroups.some(group => group.models.length > 0)
}

export function pickPreferredCatalogModel(
  groups: readonly SettingsModelCatalogGroup[],
  preferredProviderId?: string,
  strictProvider = false,
): PrismModelSelectionLike | null {
  const targetGroup = preferredProviderId
    ? groups.find(g => g.id === preferredProviderId && g.models.length > 0)
    : undefined
  const group = strictProvider ? targetGroup : (targetGroup ?? groups.find(g => g.models.length > 0))
  if (!group || group.models.length === 0) return null

  const spec = QUICK_MODEL_PROVIDERS.find(item => item.id === group.id)
  let chosen = group.models[0]!
  if (spec) {
    for (const needle of spec.preferredModelMatches) {
      const lowerNeedle = needle.toLowerCase()
      const hit = group.models.find(
        m =>
          m.id.toLowerCase() === lowerNeedle ||
          m.id.toLowerCase().includes(lowerNeedle) ||
          m.name.toLowerCase().includes(lowerNeedle),
      )
      if (hit) {
        chosen = hit
        break
      }
    }
  }

  return {
    provider: group.id,
    model: chosen.id,
  }
}

function appendThemeQuery(authorizeUrl: string, colorScheme: 'light' | 'dark'): string {
  try {
    const parsed = new URL(authorizeUrl)
    parsed.searchParams.set('theme', colorScheme)
    return parsed.href
  } catch {
    return authorizeUrl
  }
}

function defaultIsDesktopShell(): boolean {
  if (typeof globalThis === 'undefined') return false
  const g = globalThis as { readonly apsisDesktop?: unknown; readonly dshDesktop?: unknown }
  return Boolean(g.apsisDesktop || g.dshDesktop)
}

export function createApsisOnboardingController(
  deps: ApsisOnboardingControllerDeps,
): ApsisOnboardingController {
  const listeners = new Set<() => void>()
  const pollDelayMs = deps.pollCatalogDelayMs ?? DEFAULT_CATALOG_POLL_DELAY_MS
  let disposed = false
  let everHadUsableModel = false
  let reportedDirectoryHasModels: boolean | null = null
  let ownAttemptId: string | null = null
  let signInSeq = 0
  let cancelledSignInSeq = 0
  let activeSignInOrigin: ActivationOrigin | undefined
  let activationSeq = 0
  let activeSignInOwned = false
  let popupWindow: Window | null = null
  let popupNavigated = false
  const pendingTimers = new Map<ReturnType<typeof setTimeout>, () => void>()

  const sleepCancellable = (ms: number): Promise<void> => {
    if (disposed || ms <= 0) return Promise.resolve()
    return new Promise(resolve => {
      const done = (): void => {
        pendingTimers.delete(timer)
        resolve()
      }
      const timer = setTimeout(done, ms)
      pendingTimers.set(timer, done)
    })
  }

  const clearPendingTimers = (): void => {
    for (const [timer, done] of [...pendingTimers.entries()]) {
      clearTimeout(timer)
      pendingTimers.delete(timer)
      done()
    }
  }

  const closePopup = (): void => {
    try {
      if (popupWindow && !popupWindow.closed) {
        popupWindow.close()
      }
    } catch {
      // Ignore cross-origin / closed popup errors
    }
    popupWindow = null
    popupNavigated = false
  }

  const resolveAccountAvailable = (): boolean => Boolean(deps.getRemoteAccount?.()?.startSignIn)

  let state: ApsisOnboardingState = {
    status: 'loading',
    hasUsableModel: false,
    needsModel: false,
    presentation: 'open',
    attentionPulseSeq: 0,
    accountAvailable: resolveAccountAvailable(),
    accountPhase: 'idle',
    accountAuthorizeUrl: null,
    accountAttemptId: null,
    accountError: null,
  }

  const emit = (): void => {
    for (const fn of [...listeners]) fn()
  }

  const setState = (updater: (prev: ApsisOnboardingState) => ApsisOnboardingState): void => {
    if (disposed) return
    const next = updater(state)
    if (Object.is(next, state)) return
    state = next
    emit()
  }

  // Model/credential notifications often arrive before select() resolves. Capture
  // eligibility at the user's click, never infer it from the later ready snapshot.
  type ActivationOrigin = { sessionId: string | undefined; first: boolean; seq: number }
  const captureOrigin = (): ActivationOrigin => ({
    sessionId: deps.getActiveSessionId?.(),
    first: state.needsModel && state.presentation === 'open' && !everHadUsableModel,
    seq: ++activationSeq,
  })

  const syncFromModelsSnapshot = (snap: SettingsModelsState): void => {
    if (disposed) return
    const accountAvailable = resolveAccountAvailable()
    if (reportedDirectoryHasModels === true) {
      everHadUsableModel = true
      closePopup()
      ownAttemptId = null
      setState(prev => ({
        ...prev,
        status: 'ready',
        hasUsableModel: true,
        needsModel: false,
        accountAvailable,
        accountPhase: prev.accountPhase === 'waiting' ? 'succeeded' : prev.accountPhase,
        accountAuthorizeUrl: null,
        accountAttemptId: null,
        accountError: null,
      }))
      return
    }
    if (snap.status === 'idle' || snap.status === 'loading') {
      if (state.accountAvailable !== accountAvailable) {
        setState(prev => ({ ...prev, accountAvailable }))
      }
      return
    }
    if (snap.status === 'error') {
      // Avoid trapping users behind a false onboarding card if settings fetch itself errored transiently.
      return
    }
    if (
      snap.providers.length === 0 &&
      snap.catalogGroups.length === 0 &&
      !snap.writable
    ) {
      // Remote LLM/settings services have not connected yet; stay loading until live data arrives.
      if (state.accountAvailable !== accountAvailable) {
        setState(prev => ({ ...prev, accountAvailable }))
      }
      return
    }

    const usable = deriveHasUsableModel(snap)
    if (usable) {
      everHadUsableModel = true
      closePopup()
      ownAttemptId = null
      setState(prev => ({
        ...prev,
        status: 'ready',
        hasUsableModel: true,
        needsModel: false,
        accountAvailable,
        accountPhase: prev.accountPhase === 'waiting' ? 'succeeded' : prev.accountPhase,
        accountAuthorizeUrl: null,
        accountAttemptId: null,
        accountError: null,
      }))
      return
    }

    // If `remote.models.catalog` is expected in this host runtime but not yet injected
    // or has not succeeded yet, wait for it (or a live directory snapshot) before claiming zero models.
    if (
      deps.getRemoteModels &&
      (typeof deps.getRemoteModels()?.catalog !== 'function' || snap.catalogLoaded === false) &&
      reportedDirectoryHasModels === null
    ) {
      if (state.accountAvailable !== accountAvailable) {
        setState(prev => ({ ...prev, accountAvailable }))
      }
      return
    }

    // All models are gone: if the user previously had models and deleted them all, pop the card open again!
    const reopenedFromDeletion = everHadUsableModel && state.hasUsableModel
    setState(prev => ({
      ...prev,
      status: 'ready',
      hasUsableModel: false,
      needsModel: true,
      firstChatSessionId: undefined,
      presentation: reopenedFromDeletion ? 'open' : prev.presentation,
      accountAvailable,
    }))
  }

  const syncFromAccountView = (view: OnboardingAccountViewLike | undefined, failed = false): void => {
    if (disposed) return
    const accountAvailable = resolveAccountAvailable()
    const attempt = view?.attempt ?? null
    const attemptId = typeof attempt?.id === 'string' ? attempt.id : null
    const phase = typeof attempt?.phase === 'string' ? attempt.phase : undefined
    const authorizeUrl =
      typeof attempt?.authorizeUrl === 'string' && attempt.authorizeUrl.length > 0
        ? attempt.authorizeUrl
        : null

    const isForeignAttempt =
      activeSignInOwned &&
      ownAttemptId !== null &&
      attemptId !== null &&
      attemptId !== ownAttemptId
    if (isForeignAttempt) return

    if (view?.status === 'credential-stored') {
      const wasOnboardingSignIn = activeSignInOwned || ownAttemptId !== null
      const origin = activeSignInOrigin
      activeSignInOwned = false
      activeSignInOrigin = undefined
      if (wasOnboardingSignIn) {
        if (!popupNavigated) closePopup()
        else {
          popupWindow = null
          popupNavigated = false
        }
      }
      ownAttemptId = null
      setState(prev => ({
        ...prev,
        accountAvailable,
        accountPhase: 'succeeded',
        accountAuthorizeUrl: null,
        accountAttemptId: null,
        accountError: null,
      }))
      // Only auto-initialize/switch the model when THIS onboarding flow initiated sign-in.
      // Existing signed-in users reconnecting or booting with another active provider must never be hijacked.
      if (wasOnboardingSignIn) {
        void (async () => {
          try {
            await deps.getRemoteModels?.()?.initializeDefaultModel?.()
          } catch {
            // Best-effort; activatePreferredModel also handles active session fallback
          }
          if (disposed) return
          await deps.modelsAdapter.load()
          if (disposed) return
          await activatePreferredModel('deepseek-account', origin)
        })()
      }
      return
    }

    const isTracked = ownAttemptId !== null && attemptId === ownAttemptId
    if (isTracked && authorizeUrl && !popupNavigated && popupWindow && !popupWindow.closed) {
      popupNavigated = true
      const scheme = deps.getColorScheme?.() ?? 'dark'
      try {
        popupWindow.location.replace(appendThemeQuery(authorizeUrl, scheme))
      } catch {
        // User can use the Copy Link button if navigation was blocked
      }
    }

    if (failed || phase === 'failed') {
      if (isTracked || activeSignInOwned) {
        closePopup()
        ownAttemptId = null
        activeSignInOwned = false
        activeSignInOrigin = undefined
      }
      setState(prev => ({
        ...prev,
        accountAvailable,
        accountPhase: 'failed',
        accountAuthorizeUrl: null,
        accountAttemptId: null,
        accountError: 'failed',
      }))
      return
    }

    if (phase === 'expired') {
      if (isTracked || activeSignInOwned) {
        closePopup()
        ownAttemptId = null
        activeSignInOwned = false
        activeSignInOrigin = undefined
      }
      setState(prev => ({
        ...prev,
        accountAvailable,
        accountPhase: 'expired',
        accountAuthorizeUrl: null,
        accountAttemptId: null,
        accountError: 'expired',
      }))
      return
    }

    if (phase === 'cancelled') {
      if (isTracked || activeSignInOwned) {
        closePopup()
        ownAttemptId = null
        activeSignInOwned = false
        activeSignInOrigin = undefined
      }
      setState(prev => ({
        ...prev,
        accountAvailable,
        accountPhase: 'idle',
        accountAuthorizeUrl: null,
        accountAttemptId: null,
        accountError: null,
      }))
      return
    }

    if (
      phase === 'initializing' ||
      phase === 'waiting-browser' ||
      phase === 'exchanging' ||
      phase === 'committing'
    ) {
      setState(prev => ({
        ...prev,
        accountAvailable,
        accountPhase: 'waiting',
        accountAuthorizeUrl: authorizeUrl ?? prev.accountAuthorizeUrl,
        accountAttemptId: attemptId ?? prev.accountAttemptId,
        accountError: null,
      }))
      return
    }

    if (state.accountAvailable !== accountAvailable) {
      setState(prev => ({ ...prev, accountAvailable }))
    }
  }

  const waitForCatalogProvider = async (
    preferredProviderId?: string,
  ): Promise<readonly SettingsModelCatalogGroup[]> => {
    for (let attempt = 0; attempt < CATALOG_POLL_ATTEMPTS; attempt += 1) {
      if (disposed) return []
      await deps.modelsAdapter.load()
      if (disposed) return []
      const groups = deps.modelsAdapter.state.getSnapshot().catalogGroups
      if (
        preferredProviderId
          ? groups.some(g => g.id === preferredProviderId && g.models.length > 0)
          : groups.some(g => g.models.length > 0)
      ) {
        return groups
      }
      if (attempt + 1 < CATALOG_POLL_ATTEMPTS && pollDelayMs > 0) {
        await sleepCancellable(pollDelayMs)
      }
    }
    return disposed ? [] : deps.modelsAdapter.state.getSnapshot().catalogGroups
  }

  const activatePreferredModel = async (
    preferredProviderId: string,
    origin: ActivationOrigin | undefined,
    strictProvider = false,
  ): Promise<boolean> => {
    const originSessionId = origin?.sessionId
    const groups = await waitForCatalogProvider(preferredProviderId)
    if (disposed) return false
    const selection = pickPreferredCatalogModel(groups, preferredProviderId, strictProvider)
    if (!selection) return false

    const targetSid = originSessionId ?? deps.getActiveSessionId?.()
    if (targetSid && deps.getModelDirectory) {
      // Do not mutate a different session if the user navigated away while activation was polling.
      const liveSid = deps.getActiveSessionId?.()
      if (originSessionId && liveSid && liveSid !== originSessionId) {
        return true
      }
      try {
        const dir = deps.getModelDirectory(targetSid)
        if (dir) {
          await dir.load().catch(() => {})
          if (disposed) return false
          const postLoadSid = deps.getActiveSessionId?.()
          if (originSessionId && postLoadSid && postLoadSid !== originSessionId) {
            return true
          }
          const selectRes = await dir.select(selection)
          if (selectRes && typeof selectRes === 'object' && selectRes.ok === false) {
            return false
          }
          if (
            origin?.first && origin.sessionId === targetSid && origin.seq === activationSeq &&
            selection.provider === preferredProviderId && !disposed &&
            deps.getActiveSessionId?.() === targetSid && deps.startFirstChat
          ) {
            // A failed history lookup must not invalidate a working connection.
            try {
              const started = await deps.startFirstChat(targetSid)
              if (
                started && !disposed && origin.seq === activationSeq && state.hasUsableModel &&
                deps.getActiveSessionId?.() === targetSid
              ) {
                setState(prev => ({ ...prev, firstChatSessionId: targetSid }))
              }
            } catch {
              // Preserve the original mode when onboarding cannot prove a clean slate.
            }
          }
        }
      } catch {
        return false
      }
    }
    return true
  }

  const unsubModels = deps.modelsAdapter.state.subscribe(() => {
    syncFromModelsSnapshot(deps.modelsAdapter.state.getSnapshot())
  })

  const unsubAccount = deps.subscribeAccountChange?.(snap => {
    syncFromAccountView(snap?.view, Boolean(snap?.failed || snap?.loginFailed))
  })

  const unsubRemote = deps.subscribeRemoteEvents?.(() => {
    if (!disposed) {
      void deps.modelsAdapter.load()
    }
  })

  // Kick off initial readiness check immediately so onboarding settles without flicker.
  syncFromModelsSnapshot(deps.modelsAdapter.state.getSnapshot())
  const initialAccount = deps.getAccountUi?.()?.getSnapshot?.()
  if (initialAccount) {
    syncFromAccountView(initialAccount.view, Boolean(initialAccount.failed || initialAccount.loginFailed))
  }
  void deps.modelsAdapter.load()

  return {
    store: {
      getSnapshot: () => state,
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },

    async refresh() {
      if (disposed) return
      await deps.modelsAdapter.load()
      syncFromModelsSnapshot(deps.modelsAdapter.state.getSnapshot())
    },

    dismissFirstChat(sessionId) {
      setState(prev => prev.firstChatSessionId === sessionId
        ? { ...prev, firstChatSessionId: undefined }
        : prev)
    },

    reportDirectoryModels(hasModels) {
      if (disposed) return
      if (reportedDirectoryHasModels === hasModels) return
      reportedDirectoryHasModels = hasModels
      const currentModelsSnap = deps.modelsAdapter.state.getSnapshot()
      syncFromModelsSnapshot(currentModelsSnap)
      if (hasModels === false && deriveHasUsableModel(currentModelsSnap)) {
        void deps.modelsAdapter.load().catch(() => {})
      }
    },

    open() {
      setState(prev =>
        prev.presentation === 'open'
          ? { ...prev, attentionPulseSeq: prev.attentionPulseSeq + 1 }
          : { ...prev, presentation: 'open' },
      )
    },

    collapse() {
      setState(prev =>
        prev.presentation === 'collapsed' ? prev : { ...prev, presentation: 'collapsed' },
      )
    },

    toggle() {
      setState(prev => ({
        ...prev,
        presentation: prev.presentation === 'open' ? 'collapsed' : 'open',
      }))
    },

    requestSetup() {
      setState(prev => {
        if (!prev.needsModel) return prev
        if (prev.presentation === 'open') {
          return {
            ...prev,
            attentionPulseSeq: prev.attentionPulseSeq + 1,
          }
        }
        return {
          ...prev,
          presentation: 'open',
        }
      })
    },

    async startDeepSeekSignIn() {
      const remoteAccount = deps.getRemoteAccount?.()
      if (!remoteAccount?.startSignIn) {
        setState(prev => ({
          ...prev,
          accountPhase: 'failed',
          accountError: 'failed',
        }))
        return
      }

      const locale = deps.getLocale?.() || 'zh'
      const metadata = deps.getAccountUi?.()?.clientMetadata?.(locale) ?? {
        version: '0.3.0-rc.5',
        locale,
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      }
      const isDesktop = (deps.isDesktopShell ?? defaultIsDesktopShell)()

      closePopup()
      if (!isDesktop && typeof window !== 'undefined') {
        const opener = deps.openBrowserPopup ?? ((u: string) => window.open(u, '_blank'))
        popupWindow = opener('about:blank')
        if (popupWindow) {
          try {
            popupWindow.opener = null
          } catch {
            // Ignore cross-origin opener restriction
          }
        }
      }

      const mySeq = ++signInSeq
      activeSignInOwned = true
      activeSignInOrigin = captureOrigin()
      ownAttemptId = null

      setState(prev => ({
        ...prev,
        accountPhase: 'waiting',
        accountError: null,
        accountAuthorizeUrl: null,
        accountAttemptId: null,
      }))

      const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1'
      try {
        const res = await remoteAccount.startSignIn(metadata, origin, isDesktop ? 'desktop' : 'web')
        const returnedAttemptId = res.ok ? (res.value.attempt?.id ?? null) : null
        if (disposed || mySeq <= cancelledSignInSeq || mySeq !== signInSeq) {
          closePopup()
          if (returnedAttemptId) {
            void remoteAccount.cancelSignIn?.(returnedAttemptId).catch(() => {})
          }
          return
        }
        // A live account event can finish before the startSignIn RPC returns.
        // A stale waiting response must not reopen the attempt or activate twice.
        if (!activeSignInOwned) return
        if (!res.ok) {
          closePopup()
          activeSignInOwned = false
          activeSignInOrigin = undefined
          setState(prev => ({
            ...prev,
            accountPhase: 'failed',
            accountError: res.error?.message ?? 'failed',
          }))
          return
        }
        ownAttemptId = returnedAttemptId
        syncFromAccountView(res.value, false)
        const latest = deps.getAccountUi?.()?.getSnapshot?.()
        // Only merge live accountUi snapshot when it matches this new attempt (ignore stale failures from prior attempts).
        if (
          latest?.view &&
          (latest.view.status === 'credential-stored' ||
            (returnedAttemptId !== null && latest.view.attempt?.id === returnedAttemptId))
        ) {
          syncFromAccountView(latest.view, Boolean(latest.failed || latest.loginFailed))
        }
      } catch (err) {
        if (disposed || mySeq <= cancelledSignInSeq || mySeq !== signInSeq) {
          closePopup()
          return
        }
        closePopup()
        activeSignInOwned = false
        activeSignInOrigin = undefined
        setState(prev => ({
          ...prev,
          accountPhase: 'failed',
          accountError: err instanceof Error ? err.message : String(err),
        }))
      }
    },

    async cancelDeepSeekSignIn() {
      cancelledSignInSeq = signInSeq
      const attemptId = state.accountAttemptId ?? ownAttemptId
      closePopup()
      ownAttemptId = null
      activeSignInOwned = false
      activeSignInOrigin = undefined
      setState(prev => ({
        ...prev,
        accountPhase: 'idle',
        accountAuthorizeUrl: null,
        accountAttemptId: null,
        accountError: null,
      }))
      if (attemptId) {
        try {
          await deps.getRemoteAccount?.()?.cancelSignIn?.(attemptId)
        } catch {
          // Best-effort cancellation
        }
      }
    },

    async configureApiKey(providerId, apiKey) {
      const trimmed = apiKey.trim()
      if (!trimmed) {
        return { ok: false, errorCode: 'empty' }
      }
      const spec = QUICK_MODEL_PROVIDERS.find(p => p.id === providerId)
      if (!spec) {
        return { ok: false, errorCode: 'error', errorMessage: `Unknown provider "${providerId}"` }
      }
      const origin = captureOrigin()

      try {
        // Ensure the models snapshot is loaded so `setApiKey` finds the target row and binds `apiKeyEnv`.
        if (deps.modelsAdapter.state.getSnapshot().providers.length === 0) {
          await deps.modelsAdapter.load()
          if (disposed) return { ok: false, errorCode: 'error', errorMessage: 'disposed' }
        }
        const row = deps.modelsAdapter.state
          .getSnapshot()
          .providers.find(p => p.provider === providerId)
        const keyRef = row?.apiKeyEnv || row?.derivedKeyRef || spec.defaultKeyRef

        await deps.modelsAdapter.setApiKey(keyRef, trimmed, providerId)
        if (disposed) return { ok: false, errorCode: 'error', errorMessage: 'disposed' }

        // UX-7.4 P1-01: First-time built-in `llm-pi-ai` setup intentionally starts in `curated`
        // mode with 0 models on the Settings page. In quick onboarding, explicitly discover the
        // built-in catalog, select a single preferred model, and persist it before activation so
        // onboarding completes smoothly without flooding 400+ models into the user's picker.
        if (spec.settingsNs === 'llm-pi-ai') {
          const postSnap = deps.modelsAdapter.state.getSnapshot()
          const postRow = postSnap.providers.find(p => p.provider === providerId)
          const hasProviderCatalogModels = postSnap.catalogGroups.some(
            g => g.id === providerId && g.models.length > 0,
          )
          if (!hasProviderCatalogModels && (!postRow || postRow.models.length === 0)) {
            try {
              const startBaseURL = (postRow?.baseURL ?? '').trim()
              const startApi = (postRow?.api ?? '').trim()
              const discovered = await deps.modelsAdapter.discoverModels(spec.settingsNs, {
                provider: providerId,
                ...(postRow?.baseURL ? { baseURL: postRow.baseURL } : {}),
                ...(postRow?.api ? { api: postRow.api } : {}),
                apiKey: trimmed,
              })
              if (disposed) return { ok: false, errorCode: 'error', errorMessage: 'disposed' }
              // P2-01 (Round 4): Re-check endpoint & protocol after async discovery so a
              // cross-window relay change during discovery never writes stale endpoint models.
              const latestRow = deps.modelsAdapter.state
                .getSnapshot()
                .providers.find(p => p.provider === providerId)
              const endpointStillMatches =
                !latestRow ||
                ((latestRow.baseURL ?? '').trim() === startBaseURL &&
                  (latestRow.api ?? '').trim() === startApi)
              if (endpointStillMatches && Array.isArray(discovered) && discovered.length > 0) {
                const picked = pickPreferredCatalogModel(
                  [
                    {
                      id: providerId,
                      name: providerId,
                      models: discovered.map(item => ({
                        id: item.id,
                        name: item.name ?? item.id,
                      })),
                    },
                  ],
                  providerId,
                  true,
                )
                const matched = picked
                  ? discovered.find(item => item.id === picked.model) ?? discovered[0]
                  : discovered[0]
                if (matched) {
                  const chosenEntry: SettingsProviderModelEntry = {
                    id: matched.id,
                    ...(matched.name ? { name: matched.name } : {}),
                    ...(matched.reasoning !== undefined ? { reasoning: matched.reasoning } : {}),
                    ...(matched.contextWindow !== undefined
                      ? { contextWindow: matched.contextWindow }
                      : {}),
                    ...(matched.maxTokens !== undefined ? { maxTokens: matched.maxTokens } : {}),
                  }
                  await deps.modelsAdapter.saveProviderConfig(providerId, {
                    modelSelectionMode: 'curated',
                    models: [chosenEntry],
                  })
                  if (disposed) return { ok: false, errorCode: 'error', errorMessage: 'disposed' }
                }
              }
            } catch {
              // Fall through to activatePreferredModel which reports `no-models` cleanly
            }
          }
        }

        const activated = await activatePreferredModel(providerId, origin, true)
        if (!activated) {
          return { ok: false, errorCode: 'no-models' }
        }
        return { ok: true }
      } catch (err) {
        return {
          ok: false,
          errorCode: 'error',
          errorMessage: err instanceof Error ? err.message : String(err),
        }
      }
    },

    async detectAndEnableOllama(rawBaseUrl?: string) {
      const endpoint = normalizeOllamaBaseUrl(rawBaseUrl)
      const origin = captureOrigin()
      try {
        const discovered = await deps.modelsAdapter.discoverModels('llm-pi-ai', {
          provider: 'ollama',
          baseURL: endpoint,
          api: 'openai-completions',
        })
        if (disposed) {
          return { ok: false, endpoint, errorCode: 'failed', errorMessage: 'disposed' }
        }
        if (!Array.isArray(discovered) || discovered.length === 0) {
          return { ok: false, endpoint, errorCode: 'not-found' }
        }

        const models: SettingsProviderModelEntry[] = discovered.map(item => ({
          id: item.id,
          ...(item.name ? { name: item.name } : {}),
          ...(item.reasoning !== undefined ? { reasoning: item.reasoning } : {}),
          ...(item.contextWindow !== undefined ? { contextWindow: item.contextWindow } : {}),
          ...(item.maxTokens !== undefined ? { maxTokens: item.maxTokens } : {}),
        }))

        if (deps.modelsAdapter.state.getSnapshot().providers.length === 0) {
          await deps.modelsAdapter.load()
          if (disposed) {
            return { ok: false, endpoint, errorCode: 'failed', errorMessage: 'disposed' }
          }
        }
        const existingOllama = deps.modelsAdapter.state
          .getSnapshot()
          .providers.find(p => p.provider.toLowerCase() === 'ollama')
        const targetProviderId = existingOllama?.provider ?? 'ollama'

        if (existingOllama) {
          await deps.modelsAdapter.saveProviderConfig(existingOllama.provider, {
            baseURL: endpoint,
            api: 'openai-completions',
            allowUnauthenticated: true,
            models,
          })
        } else {
          await deps.modelsAdapter.addCustomProvider('ollama', {
            baseURL: endpoint,
            api: 'openai-completions',
            allowUnauthenticated: true,
            models,
          })
        }
        if (disposed) {
          return { ok: false, endpoint, errorCode: 'failed', errorMessage: 'disposed' }
        }

        const activated = await activatePreferredModel(targetProviderId, origin, true)
        if (!activated) {
          return { ok: false, endpoint, errorCode: 'not-found' }
        }
        return { ok: true, endpoint, modelCount: models.length }
      } catch (err) {
        return {
          ok: false,
          endpoint,
          errorCode: 'failed',
          errorMessage: err instanceof Error ? err.message : String(err),
        }
      }
    },

    openFullModelSettings() {
      setState(prev =>
        prev.presentation === 'collapsed' ? prev : { ...prev, presentation: 'collapsed' },
      )
      deps.openModelSettings?.()
    },

    dispose() {
      if (disposed) return
      disposed = true
      cancelledSignInSeq = signInSeq
      activeSignInOwned = false
      activeSignInOrigin = undefined
      clearPendingTimers()
      closePopup()
      unsubModels()
      unsubAccount?.()
      unsubRemote?.()
      listeners.clear()
    },
  }
}
