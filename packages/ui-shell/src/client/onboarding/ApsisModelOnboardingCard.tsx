import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import { useEffectiveMotionLevel } from '../motion/index.js'
import {
  DEFAULT_OLLAMA_BASE_URL,
  QUICK_MODEL_PROVIDERS,
  type ApsisOnboardingController,
  type QuickModelProviderId,
} from './onboarding-store.js'
import css from './ApsisModelOnboardingCard.module.css'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

const RAIL_SETUP_SELECTOR = '[data-apsis-rail-id="setup-model"]'
const FLIGHT_COLLAPSE_DURATION_MS = 360
const FLIGHT_EXPAND_DURATION_MS = 300
const FLIGHT_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'
const LAND_PULSE_DURATION_MS = 320

interface RectBox {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

function readElementRect(el: Element | null | undefined): RectBox | null {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return null
  return { left: r.left, top: r.top, width: r.width, height: r.height }
}

function findRailTargetRect(): RectBox | null {
  if (typeof document === 'undefined') return null
  return readElementRect(document.querySelector(RAIL_SETUP_SELECTOR))
}

function runRailLandingPulse(landingRingEl?: HTMLElement | null): Animation[] {
  const started: Animation[] = []
  if (typeof document === 'undefined') return started
  const btn = document.querySelector<HTMLElement>(RAIL_SETUP_SELECTOR)
  try {
    if (btn && typeof btn.animate === 'function') {
      started.push(
        btn.animate(
          [
            { transform: 'scale(1)' },
            { transform: 'scale(1.22)', offset: 0.38 },
            { transform: 'scale(0.95)', offset: 0.72 },
            { transform: 'scale(1)' },
          ],
          { duration: LAND_PULSE_DURATION_MS, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        ),
      )
    }
    if (landingRingEl && typeof landingRingEl.animate === 'function') {
      started.push(
        landingRingEl.animate(
          [
            { transform: 'scale(0.86)', opacity: 0.9 },
            { transform: 'scale(1.85)', opacity: 0 },
          ],
          { duration: LAND_PULSE_DURATION_MS, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', fill: 'forwards' },
        ),
      )
    }
  } catch {
    // Ignore unsupported WAAPI environments (e.g. jsdom)
  }
  return started
}

const MINIMIZE_TO_RAIL_ICON = (
  <svg viewBox="0 0 16 16" className={css.collapseIcon} aria-hidden="true">
    <path d="M4.25 4.25 11.75 11.75" />
    <path d="M11.75 4.25 4.25 11.75" />
  </svg>
)

const EYE_OPEN_ICON = (
  <svg viewBox="0 0 16 16" className={css.eyeIcon} aria-hidden="true">
    <path d="M1.75 8s2.25-4 6.25-4 6.25 4 6.25 4-2.25 4-6.25 4-6.25-4-6.25-4Z" />
    <circle cx="8" cy="8" r="1.75" />
  </svg>
)

const EYE_CLOSED_ICON = (
  <svg viewBox="0 0 16 16" className={css.eyeIcon} aria-hidden="true">
    <path d="M2.25 2.25 13.75 13.75" />
    <path d="M6.4 4.2A6.5 6.5 0 0 1 8 4c4 0 6.25 4 6.25 4a11.3 11.3 0 0 1-2.05 2.55" />
    <path d="M9.6 11.8A6.5 6.5 0 0 1 8 12c-4 0-6.25-4-6.25-4a11.3 11.3 0 0 1 2.2-2.7" />
  </svg>
)

export interface ApsisModelOnboardingCardProps {
  readonly controller: ApsisOnboardingController
  /** Hide the floating card cleanly while full-page settings/memory/lounge/atlas views are open. */
  readonly suppressedByPosture?: boolean
  readonly t?: ShellTranslate
}

type MethodTab = 'apiKey' | 'ollama'

interface ActiveFlight {
  readonly direction: 'collapse' | 'expand'
  readonly from: RectBox
  readonly to: RectBox
  readonly id: number
}

/**
 * Floating crystal-glass zero-model onboarding card with pure GPU compositor-thread
 * collapse/expand flight animation targeting the left-rail setup badge.
 */
export function ApsisModelOnboardingCard({
  controller,
  suppressedByPosture = false,
  t: providedT,
}: ApsisModelOnboardingCardProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const motionLevel = useEffectiveMotionLevel()
  const allowFlight = motionLevel !== 'off'

  const state = useSyncExternalStore(
    controller.store.subscribe,
    controller.store.getSnapshot,
    controller.store.getSnapshot,
  )

  const optionsId = useId()
  const [optionsOpen, setOptionsOpen] = useState(false)
  const showOptions = !state.accountAvailable || optionsOpen
  const [tab, setTab] = useState<MethodTab>('apiKey')
  const [selectedProvider, setSelectedProvider] = useState<QuickModelProviderId>('deepseek-official')
  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [submittingKey, setSubmittingKey] = useState(false)
  const [keyError, setKeyError] = useState<string | null>(null)

  const [ollamaUrl, setOllamaUrl] = useState(DEFAULT_OLLAMA_BASE_URL)
  const [editingOllamaUrl, setEditingOllamaUrl] = useState(false)
  const [detectingOllama, setDetectingOllama] = useState(false)
  const [ollamaError, setOllamaError] = useState<string | null>(null)

  const [copiedLink, setCopiedLink] = useState(false)
  const [attentionActive, setAttentionActive] = useState(false)
  const [activeFlight, setActiveFlight] = useState<ActiveFlight | null>(null)

  const cardRef = useRef<HTMLDivElement | null>(null)
  const keyInputRef = useRef<HTMLInputElement | null>(null)
  const ghostRef = useRef<HTMLDivElement | null>(null)
  const landingRingRef = useRef<HTMLDivElement | null>(null)
  const lastKnownCardRectRef = useRef<RectBox | null>(null)
  const flightSeqRef = useRef(0)
  const prevPresentationRef = useRef(state.presentation)
  const collapseFlightFiredRef = useRef(false)
  const prevAttentionSeqRef = useRef(state.attentionPulseSeq)
  const activeWaapiRef = useRef<Animation | null>(null)
  const activeLandingAnimsRef = useRef<Animation[]>([])

  const cancelAllWaapi = useCallback(() => {
    activeWaapiRef.current?.cancel()
    activeWaapiRef.current = null
    for (const anim of activeLandingAnimsRef.current) {
      anim.cancel()
    }
    activeLandingAnimsRef.current = []
  }, [])

  const shouldShowCard =
    state.status === 'ready' &&
    state.needsModel &&
    state.presentation === 'open' &&
    !suppressedByPosture

  // Cancel any in-flight WAAPI animations (flight ghost + rail landing pulse/ring) on unmount or when models become ready.
  useEffect(() => {
    if (!state.needsModel) {
      cancelAllWaapi()
      setActiveFlight(null)
      setOptionsOpen(false)
      setShowKey(false)
      setApiKeyDraft('')
    }
  }, [state.needsModel, cancelAllWaapi])

  useEffect(() => {
    return () => {
      cancelAllWaapi()
    }
  }, [cancelAllWaapi])

  // Gentle attention pulse + input focus if user tries sending while card is already open.
  useEffect(() => {
    if (state.attentionPulseSeq === prevAttentionSeqRef.current) return
    prevAttentionSeqRef.current = state.attentionPulseSeq
    if (!shouldShowCard) return
    if (!showOptions) {
      cardRef.current?.querySelector<HTMLButtonElement>('[data-apsis-onboarding-deepseek-signin]')?.focus()
    } else if (tab === 'apiKey') {
      keyInputRef.current?.focus()
    }
    if (!allowFlight) return
    setAttentionActive(false)
    const raf =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => setAttentionActive(true))
        : null
    const timer = setTimeout(() => setAttentionActive(false), LAND_PULSE_DURATION_MS + 40)
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(raf)
      }
      clearTimeout(timer)
    }
  }, [state.attentionPulseSeq, shouldShowCard, showOptions, tab, allowFlight])

