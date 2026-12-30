import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  assertServiceable,
  Config as LlmPiConfig,
  discoverModels as llmPiDiscoverModels,
  PiCatalogRegistry,
  resolveProfiles,
} from '../../llm-pi/src/index.js'
import { createShellTranslator } from '../src/client/i18n.js'
import { ApsisLeftRail } from '../src/client/navigation/index.js'
import {
  ApsisModelOnboardingCard,
  createApsisOnboardingController,
  DEFAULT_OLLAMA_BASE_URL,
  deriveHasUsableModel,
  normalizeOllamaBaseUrl,
  pickPreferredCatalogModel,
  QUICK_MODEL_PROVIDERS,
  type OnboardingAccountSnapshotLike,
  type QuickModelProviderId,
} from '../src/client/onboarding/index.js'
import { prefillFirstChat } from '../src/client/onboarding/FirstChatStarters.js'
import { ApsisModelEffortPicker } from '../src/client/prism/ApsisModelEffortPicker.js'
import {
  createAppearanceStore,
  createLiveSettingsAdapter,
  type LiveSettingsContextLike,
} from '../src/client/settings/index.js'
import type {
  ApsisSettingsAdapter,
  SettingsModelCatalogGroup,
  SettingsModelsState,
  SettingsProviderRow,
} from '../src/client/settings/types.js'
import type { HostObservable } from '../src/client/shell/layout-store.js'

const tZh = createShellTranslator('zh')
const tEn = createShellTranslator('en')

function createMutableStore<T>(initial: T): HostObservable<T> & { set(next: T): void } {
  let current = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next: T) {
      current = next
      for (const fn of [...listeners]) fn()
    },
  }
}

function makeModelsState(overrides: Partial<SettingsModelsState> = {}): SettingsModelsState {
  return {
    status: 'ready',
    writable: true,
    error: null,
    credentialError: null,
    providers: [],
    catalogGroups: [],
    auxiliarySlots: {
      writable: true,
      auxiliary: { slotId: 'auxiliary', configured: null, effective: null },
      organizer: { slotId: 'organizer', configured: null, effective: null },
      judge: { slotId: 'judge', configured: null, effective: null },
    },
    protocolChoices: ['openai-completions'],
    ...overrides,
  }
}

function makeProviderRow(overrides: Partial<SettingsProviderRow>): SettingsProviderRow {
  return {
    provider: 'openai',
    displayName: 'OpenAI',
    settingsNs: 'llm-pi-ai',
    settingsPath: ['providers', 'openai'],
    active: false,
    configured: false,
    removable: false,
    editable: true,
    derivedKeyRef: 'OPENAI_API_KEY',
    keyConfigured: false,
    keyWritable: true,
    models: [],
    ...overrides,
  }
}

function createFakeModelsAdapter(initial: SettingsModelsState) {
  const store = createMutableStore(initial)
  const load = vi.fn(async () => {})
  const setApiKey = vi.fn(async () => {})
  const saveProviderConfig = vi.fn(async () => {})
  const addCustomProvider = vi.fn(async () => {})
  const removeProviderConfig = vi.fn(async () => {})
  const unsetApiKey = vi.fn(async () => {})
  const discoverModels = vi.fn(async () => [] as { readonly id: string; readonly name?: string }[])
  const setAuxiliarySlot = vi.fn(async () => {})

  const adapter: ApsisSettingsAdapter['models'] = {
    state: store,
    load,
    saveProviderConfig,
    addCustomProvider,
    removeProviderConfig,
    setApiKey,
    unsetApiKey,
    discoverModels,
    setAuxiliarySlot,
  }

  return {
    adapter,
    store,
    spies: {
      load,
      setApiKey,
      saveProviderConfig,
      addCustomProvider,
      discoverModels,
    },
  }
}