  // Clear copy badge after a brief confirmation window.
  useEffect(() => {
    if (!copiedLink) return
    const timer = setTimeout(() => setCopiedLink(false), 1800)
    return () => clearTimeout(timer)
  }, [copiedLink])

  // Snapshot card rect once on mount & viewport resize so external collapse triggers
  // (e.g. toggling from the left rail) also get the smooth GPU collapse flight without polling.
  useIsomorphicLayoutEffect(() => {
    if (!shouldShowCard) return
    const updateRect = (): void => {
      const measured = readElementRect(cardRef.current)
      if (measured) {
        lastKnownCardRectRef.current = measured
      }
    }
    updateRect()
    if (typeof window === 'undefined') return
    window.addEventListener('resize', updateRect, { passive: true })
    return () => window.removeEventListener('resize', updateRect)
  }, [shouldShowCard])

  // Trigger bidirectional GPU flight on open <-> collapsed transitions (never on cold initial boot).
  useIsomorphicLayoutEffect(() => {
    const prevPres = prevPresentationRef.current
    prevPresentationRef.current = state.presentation

    if (prevPres === 'collapsed' && state.presentation === 'open' && shouldShowCard && allowFlight) {
      const targetRect = readElementRect(cardRef.current)
      const railRect = findRailTargetRect()
      if (targetRect && railRect) {
        lastKnownCardRectRef.current = targetRect
        const id = ++flightSeqRef.current
        setActiveFlight({
          direction: 'expand',
          from: railRect,
          to: targetRect,
          id,
        })
      }
      return
    }

    if (
      prevPres === 'open' &&
      state.presentation === 'collapsed' &&
      state.needsModel &&
      !suppressedByPosture &&
      allowFlight
    ) {
      if (collapseFlightFiredRef.current) {
        collapseFlightFiredRef.current = false
        return
      }
      const fromRect = lastKnownCardRectRef.current
      const railRect = findRailTargetRect()
      if (fromRect && railRect) {
        const id = ++flightSeqRef.current
        setActiveFlight({
          direction: 'collapse',
          from: fromRect,
          to: railRect,
          id,
        })
      }
    }
  }, [state.presentation, state.needsModel, shouldShowCard, suppressedByPosture, allowFlight])

  // Execute pure compositor-thread WAAPI animation on the backdrop-filter-free flight ghost.
  useIsomorphicLayoutEffect(() => {
    const flight = activeFlight
    const ghostEl = ghostRef.current
    if (!flight || !ghostEl) return

    cancelAllWaapi()

    const isCollapse = flight.direction === 'collapse'
    const baseBox = isCollapse ? flight.from : flight.to
    const targetBox = isCollapse ? flight.to : flight.from

    // Position the lightweight ghost once at the full card geometry; animate ONLY transform + opacity.
    ghostEl.style.left = `${baseBox.left}px`
    ghostEl.style.top = `${baseBox.top}px`
    ghostEl.style.width = `${baseBox.width}px`
    ghostEl.style.height = `${baseBox.height}px`

    const ringEl = landingRingRef.current
    if (isCollapse && ringEl) {
      ringEl.style.left = `${targetBox.left}px`
      ringEl.style.top = `${targetBox.top}px`
      ringEl.style.width = `${targetBox.width}px`
      ringEl.style.height = `${targetBox.height}px`
      ringEl.style.opacity = '0'
    }

    const dx = targetBox.left + targetBox.width / 2 - (baseBox.left + baseBox.width / 2)
    const dy = targetBox.top + targetBox.height / 2 - (baseBox.top + baseBox.height / 2)
    const sx = Math.max(0.06, targetBox.width / baseBox.width)
    const sy = Math.max(0.06, targetBox.height / baseBox.height)

    if (typeof ghostEl.animate !== 'function') {
      setActiveFlight(null)
      if (isCollapse) activeLandingAnimsRef.current = runRailLandingPulse(landingRingRef.current)
      return
    }

    const keyframes: Keyframe[] = isCollapse
      ? [
          { transform: 'translate3d(0px, 0px, 0) scale(1, 1)', opacity: 0.96 },
          {
            transform: `translate3d(${(dx * 0.48).toFixed(1)}px, ${(dy * 0.36).toFixed(1)}px, 0) scale(${((1 + sx) * 0.46).toFixed(3)}, ${((1 + sy) * 0.48).toFixed(3)})`,
            opacity: 0.9,
            offset: 0.46,
          },
          {
            transform: `translate3d(${(dx * 0.88).toFixed(1)}px, ${(dy * 0.82).toFixed(1)}px, 0) scale(${Math.max(sx * 1.45, 0.14).toFixed(3)}, ${Math.max(sy * 1.45, 0.14).toFixed(3)})`,
            opacity: 0.68,
            offset: 0.82,
          },
          {
            transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`,
            opacity: 0.14,
          },
        ]
      : [
          {
            transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`,
            opacity: 0.24,
          },
          {
            transform: `translate3d(${(dx * 0.36).toFixed(1)}px, ${(dy * 0.28).toFixed(1)}px, 0) scale(${((1 + sx) * 0.52).toFixed(3)}, ${((1 + sy) * 0.54).toFixed(3)})`,
            opacity: 0.92,
            offset: 0.48,
          },
          { transform: 'translate3d(0px, 0px, 0) scale(1, 1)', opacity: 0.96 },
        ]

    const anim = ghostEl.animate(keyframes, {
      duration: isCollapse ? FLIGHT_COLLAPSE_DURATION_MS : FLIGHT_EXPAND_DURATION_MS,
      easing: FLIGHT_EASING,
      fill: 'forwards',
    })
    activeWaapiRef.current = anim

    let settled = false
    let ringCleanupTimer: ReturnType<typeof setTimeout> | null = null
    const finish = (): void => {
      if (settled) return
      settled = true
      if (activeWaapiRef.current === anim) {
        activeWaapiRef.current = null
      }
      if (isCollapse) {
        ghostEl.style.opacity = '0'
        activeLandingAnimsRef.current = runRailLandingPulse(landingRingRef.current)
        ringCleanupTimer = setTimeout(() => {
          activeLandingAnimsRef.current = []
          setActiveFlight(prev => (prev?.id === flight.id ? null : prev))
        }, LAND_PULSE_DURATION_MS + 20)
        return
      }
      setActiveFlight(prev => (prev?.id === flight.id ? null : prev))
    }

    anim.onfinish = finish
    anim.oncancel = () => {
      settled = true
      if (ringCleanupTimer !== null) clearTimeout(ringCleanupTimer)
    }

    return () => {
      settled = true
      if (ringCleanupTimer !== null) clearTimeout(ringCleanupTimer)
      cancelAllWaapi()
    }
  }, [activeFlight, cancelAllWaapi])