describe('UX-1 Zero-Model Onboarding Controller & UI Contracts', () => {
  it('exposes the 5 curated quick providers (DeepSeek, OpenAI, Anthropic, Gemini, OpenRouter)', () => {
    expect(QUICK_MODEL_PROVIDERS.map(p => p.id)).toEqual([
      'deepseek-official',
      'openai',
      'anthropic',
      'google',
      'openrouter',
    ])
  })

  it('normalizes Ollama endpoint URLs cleanly', () => {
    expect(normalizeOllamaBaseUrl()).toBe(DEFAULT_OLLAMA_BASE_URL)
    expect(normalizeOllamaBaseUrl('127.0.0.1:11434')).toBe('http://127.0.0.1:11434/v1')
    expect(normalizeOllamaBaseUrl('http://localhost:11434/')).toBe('http://localhost:11434/v1')
    expect(normalizeOllamaBaseUrl('http://127.0.0.1:11434/v1/')).toBe('http://127.0.0.1:11434/v1')
  })

  it('derives usable model readiness strictly from ready catalogGroups and picks preferred models', () => {
    expect(deriveHasUsableModel(makeModelsState({ status: 'loading' }))).toBe(false)
    expect(deriveHasUsableModel(makeModelsState({ catalogGroups: [] }))).toBe(false)
    const groups: SettingsModelCatalogGroup[] = [
      {
        id: 'openai',
        name: 'OpenAI',
        models: [
          { id: 'gpt-4o-mini', name: 'GPT-4o mini' },
          { id: 'gpt-4.1', name: 'GPT-4.1' },
        ],
      },
    ]
    expect(deriveHasUsableModel(makeModelsState({ catalogGroups: groups }))).toBe(true)
    expect(pickPreferredCatalogModel(groups, 'openai')).toEqual({
      provider: 'openai',
      model: 'gpt-4.1',
    })
  })

  it('shows card at 0 models, supports collapse/reopen, disappears on model ready, and re-opens when all models are deleted', async () => {
    const fake = createFakeModelsAdapter(makeModelsState({ catalogGroups: [] }))
    const controller = createApsisOnboardingController({
      modelsAdapter: fake.adapter,
      pollCatalogDelayMs: 0,
    })

    // Initially needs model and opens card
    expect(controller.store.getSnapshot().needsModel).toBe(true)
    expect(controller.store.getSnapshot().presentation).toBe('open')

    // Collapsing switches to docked rail mode
    controller.collapse()
    expect(controller.store.getSnapshot().presentation).toBe('collapsed')

    // Requesting setup from collapsed reopens smoothly without stacking an attention pulse on top of expand flight
    const seqBefore = controller.store.getSnapshot().attentionPulseSeq
    controller.requestSetup()
    expect(controller.store.getSnapshot().presentation).toBe('open')
    expect(controller.store.getSnapshot().attentionPulseSeq).toBe(seqBefore)

    // Requesting setup while already open triggers the warm rim attention pulse
    controller.requestSetup()
    expect(controller.store.getSnapshot().attentionPulseSeq).toBe(seqBefore + 1)

    // Configuring any usable model hides BOTH card and left-rail entry completely
    fake.store.set(
      makeModelsState({
        catalogGroups: [
          {
            id: 'openai',
            name: 'OpenAI',
            models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
          },
        ],
      }),
    )
    expect(controller.store.getSnapshot().hasUsableModel).toBe(true)
    expect(controller.store.getSnapshot().needsModel).toBe(false)

    // Even if it had been collapsed before, deleting all models automatically pops the card open again
    controller.collapse()
    fake.store.set(makeModelsState({ catalogGroups: [] }))
    expect(controller.store.getSnapshot().hasUsableModel).toBe(false)
    expect(controller.store.getSnapshot().needsModel).toBe(true)
    expect(controller.store.getSnapshot().presentation).toBe('open')

    controller.dispose()
  })

  it.each([
    ['first', true],
    ['history', false],
    ['known model', false],
    ['hidden card', false],
    ['failed selection', false],
    ['unavailable history', false],
    ['left during selection', false],
  ] as const)('only grants starters to a confirmed first connection (%s)', async (scenario, expected) => {
    let current = 'original'
    const group = { id: 'ollama', name: 'Ollama', models: [{ id: 'local', name: 'local' }] }
    const ready = makeModelsState({ catalogGroups: [group] })
    const fake = createFakeModelsAdapter(scenario === 'known model' ? ready : makeModelsState())
    fake.spies.discoverModels.mockResolvedValue(group.models)
    fake.spies.addCustomProvider.mockImplementation(async () => { fake.store.set(ready) })
    const startFirstChat = vi.fn(async () => {
      if (scenario === 'unavailable history') throw new Error('offline')
      return scenario !== 'history'
    })
    const controller = createApsisOnboardingController({
      modelsAdapter: fake.adapter,
      getActiveSessionId: () => current,
      startFirstChat,
      getModelDirectory: () => ({
        store: createMutableStore({ current: null, groups: [group], status: 'ready' }),
        load: async () => {},
        select: async () => {
          if (scenario === 'left during selection') current = 'other'
          return { ok: scenario !== 'failed selection' }
        },
      }),
      pollCatalogDelayMs: 0,
    })
    if (scenario === 'hidden card') controller.collapse()
    if (scenario === 'known model') fake.store.set(makeModelsState())
    const result = await controller.detectAndEnableOllama()
    expect(result.ok).toBe(scenario !== 'failed selection')
    expect(startFirstChat).toHaveBeenCalledTimes(
      ['first', 'history', 'unavailable history'].includes(scenario) ? 1 : 0,
    )
    const first = () => controller.store.getSnapshot().firstChatSessionId
    expect(first()).toBe(expected ? 'original' : undefined)
    controller.dismissFirstChat('other')
    expect(first()).toBe(expected ? 'original' : undefined)
    controller.dismissFirstChat('original')
    expect(first()).toBeUndefined()
    if (expected) {
      fake.store.set(makeModelsState())
      await controller.detectAndEnableOllama()
      expect(startFirstChat).toHaveBeenCalledTimes(1)
      expect(first()).toBeUndefined()
    }
    controller.dispose()
  })

  it('focuses and inserts an editable draft without submitting or replacing another draft', () => {
    const span = { start: 0, end: 0, draftRev: 17 }
    const editor = { focus: vi.fn() }
    const actions = {
      captureInsertion: vi.fn(() => span),
      insertText: vi.fn(() => true),
      submit: vi.fn(),
    }
    const question = tZh('onboarding.starters.intro')
    expect(prefillFirstChat(question, actions, editor)).toBe(true)
    expect(actions.insertText).toHaveBeenCalledWith(question, span)
    expect(editor.focus).toHaveBeenCalledOnce()
    actions.captureInsertion.mockReturnValue({ ...span, end: 3 })
    expect(prefillFirstChat(question, actions, editor)).toBe(false)
    expect(actions.insertText).toHaveBeenCalledOnce()
    expect(actions.submit).not.toHaveBeenCalled()
  })

  it('saves API key, activates preferred model on active session, and hides onboarding', async () => {
    const fake = createFakeModelsAdapter(
      makeModelsState({
        providers: [makeProviderRow({ provider: 'openai', derivedKeyRef: 'OPENAI_API_KEY' })],
        catalogGroups: [],
      }),
    )
    fake.spies.setApiKey.mockImplementationOnce(async () => {
      fake.store.set(
        makeModelsState({
          providers: [
            makeProviderRow({ provider: 'openai', active: true, configured: true, keyConfigured: true }),
          ],
          catalogGroups: [
            {
              id: 'openai',
              name: 'OpenAI',
              models: [
                { id: 'gpt-3.5-turbo', name: 'GPT-3.5' },
                { id: 'gpt-5', name: 'GPT-5' },
              ],
            },
          ],
        }),
      )
    })

    const selectMock = vi.fn(async () => ({ ok: true }))
    const loadDirMock = vi.fn(async () => {})
    const controller = createApsisOnboardingController({
      modelsAdapter: fake.adapter,
      getActiveSessionId: () => 's_blank_1',
      getModelDirectory: () => ({
        store: createMutableStore({ current: null, groups: [], status: 'ready' }),
        load: loadDirMock,
        select: selectMock,
      }),
      pollCatalogDelayMs: 0,
    })

    const emptyRes = await controller.configureApiKey('openai', '   ')
    expect(emptyRes).toEqual({ ok: false, errorCode: 'empty' })

    const okRes = await controller.configureApiKey('openai', 'sk-test-12345')
    expect(okRes).toEqual({ ok: true })
    expect(fake.spies.setApiKey).toHaveBeenCalledWith('OPENAI_API_KEY', 'sk-test-12345', 'openai')
    expect(selectMock).toHaveBeenCalledWith({ provider: 'openai', model: 'gpt-5' })
    expect(controller.store.getSnapshot().needsModel).toBe(false)

    controller.dispose()
  })

  it('auto-detects local Ollama models, registers keyless provider, and selects discovered model', async () => {
    const fake = createFakeModelsAdapter(makeModelsState({ providers: [], catalogGroups: [] }))
    fake.spies.discoverModels.mockResolvedValueOnce([
      { id: 'qwen3:8b', name: 'Qwen 3 8B', maxTokens: 2048 },
      { id: 'llama3.2:latest', name: 'Llama 3.2' },
    ])
    fake.spies.addCustomProvider.mockImplementationOnce(async () => {
      fake.store.set(
        makeModelsState({
          catalogGroups: [
            {
              id: 'ollama',
              name: 'ollama',
              models: [{ id: 'qwen3:8b', name: 'Qwen 3 8B' }],
            },
          ],
        }),
      )
    })

    const selectMock = vi.fn(async () => ({ ok: true }))
    const controller = createApsisOnboardingController({
      modelsAdapter: fake.adapter,
      getActiveSessionId: () => 's_home',
      getModelDirectory: () => ({
        store: createMutableStore({ current: null, groups: [], status: 'ready' }),
        load: vi.fn(async () => {}),
        select: selectMock,
      }),
      pollCatalogDelayMs: 0,
    })

    const res = await controller.detectAndEnableOllama('127.0.0.1:11434')
    expect(res).toEqual({ ok: true, endpoint: 'http://127.0.0.1:11434/v1', modelCount: 2 })
    expect(fake.spies.discoverModels).toHaveBeenCalledWith('llm-pi-ai', {
      provider: 'ollama',
      baseURL: 'http://127.0.0.1:11434/v1',
      api: 'openai-completions',
    })
    expect(fake.spies.addCustomProvider).toHaveBeenCalledWith('ollama', {
      baseURL: 'http://127.0.0.1:11434/v1',
      api: 'openai-completions',
      allowUnauthenticated: true,
      models: [
        { id: 'qwen3:8b', name: 'Qwen 3 8B', maxTokens: 2048 },
        { id: 'llama3.2:latest', name: 'Llama 3.2' },
      ],
    })
    expect(selectMock).toHaveBeenCalledWith({ provider: 'ollama', model: 'qwen3:8b' })

    // When Ollama returns 0 models, report clean not-found result
    fake.spies.discoverModels.mockResolvedValueOnce([])
    const noneRes = await controller.detectAndEnableOllama()
    expect(noneRes).toEqual({
      ok: false,
      endpoint: DEFAULT_OLLAMA_BASE_URL,
      errorCode: 'not-found',
    })

    controller.dispose()
  })

  it('grants first chat once for our own account sign-in even if the catalog becomes ready first', async () => {
    const fake = createFakeModelsAdapter(makeModelsState())
    let notify: ((snap: OnboardingAccountSnapshotLike) => void) | undefined
    const group = { id: 'deepseek-account', name: 'DeepSeek', models: [{ id: 'flash', name: 'Flash' }] }
    const select = vi.fn(async () => ({ ok: true }))
    const startFirstChat = vi.fn(async () => true)
    const controller = createApsisOnboardingController({
      modelsAdapter: fake.adapter,
      isDesktopShell: () => true,
      getActiveSessionId: () => 'welcome',
      startFirstChat,
      getRemoteAccount: () => ({
        startSignIn: async () => ({
          ok: true, value: { status: 'signed-out', attempt: { id: 'ours', phase: 'waiting-browser' } },
        }),
      }),
      subscribeAccountChange(listener) {
        notify = listener
        return () => { notify = undefined }
      },
      getRemoteModels: () => ({ catalog: async () => ({ ok: true, value: { groups: [group] } }) }),
      getModelDirectory: () => ({
        store: createMutableStore({ current: null, groups: [group], status: 'ready' }),
        load: async () => {},
        select,
      }),
      pollCatalogDelayMs: 0,
    })
    await controller.startDeepSeekSignIn()
    notify?.({ view: { status: 'credential-stored', attempt: { id: 'older', phase: 'committing' } } })
    expect(controller.store.getSnapshot().accountPhase).toBe('waiting')
    fake.store.set(makeModelsState({ catalogGroups: [group] }))
    notify?.({ view: { status: 'credential-stored' } })
    notify?.({ view: { status: 'credential-stored' } })
    await vi.waitFor(() => expect(controller.store.getSnapshot().firstChatSessionId).toBe('welcome'))
    expect(select).toHaveBeenCalledOnce()
    expect(startFirstChat).toHaveBeenCalledOnce()
    fake.store.set(makeModelsState())
    expect(controller.store.getSnapshot().firstChatSessionId).toBeUndefined()
    controller.dispose()
  })

  it('handles DeepSeek account desktop OAuth start, cancel, and credential-stored default model init', async () => {
    const fake = createFakeModelsAdapter(makeModelsState({ catalogGroups: [] }))
    let accountListener: ((snap: OnboardingAccountSnapshotLike) => void) | undefined
    const startSignIn = vi.fn(async () => ({
      ok: true as const,
      value: {
        status: 'signed-out',
        attempt: {
          id: 'att-1',
          phase: 'waiting-browser',
          authorizeUrl: 'https://platform.deepseek.com/authorize?token=abc',
        },
      },
    }))
    const cancelSignIn = vi.fn(async () => ({ ok: true as const }))
    const initializeDefaultModel = vi.fn(async () => ({ ok: true as const }))

    const controller = createApsisOnboardingController({
      modelsAdapter: fake.adapter,
      isDesktopShell: () => true,
      getRemoteAccount: () => ({ startSignIn, cancelSignIn }),
      getRemoteModels: () => ({ initializeDefaultModel }),
      subscribeAccountChange: fn => {
        accountListener = fn
        return () => {
          accountListener = undefined
        }
      },
      pollCatalogDelayMs: 0,
    })

    expect(controller.store.getSnapshot().accountAvailable).toBe(true)
    await controller.startDeepSeekSignIn()
    expect(startSignIn).toHaveBeenCalledWith(expect.anything(), expect.any(String), 'desktop')
    expect(controller.store.getSnapshot().accountPhase).toBe('waiting')
    expect(controller.store.getSnapshot().accountAuthorizeUrl).toContain('platform.deepseek.com')

    await controller.cancelDeepSeekSignIn()
    expect(cancelSignIn).toHaveBeenCalledWith('att-1')
    expect(controller.store.getSnapshot().accountPhase).toBe('idle')

    // Unsolicited credential-stored snapshot (not initiated by onboarding) must NOT hijack model defaults (#3)
    accountListener?.({ view: { status: 'credential-stored' } })
    await Promise.resolve()
    expect(initializeDefaultModel).not.toHaveBeenCalled()

    // Now start a fresh onboarding sign-in and let it succeed -> initializes default model once
    await controller.startDeepSeekSignIn()
    accountListener?.({ view: { status: 'credential-stored' } })
    await Promise.resolve()
    expect(initializeDefaultModel).toHaveBeenCalledTimes(1)

    controller.dispose()
  })

  it('renders onboarding card, left-rail setup dock, and unconfigured model picker cleanly in zh and en', () => {
    const fake = createFakeModelsAdapter(makeModelsState({ catalogGroups: [] }))
    const controller = createApsisOnboardingController({
      modelsAdapter: fake.adapter,
      getRemoteAccount: () => ({ startSignIn: vi.fn() }),
      pollCatalogDelayMs: 0,
    })

    const cardHtmlZh = renderToStaticMarkup(
      createElement(ApsisModelOnboardingCard, { controller, t: tZh }),
    )
    expect(cardHtmlZh).toContain('data-apsis-model-onboarding="true"')
    expect(cardHtmlZh).toContain(tZh('onboarding.title'))
    expect(cardHtmlZh).toContain(tZh('onboarding.deepseek.signIn'))
    expect(cardHtmlZh).toContain('新手推荐')
    expect(cardHtmlZh).toContain('deepseek HARNESS')
    expect(cardHtmlZh).toContain('aria-expanded="false"')
    expect(cardHtmlZh).toContain('hidden=""')
    expect(cardHtmlZh).toContain('href="https://apsis.dangolab.com/docs/getting-started/first-model/"')
    const cardHtmlEn = renderToStaticMarkup(
      createElement(ApsisModelOnboardingCard, { controller, t: tEn }),
    )
    expect(cardHtmlEn).toContain('Recommended')
    expect(cardHtmlEn).toContain('Have an API key or local model? Show options')
    expect(cardHtmlEn).toContain('href="https://apsis.dangolab.com/en/docs/getting-started/first-model/"')
    expect(cardHtmlZh).toContain('OpenRouter')
    expect(cardHtmlZh).toContain('Gemini')
    expect(cardHtmlZh).toContain('Anthropic')

    // Suppressed when Settings/Memory/Atlas page is active
    const suppressedHtml = renderToStaticMarkup(
      createElement(ApsisModelOnboardingCard, {
        controller,
        suppressedByPosture: true,
        t: tZh,
      }),
    )
    expect(suppressedHtml).toBe('')

    // Left rail shows setup-model button only while needsModel is true
    const railWithSetup = renderToStaticMarkup(
      createElement(ApsisLeftRail, {
        activeId: 'home',
        characters: [],
        showModelSetup: true,
        modelSetupOpen: false,
        t: tZh,
      }),
    )
    expect(railWithSetup).toContain('data-apsis-rail-id="setup-model"')

    const railWithoutSetup = renderToStaticMarkup(
      createElement(ApsisLeftRail, {
        activeId: 'home',
        characters: [],
        showModelSetup: false,
        t: tZh,
      }),
    )
    expect(railWithoutSetup).not.toContain('data-apsis-rail-id="setup-model"')

    // Model picker replaces stale `deepseek-flash` with `配置模型` / `Set up model` when unconfigured
    const pickerHtmlZh = renderToStaticMarkup(
      createElement(ApsisModelEffortPicker, {
        groups: [],
        current: { provider: 'deepseek-official', model: 'deepseek-flash' },
        needsModelSetup: true,
        onRequestModelSetup: vi.fn(),
        t: tZh,
      }),
    )
    expect(pickerHtmlZh).toContain('data-apsis-model-unconfigured="true"')
    expect(pickerHtmlZh).toContain(tZh('onboarding.picker.setup'))
    expect(pickerHtmlZh).not.toContain('deepseek-flash')

    const pickerHtmlEn = renderToStaticMarkup(
      createElement(ApsisModelEffortPicker, {
        groups: [],
        current: { provider: 'deepseek-official', model: 'deepseek-flash' },
        needsModelSetup: true,
        onRequestModelSetup: vi.fn(),
        t: tEn,
      }),
    )
    expect(pickerHtmlEn).toContain(tEn('onboarding.picker.setup'))

    controller.dispose()
  })

  it('keeps API key and Ollama visible when account sign-in is unavailable', () => {
    const fake = createFakeModelsAdapter(makeModelsState({ catalogGroups: [] }))
    const controller = createApsisOnboardingController({ modelsAdapter: fake.adapter })
    const html = renderToStaticMarkup(createElement(ApsisModelOnboardingCard, { controller, t: tZh }))
    expect(html).not.toContain('data-apsis-onboarding-options')
    expect(html).not.toContain(' hidden=')
    expect(html).toContain('data-apsis-onboarding-tab="apiKey"')
    expect(html).toContain('data-apsis-onboarding-tab="ollama"')
    expect(html).toContain('什么是 API Key？')
    controller.dispose()
  })

  it('never flashes onboarding when live directory reports usable models or remote.models is not ready yet', () => {
    const { adapter } = createFakeModelsAdapter(
      makeModelsState({
        status: 'ready',
        writable: true,
        providers: [makeProviderRow({ provider: 'deepseek-official', active: true, keyConfigured: false })],
        catalogGroups: [],
      }),
    )
    let modelsReady = false
    const controller = createApsisOnboardingController({
      modelsAdapter: adapter,
      getRemoteModels: () =>
        modelsReady
          ? {
              catalog: async () => ({ ok: true, value: { groups: [] } }),
            }
          : undefined,
    })

    // While remote.models is not injected yet and directory has not reported, stay loading (no false card)
    expect(controller.store.getSnapshot().status).toBe('loading')
    expect(controller.store.getSnapshot().needsModel).toBe(false)

    // Live model directory reports usable models (e.g. dev DeepSeek-V4.1-Flash) -> immediately ready & hidden
    controller.reportDirectoryModels?.(true)
    expect(controller.store.getSnapshot().status).toBe('ready')
    expect(controller.store.getSnapshot().hasUsableModel).toBe(true)
    expect(controller.store.getSnapshot().needsModel).toBe(false)

    // If all models are later removed (directory reports false and catalog is empty), reopen automatically
    modelsReady = true
    controller.reportDirectoryModels?.(false)
    expect(controller.store.getSnapshot().hasUsableModel).toBe(false)
    expect(controller.store.getSnapshot().needsModel).toBe(true)
    expect(controller.store.getSnapshot().presentation).toBe('open')

    controller.dispose()
  })

  it('guards async session switching, disposal writes, strict target provider checks, and OAuth cancel-before-resolve races', async () => {
    // 1. Dispose while Ollama discovery is pending -> must NOT call addCustomProvider (#6)
    const fake1 = createFakeModelsAdapter(makeModelsState({ providers: [], catalogGroups: [] }))
    let resolveDiscover!: (models: readonly { readonly id: string }[]) => void
    fake1.spies.discoverModels.mockImplementationOnce(
      () =>
        new Promise(r => {
          resolveDiscover = r
        }),
    )
    const c1 = createApsisOnboardingController({ modelsAdapter: fake1.adapter, pollCatalogDelayMs: 0 })
    const ollamaPromise = c1.detectAndEnableOllama('http://127.0.0.1:11434/v1')
    c1.dispose()
    resolveDiscover([{ id: 'qwen3:8b' }])
    const disposedOllamaRes = await ollamaPromise
    expect(disposedOllamaRes.ok).toBe(false)
    expect(fake1.spies.addCustomProvider).not.toHaveBeenCalled()

    // 2. Switching sessions mid-activation must NOT mutate the newly opened session B (#6),
    //    and failing dir.select must not falsely report success (#11)
    let activeSid = 'session-A'
    const selectA = vi.fn(async () => ({ ok: false }))
    const selectB = vi.fn(async () => ({ ok: true }))
    const fake2 = createFakeModelsAdapter(
      makeModelsState({
        providers: [makeProviderRow({ provider: 'openai', derivedKeyRef: 'OPENAI_API_KEY' })],
        catalogGroups: [],
      }),
    )
    fake2.spies.setApiKey.mockImplementationOnce(async () => {
      activeSid = 'session-B'
      fake2.store.set(
        makeModelsState({
          catalogGroups: [{ id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-5', name: 'GPT-5' }] }],
        }),
      )
    })
    const c2 = createApsisOnboardingController({
      modelsAdapter: fake2.adapter,
      getActiveSessionId: () => activeSid,
      getModelDirectory: sid => ({
        store: createMutableStore({ current: null, groups: [], status: 'ready' }),
        load: vi.fn(async () => {}),
        select: sid === 'session-A' ? selectA : selectB,
      }),
      pollCatalogDelayMs: 0,
    })
    const switchedRes = await c2.configureApiKey('openai', 'sk-switch')
    expect(switchedRes).toEqual({ ok: true })
    expect(selectB).not.toHaveBeenCalled()
    expect(selectA).not.toHaveBeenCalled()

    // When session stays on session-A and dir.select returns ok: false, report failure (#11)
    activeSid = 'session-A'
    const failedSelectRes = await c2.configureApiKey('openai', 'sk-fail-select')
    expect(failedSelectRes.ok).toBe(false)
    expect(selectA).toHaveBeenCalledTimes(1)
    c2.dispose()

    // 3. Cancel before startSignIn resolves -> late response cancels server attempt and stays idle (#12)
    let resolveStart!: (res: { ok: true; value: { status: string; attempt: { id: string; phase: string } } }) => void
    const cancelSignIn = vi.fn(async () => ({ ok: true as const }))
    const c3 = createApsisOnboardingController({
      modelsAdapter: createFakeModelsAdapter(makeModelsState({ catalogGroups: [] })).adapter,
      isDesktopShell: () => true,
      getRemoteAccount: () => ({
        startSignIn: () =>
          new Promise(r => {
            resolveStart = r
          }),
        cancelSignIn,
      }),
      pollCatalogDelayMs: 0,
    })
    const startPromise = c3.startDeepSeekSignIn()
    await c3.cancelDeepSeekSignIn()
    resolveStart({ ok: true, value: { status: 'signed-out', attempt: { id: 'late-att', phase: 'waiting-browser' } } })
    await startPromise
    expect(c3.store.getSnapshot().accountPhase).toBe('idle')
    expect(cancelSignIn).toHaveBeenCalledWith('late-att')
    c3.dispose()
  })

  it('(#119 P1-01) end-to-end onboarding with real LiveSettingsAdapter + real llm-pi Config()/assertServiceable()/resolveProfiles() activates 1 preferred model for OpenAI, Anthropic, Google, and OpenRouter', async () => {
    const registry = new PiCatalogRegistry()
    const targetProviders: readonly QuickModelProviderId[] = [
      'openai',
      'anthropic',
      'google',
      'openrouter',
    ]

    for (const providerId of targetProviders) {
      let revision = 1
      let rawPiProviders: Record<string, Record<string, unknown>> = {}
      const storedCredentials = new Map<string, string>()

      const applyOps = (
        ops: readonly { readonly op: 'set' | 'unset'; readonly path: readonly string[]; readonly value?: unknown }[],
      ) => {
        const nextRoot: Record<string, unknown> = { providers: structuredClone(rawPiProviders) }
        for (const op of ops) {
          if (op.path.length === 0) continue
          let cursor: Record<string, unknown> = nextRoot
          for (let i = 0; i < op.path.length - 1; i += 1) {
            const seg = op.path[i]!
            if (!cursor[seg] || typeof cursor[seg] !== 'object' || Array.isArray(cursor[seg])) {
              cursor[seg] = {}
            }
            cursor = cursor[seg] as Record<string, unknown>
          }
          const leaf = op.path[op.path.length - 1]!
          if (op.op === 'set') {
            cursor[leaf] = structuredClone(op.value)
          } else {
            delete cursor[leaf]
          }
        }
        const candidateProviders = nextRoot.providers as Record<string, Record<string, unknown>>
        // Validate through real llm-pi Config() + assertServiceable() on EVERY mutation!
        const parsed = LlmPiConfig({ providers: candidateProviders as never })
        assertServiceable(
          { providers: parsed.providers.get() },
          { providers: rawPiProviders as never },
          registry,
        )
        rawPiProviders = candidateProviders
        revision += 1
      }

      const computeCatalogGroups = () => {
        const parsed = LlmPiConfig({ providers: rawPiProviders as never })
        const profiles = resolveProfiles(parsed.providers.get(), 'strict', registry)
        const groups: Array<{
          readonly id: string
          readonly name: string
          readonly models: readonly { readonly id: string; readonly name: string }[]
        }> = []
        for (const [id, profile] of profiles) {
          const ref = profile.apiKeyEnv ? String(profile.apiKeyEnv) : undefined
          if (ref && !storedCredentials.has(ref)) continue
          const models = profile.piProvider?.getModels() ?? []
          if (models.length === 0) continue
          groups.push({
            id,
            name: profile.displayName,
            models: models.map(m => ({ id: m.id, name: m.name })),
          })
        }
        return groups
      }

      const ctx: LiveSettingsContextLike = {
        remote: {
          $host: { isLoopback: true },
          llm: {
            listProviders: vi.fn(async () => ({
              ok: true as const,
              value: Object.keys(rawPiProviders).map(id => ({ id, name: id })),
            })),
            listConfigurableProviders: vi.fn(async () => ({
              ok: true as const,
              value: [
                {
                  provider: providerId,
                  displayName: providerId,
                  settingsNs: 'llm-pi-ai',
                  settingsPath: ['providers', providerId],
                  declared: false,
                },
              ],
            })),
            discoverModels: vi.fn(async (_ns, req) => {
              const discovered = await llmPiDiscoverModels(req as never, undefined, registry)
              return {
                ok: true as const,
                value: discovered.map(item => ({
                  id: item.id,
                  name: item.name,
                  ...(item.contextWindow !== undefined ? { contextWindow: item.contextWindow } : {}),
                  ...(item.maxTokens !== undefined ? { maxTokens: item.maxTokens } : {}),
                })),
              }
            }),
          },
          models: {
            catalog: vi.fn(async () => ({
              ok: true as const,
              value: { default: null, groups: computeCatalogGroups() },
            })),
          },
          credentials: {
            describe: vi.fn(async refs => {
              const out: Record<string, { configured: boolean; source?: string; writable: boolean }> = {}
              for (const ref of refs) {
                const has = storedCredentials.has(ref)
                out[ref] = { configured: has, ...(has ? { source: 'file' } : {}), writable: true }
              }
              return { ok: true as const, value: out }
            }),
            set: vi.fn(async (ref, value) => {
              storedCredentials.set(ref, value)
              return { ok: true as const, value: undefined }
            }),
            unset: vi.fn(async ref => {
              storedCredentials.delete(ref)
              return { ok: true as const, value: undefined }
            }),
          },
          settings: {
            describe: vi.fn(async () => ({
              ok: true as const,
              value: {
                writable: true,
                hasDocument: true,
                namespaces: [
                  {
                    ns: 'llm-pi-ai',
                    revision,
                    value: { providers: structuredClone(rawPiProviders) },
                    user: { providers: structuredClone(rawPiProviders) },
                    base: {},
                  },
                ],
              },
            })),
            mutate: vi.fn(async (_ns, ops) => {
              applyOps(ops)
              return {
                ok: true as const,
                value: {
                  ns: 'llm-pi-ai',
                  revision,
                  value: { providers: structuredClone(rawPiProviders) },
                  user: { providers: structuredClone(rawPiProviders) },
                  base: {},
                },
              }
            }),
          },
        },
      }

      const liveAdapter = createLiveSettingsAdapter({
        ctx,
        appearanceStore: createAppearanceStore({ storage: null, doc: null }),
      })
      const selectMock = vi.fn(async () => ({ ok: true }))
      const controller = createApsisOnboardingController({
        modelsAdapter: liveAdapter.models,
        getActiveSessionId: () => 's_onboard_1',
        getModelDirectory: () => ({
          store: createMutableStore({ current: null, groups: [], status: 'ready' }),
          load: vi.fn(async () => {}),
          select: selectMock,
        }),
        pollCatalogDelayMs: 0,
      })

      const res = await controller.configureApiKey(providerId, `sk-test-${providerId}`)
      expect(res, `onboarding failed for ${providerId}`).toEqual({ ok: true })

      // Must have entered curated mode with strictly 1 selected preferred model (never 0, never 400+)
      const savedProfile = rawPiProviders[providerId]
      expect(savedProfile?.modelSelectionMode).toBe('curated')
      const savedModels = savedProfile?.models as readonly { readonly id: string }[]
      expect(savedModels).toHaveLength(1)
      expect(selectMock).toHaveBeenCalledWith({ provider: providerId, model: savedModels[0]!.id })
      expect(controller.store.getSnapshot().needsModel).toBe(false)

      controller.dispose()
      liveAdapter.dispose()
    }
  })

  it('(#128 P2-01) onboarding preserves existing custom relay baseURL & api during discovery and stays incomplete if relay has no models', async () => {
    const discoverReqs: Array<{ provider: string; baseURL?: string; api?: string }> = []
    let relayCandidates: readonly { readonly id: string; readonly name?: string }[] = [
      { id: 'relay-only-model', name: 'Relay Only Model' },
    ]
    const fake = createFakeModelsAdapter(
      makeModelsState({
        providers: [
          makeProviderRow({
            provider: 'openai',
            configured: true,
            baseURL: 'https://custom-relay.example.com/v1',
            api: 'openai-completions',
            derivedKeyRef: 'OPENAI_API_KEY',
            modelSelectionMode: 'curated',
            models: [],
          }),
        ],
        catalogGroups: [],
      }),
    )
    fake.spies.setApiKey.mockImplementation(async () => {})
    fake.spies.discoverModels.mockImplementation(async (_ns, req) => {
      discoverReqs.push({ provider: req.provider, baseURL: req.baseURL, api: req.api })
      return relayCandidates
    })
    fake.spies.saveProviderConfig.mockImplementation(async (_id, patch) => {
      const models = (patch.models ?? []).map(m => ({ id: m.id, name: m.name ?? m.id }))
      fake.store.set(
        makeModelsState({
          providers: fake.store.getSnapshot().providers,
          catalogGroups: models.length > 0 ? [{ id: 'openai', name: 'OpenAI', models }] : [],
        }),
      )
    })

    const selectMock = vi.fn(async () => ({ ok: true }))
    const controller = createApsisOnboardingController({
      modelsAdapter: fake.adapter,
      getActiveSessionId: () => 's_relay_1',
      getModelDirectory: () => ({
        store: createMutableStore({ current: null, groups: [], status: 'ready' }),
        load: vi.fn(async () => {}),
        select: selectMock,
      }),
      pollCatalogDelayMs: 0,
    })

    // 1. Relay returns `relay-only-model` -> onboarding probes relay baseURL/api and activates `relay-only-model`
    const okRes = await controller.configureApiKey('openai', 'sk-relay-1')
    expect(okRes).toEqual({ ok: true })
    expect(discoverReqs[0]).toEqual({
      provider: 'openai',
      baseURL: 'https://custom-relay.example.com/v1',
      api: 'openai-completions',
    })
    expect(selectMock).toHaveBeenCalledWith({ provider: 'openai', model: 'relay-only-model' })

    // 2. Relay returns 0 models -> onboarding MUST stay incomplete (`no-models`, `needsModel: true`)
    relayCandidates = []
    fake.store.set(
      makeModelsState({
        providers: [
          makeProviderRow({
            provider: 'openai',
            configured: true,
            baseURL: 'https://empty-relay.example.com/v1',
            api: 'openai-completions',
            derivedKeyRef: 'OPENAI_API_KEY',
            modelSelectionMode: 'curated',
            models: [],
          }),
        ],
        catalogGroups: [],
      }),
    )
    const emptyRes = await controller.configureApiKey('openai', 'sk-relay-2')
    expect(emptyRes).toEqual({ ok: false, errorCode: 'no-models' })
    expect(controller.store.getSnapshot().needsModel).toBe(true)

    // 3. P2-01 (Round 4): If another window changes relay baseURL from A -> B while discovery for A
    //    is in flight, onboarding MUST NOT write A's model into B!
    let resolveInFlightDiscover!: (models: readonly { readonly id: string }[]) => void
    fake.store.set(
      makeModelsState({
        providers: [
          makeProviderRow({
            provider: 'openai',
            configured: true,
            baseURL: 'https://relay-a.example.com/v1',
            api: 'openai-completions',
            derivedKeyRef: 'OPENAI_API_KEY',
            modelSelectionMode: 'curated',
            models: [],
          }),
        ],
        catalogGroups: [],
      }),
    )
    fake.spies.discoverModels.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveInFlightDiscover = resolve
        }),
    )
    const savesBeforeRace = fake.spies.saveProviderConfig.mock.calls.length
    const racePromise = controller.configureApiKey('openai', 'sk-relay-race')
    await Promise.resolve()
    await Promise.resolve()
    // External window switches endpoint to relay-b before relay-a discovery returns
    fake.store.set(
      makeModelsState({
        providers: [
          makeProviderRow({
            provider: 'openai',
            configured: true,
            baseURL: 'https://relay-b.example.com/v1',
            api: 'openai-completions',
            derivedKeyRef: 'OPENAI_API_KEY',
            modelSelectionMode: 'curated',
            models: [],
          }),
        ],
        catalogGroups: [],
      }),
    )
    resolveInFlightDiscover([{ id: 'model-only-on-relay-a' }])
    const raceRes = await racePromise
    expect(raceRes).toEqual({ ok: false, errorCode: 'no-models' })
    expect(fake.spies.saveProviderConfig.mock.calls.length).toBe(savesBeforeRace)

    controller.dispose()
  })
})