  // Collapse action: measure card & left-rail anchor BEFORE mutating React state (0 forced reflow).
  const handleCollapse = useCallback(() => {
    if (allowFlight) {
      const fromRect = readElementRect(cardRef.current) ?? lastKnownCardRectRef.current
      const toRect = findRailTargetRect()
      if (fromRect && toRect) {
        lastKnownCardRectRef.current = fromRect
        collapseFlightFiredRef.current = true
        const id = ++flightSeqRef.current
        setActiveFlight({
          direction: 'collapse',
          from: fromRect,
          to: toRect,
          id,
        })
      }
    }
    controller.collapse()
  }, [allowFlight, controller])

  // Allow pressing Escape while focused inside the card to minimize smoothly to the left rail.
  useEffect(() => {
    if (!shouldShowCard || typeof document === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (event.isComposing || event.keyCode === 229) return
      const active = document.activeElement
      if (active && cardRef.current?.contains(active)) {
        event.preventDefault()
        event.stopPropagation()
        handleCollapse()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [shouldShowCard, handleCollapse])

  const selectedSpec = useMemo(
    () => QUICK_MODEL_PROVIDERS.find(item => item.id === selectedProvider) ?? QUICK_MODEL_PROVIDERS[0]!,
    [selectedProvider],
  )
  const selectedProviderLabel = t(selectedSpec.labelKey)

  const handleSubmitApiKey = useCallback(
    async (event: FormEvent) => {
      event.preventDefault()
      if (submittingKey) return
      setKeyError(null)
      setSubmittingKey(true)
      try {
        const res = await controller.configureApiKey(selectedProvider, apiKeyDraft)
        if (res.ok) {
          setApiKeyDraft('')
        } else if (res.errorCode === 'empty') {
          setKeyError(t('onboarding.apiKey.empty'))
        } else if (res.errorCode === 'no-models') {
          setKeyError(t('onboarding.apiKey.noModels'))
        } else {
          setKeyError(
            t('onboarding.apiKey.failed', {
              error: res.errorMessage ?? 'unknown error',
            }),
          )
        }
      } finally {
        setSubmittingKey(false)
      }
    },
    [submittingKey, controller, selectedProvider, apiKeyDraft, t],
  )

  const handleDetectOllama = useCallback(async () => {
    if (detectingOllama) return
    setOllamaError(null)
    setDetectingOllama(true)
    try {
      const res = await controller.detectAndEnableOllama(ollamaUrl)
      if (!res.ok) {
        if (res.errorCode === 'not-found') {
          setOllamaError(t('onboarding.ollama.notFound', { url: res.endpoint }))
        } else {
          setOllamaError(t('onboarding.ollama.failed', { url: res.endpoint }))
        }
        setEditingOllamaUrl(true)
      }
    } finally {
      setDetectingOllama(false)
    }
  }, [detectingOllama, controller, ollamaUrl, t])

  const handleCopyAuthLink = useCallback(async () => {
    if (!state.accountAuthorizeUrl) return
    try {
      const desktopBridge = (
        globalThis as { readonly apsisDesktop?: { readonly writeClipboardText?: (text: string) => Promise<void> } }
      ).apsisDesktop
      if (typeof desktopBridge?.writeClipboardText === 'function') {
        await desktopBridge.writeClipboardText(state.accountAuthorizeUrl)
      } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(state.accountAuthorizeUrl)
      }
      setCopiedLink(true)
    } catch {
      // Ignore clipboard permission failure
    }
  }, [state.accountAuthorizeUrl])

  const isExpandingFlight = activeFlight?.direction === 'expand'
  const accountWaiting = state.accountPhase === 'waiting'
  const accountFeedback =
    state.accountPhase === 'expired'
      ? t('onboarding.deepseek.expired')
      : state.accountPhase === 'failed'
        ? t('onboarding.deepseek.failed')
        : null

  if (!shouldShowCard && activeFlight === null) {
    return null
  }

  const content = (
    <>
      {shouldShowCard ? (
        <div
          className={css.stage}
          data-apsis-model-onboarding-stage="true"
        >
          <section
            ref={cardRef}
            className={[
              css.card,
              isExpandingFlight ? css.cardHiddenForFlight : '',
            ]
              .filter(Boolean)
              .join(' ')}
            role="region"
            aria-label={t('onboarding.title')}
            data-apsis-model-onboarding="true"
          >
            {attentionActive ? <span className={css.attentionHalo} aria-hidden="true" /> : null}
            <header className={css.header}>
              <div className={css.titleBlock}>
                <div className={css.titleRow}>
                  <span className={css.warmDot} aria-hidden="true" />
                  <h2 className={css.title}>{t('onboarding.title')}</h2>
                </div>
                <p className={css.subtitle}>{t('onboarding.subtitle')}</p>
              </div>
              <button
                type="button"
                className={css.collapseBtn}
                aria-label={t('onboarding.collapseTitle')}
                title={t('onboarding.collapseTitle')}
                data-apsis-onboarding-collapse="true"
                onClick={handleCollapse}
              >
                {MINIMIZE_TO_RAIL_ICON}
              </button>
            </header>

            {state.accountAvailable ? (
              <div className={css.accountRow} data-apsis-onboarding-deepseek-account="true">
                <div className={css.accountMeta}>
                  <span className={css.accountTitle}>
                    {t('onboarding.deepseek.title')}
                    <span className={css.recommended}>{t('onboarding.deepseek.recommended')}</span>
                  </span>
                  <span className={css.accountDesc}>
                    {accountWaiting
                      ? t('onboarding.deepseek.waiting')
                      : t('onboarding.deepseek.desc')}
                  </span>
                  <span className={css.accountHint}>{t('onboarding.deepseek.harness')}</span>
                </div>
                <div className={css.accountActions}>
                  {accountWaiting ? (
                    <>
                      {state.accountAuthorizeUrl ? (
                        <button
                          type="button"
                          className={css.ghostBtn}
                          data-apsis-onboarding-copy-link="true"
                          onClick={() => {
                            void handleCopyAuthLink()
                          }}
                        >
                          {copiedLink
                            ? t('onboarding.deepseek.copied')
                            : t('onboarding.deepseek.copyLink')}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={css.ghostBtn}
                        data-apsis-onboarding-cancel-signin="true"
                        onClick={() => {
                          void controller.cancelDeepSeekSignIn()
                        }}
                      >
                        {t('onboarding.deepseek.cancel')}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className={`${css.primaryBtn} ${css.primaryBtnCompact}`}
                      data-apsis-onboarding-deepseek-signin="true"
                      onClick={() => {
                        void controller.startDeepSeekSignIn()
                      }}
                    >
                      {state.accountPhase === 'failed' || state.accountPhase === 'expired'
                        ? t('onboarding.deepseek.retry')
                        : t('onboarding.deepseek.signIn')}
                    </button>
                  )}
                </div>
              </div>
            ) : null}

            {accountFeedback ? (
              <p className={css.feedback} role="alert" data-apsis-onboarding-account-error="true">
                {accountFeedback}
              </p>
            ) : null}

            {state.accountAvailable ? (
              <button
                type="button"
                className={css.optionsToggle}
                aria-expanded={showOptions}
                aria-controls={optionsId}
                data-apsis-onboarding-options="true"
                onClick={() => {
                  setShowKey(false)
                  setOptionsOpen(!showOptions)
                }}
              >
                {t(showOptions ? 'onboarding.options.hide' : 'onboarding.options.show')}
                <svg className={css.collapseIcon} aria-hidden="true" viewBox="0 0 20 20">
                  <path d={showOptions ? 'M5 12l5-5 5 5' : 'M5 8l5 5 5-5'} />
                </svg>
              </button>
            ) : null}

            <div className={css.methodSection} id={optionsId} hidden={!showOptions}>
              <div className={css.methodHeader}>
                <div className={css.tabRow} role="tablist" aria-label={t('onboarding.title')}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === 'apiKey'}
                    data-selected={tab === 'apiKey' ? 'true' : 'false'}
                    data-apsis-onboarding-tab="apiKey"
                    className={css.tabBtn}
                    onClick={() => {
                      setTab('apiKey')
                      setOllamaError(null)
                    }}
                  >
                    {t('onboarding.tab.apiKey')}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === 'ollama'}
                    data-selected={tab === 'ollama' ? 'true' : 'false'}
                    data-apsis-onboarding-tab="ollama"
                    className={css.tabBtn}
                    onClick={() => {
                      setTab('ollama')
                      setKeyError(null)
                    }}
                  >
                    {t('onboarding.tab.ollama')}
                  </button>
                </div>
                {tab === 'apiKey' ? (
                  <a
                    className={css.inlineLinkBtn}
                    data-apsis-onboarding-key-help="true"
                    href={t('onboarding.apiKey.docs')}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {t('onboarding.apiKey.learn')}
                  </a>
                ) : null}
              </div>

              {tab === 'apiKey' ? (
                <>
                  <div
                    className={css.providerChips}
                    role="radiogroup"
                    aria-label={t('onboarding.tab.apiKey')}
                  >
                    {QUICK_MODEL_PROVIDERS.map(provider => {
                      const selected = provider.id === selectedProvider
                      return (
                        <button
                          key={provider.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          data-selected={selected ? 'true' : 'false'}
                          data-apsis-onboarding-provider={provider.id}
                          className={css.providerChip}
                          onClick={() => {
                            setSelectedProvider(provider.id)
                            setKeyError(null)
                            keyInputRef.current?.focus()
                          }}
                        >
                          {selected ? <span className={css.chipDot} aria-hidden="true" /> : null}
                          <span>{t(provider.labelKey)}</span>
                        </button>
                      )
                    })}
                  </div>

                  <form className={css.inputRow} onSubmit={handleSubmitApiKey}>
                    <div className={css.inputShell}>
                      <input
                        ref={keyInputRef}
                        type={showKey ? 'text' : 'password'}
                        className={css.textInput}
                        value={apiKeyDraft}
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={t('onboarding.apiKey.placeholder', {
                          provider: selectedProviderLabel,
                        })}
                        aria-label={t('onboarding.apiKey.placeholder', {
                          provider: selectedProviderLabel,
                        })}
                        data-apsis-onboarding-key-input="true"
                        disabled={submittingKey}
                        onChange={event => {
                          setApiKeyDraft(event.target.value)
                          if (keyError) setKeyError(null)
                        }}
                      />
                      <button
                        type="button"
                        className={css.eyeBtn}
                        aria-label={
                          showKey ? t('onboarding.apiKey.hide') : t('onboarding.apiKey.show')
                        }
                        onClick={() => setShowKey(prev => !prev)}
                      >
                        {showKey ? EYE_CLOSED_ICON : EYE_OPEN_ICON}
                      </button>
                    </div>
                    <button
                      type="submit"
                      className={css.primaryBtn}
                      disabled={submittingKey || apiKeyDraft.trim().length === 0}
                      data-apsis-onboarding-key-submit="true"
                    >
                      {submittingKey
                        ? t('onboarding.apiKey.submitting')
                        : t('onboarding.apiKey.submit')}
                    </button>
                  </form>

                  {keyError ? (
                    <p className={css.feedback} role="alert" data-apsis-onboarding-key-error="true">
                      {keyError}
                    </p>
                  ) : null}
                </>
              ) : (
                <div className={css.ollamaPanel} data-apsis-onboarding-ollama="true">
                  <div className={css.ollamaRow}>
                    <p className={css.ollamaDesc}>{t('onboarding.ollama.desc')}</p>
                    <button
                      type="button"
                      className={css.primaryBtn}
                      disabled={detectingOllama}
                      data-apsis-onboarding-ollama-detect="true"
                      onClick={() => {
                        void handleDetectOllama()
                      }}
                    >
                      {detectingOllama
                        ? t('onboarding.ollama.detecting')
                        : t('onboarding.ollama.detect')}
                    </button>
                  </div>

                  {editingOllamaUrl ? (
                    <div className={css.inputRow}>
                      <div className={css.inputShell}>
                        <input
                          type="url"
                          className={css.textInput}
                          value={ollamaUrl}
                          spellCheck={false}
                          aria-label={t('onboarding.ollama.endpointLabel')}
                          data-apsis-onboarding-ollama-url="true"
                          disabled={detectingOllama}
                          onChange={event => {
                            setOllamaUrl(event.target.value)
                            if (ollamaError) setOllamaError(null)
                          }}
                        />
                      </div>
                    </div>
                  ) : (
                    <div className={css.ollamaEndpointMeta}>
                      <span className={css.endpointCode}>{ollamaUrl}</span>
                      <button
                        type="button"
                        className={css.inlineLinkBtn}
                        onClick={() => setEditingOllamaUrl(true)}
                      >
                        {t('onboarding.ollama.editEndpoint')}
                      </button>
                    </div>
                  )}

                  {ollamaError ? (
                    <p className={css.feedback} role="alert" data-apsis-onboarding-ollama-error="true">
                      {ollamaError}
                    </p>
                  ) : null}
                </div>
              )}
            </div>

            <footer className={css.footer}>
              <span>{t('onboarding.footer.more')}</span>
              <button
                type="button"
                className={css.inlineLinkBtn}
                data-apsis-onboarding-full-settings="true"
                onClick={() => controller.openFullModelSettings()}
              >
                {t('onboarding.footer.openSettings')} →
              </button>
            </footer>
          </section>
        </div>
      ) : null}

      {activeFlight !== null ? (
        <>
          <div
            ref={ghostRef}
            className={css.flightGhost}
            data-apsis-onboarding-flight={activeFlight.direction}
            aria-hidden="true"
          />
          {activeFlight.direction === 'collapse' ? (
            <div
              ref={landingRingRef}
              className={css.landingRing}
              aria-hidden="true"
            />
          ) : null}
        </>
      ) : null}
    </>
  )

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(content, document.body)
  }
  return content
}
