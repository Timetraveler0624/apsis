import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type CompositionEvent,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
  type WheelEvent,
} from 'react'
import { mountApsisStyles } from 'virtual:apsis-styles'
import {
  BROWSER_API_PATHS,
  type BrowserFrameEvent,
  type BrowserPublicSnapshot,
  type BrowserRunMode,
  type BrowserStatus,
  type BrowserUiActionRequest,
  type BrowserUiActionResponse,
} from '../types.js'
import { createBrowserTranslator, type BrowserTranslator } from './i18n.js'
import styles from './BrowserPreviewTab.module.css'

// ---------------------------------------------------------------------------
// Lazy refcounted stylesheet lifecycle (0 <style> nodes until tab renders)
// ---------------------------------------------------------------------------

let activeStyleRefCount = 0
let activeStyleDisposer: (() => void) | null = null

/**
 * Lazily mount `@apsis-ai/browser` client styles when the first `<BrowserPreviewTab>`
 * mounts (`0 -> 1`) and remove them when the last instance unmounts (`1 -> 0`).
 */
export function acquireBrowserPreviewStyles(): () => void {
  activeStyleRefCount += 1
  if (activeStyleRefCount === 1) {
    activeStyleDisposer = mountApsisStyles()
  }
  let released = false
  return () => {
    if (released) return
    released = true
    activeStyleRefCount = Math.max(0, activeStyleRefCount - 1)
    if (activeStyleRefCount === 0 && activeStyleDisposer) {
      const dispose = activeStyleDisposer
      activeStyleDisposer = null
      dispose()
    }
  }
}

/** Force-remove any currently mounted browser preview stylesheet on plugin teardown. */
export function forceReleaseBrowserPreviewStyles(): void {
  activeStyleRefCount = 0
  if (activeStyleDisposer) {
    const dispose = activeStyleDisposer
    activeStyleDisposer = null
    dispose()
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for deterministic unit testing)
// ---------------------------------------------------------------------------

export interface RectLike {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

export interface ScaledPoint {
  readonly x: number
  readonly y: number
}

/**
 * Map a DOM pointer coordinate inside a proportionally rendered preview image
 * back onto the browser viewport's exact CSS pixel coordinate space.
 */
export function scaleCanvasPointerCoords(input: {
  readonly clientX: number
  readonly clientY: number
  readonly rect: RectLike
  readonly viewportWidth: number
  readonly viewportHeight: number
}): ScaledPoint | null {
  const { clientX, clientY, rect, viewportWidth, viewportHeight } = input
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width <= 0 ||
    rect.height <= 0 ||
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(viewportHeight) ||
    viewportWidth <= 0 ||
    viewportHeight <= 0
  ) {
    return null
  }
  const relX = (clientX - rect.left) / rect.width
  const relY = (clientY - rect.top) / rect.height
  const clampedX = Math.min(1, Math.max(0, relX))
  const clampedY = Math.min(1, Math.max(0, relY))
  return {
    x: Math.round(clampedX * viewportWidth),
    y: Math.round(clampedY * viewportHeight),
  }
}

const LOCAL_HTTP_HOST_RE =
  /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#].*)?$/i
const DOMAIN_LIKE_RE =
  /^(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}(?::\d+)?(?:[/?#].*)?$/i
const IPV4_LIKE_RE = /^(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?:[/?#].*)?$/

/** Normalize user-typed address bar input into a valid URL string (or search URL for keywords/spaces). */
export function normalizeInputUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed === 'about:blank') return trimmed
  if (!/\s/.test(trimmed) && LOCAL_HTTP_HOST_RE.test(trimmed)) {
    return `http://${trimmed}`
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return trimmed
  if (!/\s/.test(trimmed)) {
    if (DOMAIN_LIKE_RE.test(trimmed) || IPV4_LIKE_RE.test(trimmed)) {
      return `https://${trimmed}`
    }
  }
  return `https://www.bing.com/search?q=${encodeURIComponent(trimmed)}`
}

export type ParsedBrowserSsePayload =
  | { readonly type: 'snapshot'; readonly data: BrowserPublicSnapshot }
  | { readonly type: 'frame'; readonly data: BrowserFrameEvent }

/** Parse a raw SSE event safely without throwing on malformed chunks. */
export function parseBrowserSseEvent(
  eventType: string,
  rawData: string,
): ParsedBrowserSsePayload | null {
  if (typeof rawData !== 'string' || rawData.trim().length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(rawData)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const record = parsed as Record<string, unknown>

  if (eventType === 'snapshot') {
    if (typeof record.status === 'string') {
      return { type: 'snapshot', data: parsed as BrowserPublicSnapshot }
    }
    return null
  }
  if (eventType === 'frame') {
    if (typeof record.seq === 'number' && typeof record.data === 'string') {
      return { type: 'frame', data: parsed as BrowserFrameEvent }
    }
    return null
  }

  // Fallback for default `message` envelopes wrapping `{ type, data }`
  if (record.type === 'snapshot' && record.data && typeof record.data === 'object') {
    const inner = record.data as Record<string, unknown>
    if (typeof inner.status === 'string') {
      return { type: 'snapshot', data: record.data as BrowserPublicSnapshot }
    }
  }
  if (record.type === 'frame' && record.data && typeof record.data === 'object') {
    const inner = record.data as Record<string, unknown>
    if (typeof inner.seq === 'number' && typeof inner.data === 'string') {
      return { type: 'frame', data: record.data as BrowserFrameEvent }
    }
  }
  return null
}

export type StreamConnectionState = 'connecting' | 'connected' | 'disconnected'

export interface BrowserPreviewState {
  readonly snapshot: BrowserPublicSnapshot | null
  readonly frame: BrowserFrameEvent | null
  readonly streamState: StreamConnectionState
  readonly error: string | null
}

export const INITIAL_BROWSER_PREVIEW_STATE: BrowserPreviewState = {
  snapshot: null,
  frame: null,
  streamState: 'connecting',
  error: null,
}

export type BrowserPreviewReducerEvent =
  | { readonly type: 'snapshot'; readonly snapshot: BrowserPublicSnapshot }
  | { readonly type: 'frame'; readonly frame: BrowserFrameEvent }
  | { readonly type: 'actionResponse'; readonly response: BrowserUiActionResponse }
  | { readonly type: 'streamState'; readonly state: StreamConnectionState }
  | { readonly type: 'error'; readonly message: string | null }

/** Pure state transition for SSE updates and HTTP action responses. */
export function reduceBrowserPreviewState(
  prev: BrowserPreviewState,
  event: BrowserPreviewReducerEvent,
): BrowserPreviewState {
  switch (event.type) {
    case 'snapshot': {
      const clearFrame = event.snapshot.status === 'idle'
      return {
        ...prev,
        snapshot: event.snapshot,
        frame: clearFrame ? null : prev.frame,
        error: event.snapshot.error ?? null,
      }
    }
    case 'frame': {
      if (prev.frame && event.frame.seq < prev.frame.seq) {
        return prev
      }
      return {
        ...prev,
        frame: event.frame,
      }
    }
    case 'actionResponse': {
      const nextSnap = event.response.snapshot ?? prev.snapshot
      const clearFrame = nextSnap?.status === 'idle'
      return {
        ...prev,
        snapshot: nextSnap,
        frame: clearFrame ? null : prev.frame,
        error: event.response.ok ? (nextSnap?.error ?? null) : (event.response.error ?? prev.error),
      }
    }
    case 'streamState': {
      if (prev.streamState === event.state) return prev
      return {
        ...prev,
        streamState: event.state,
      }
    }
    case 'error': {
      if (prev.error === event.message) return prev
      return {
        ...prev,
        error: event.message,
      }
    }
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

async function readJsonSafe<T>(res: Response): Promise<T | null> {
  try {
    return (await res.json()) as T
  } catch {
    return null
  }
}

export async function fetchBrowserSnapshot(
  options?: { readonly fetchFn?: FetchLike; readonly signal?: AbortSignal },
): Promise<{ readonly ok: boolean; readonly snapshot?: BrowserPublicSnapshot; readonly error?: string }> {
  const fetcher = options?.fetchFn ?? globalThis.fetch
  if (typeof fetcher !== 'function') {
    return { ok: false, error: 'fetch unavailable' }
  }
  try {
    const res = await fetcher(BROWSER_API_PATHS.snapshot, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
      ...(options?.signal ? { signal: options.signal } : {}),
    })
    const body = await readJsonSafe<BrowserPublicSnapshot & { error?: string }>(res)
    if (!res.ok) {
      return { ok: false, error: body?.error ?? `HTTP ${String(res.status)}` }
    }
    if (!body || typeof body.status !== 'string') {
      return { ok: false, error: 'Invalid snapshot payload' }
    }
    return { ok: true, snapshot: body }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false }
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function postBrowserAction(
  request: BrowserUiActionRequest,
  options?: { readonly fetchFn?: FetchLike; readonly signal?: AbortSignal },
): Promise<BrowserUiActionResponse> {
  const fetcher = options?.fetchFn ?? globalThis.fetch
  if (typeof fetcher !== 'function') {
    return { ok: false, error: 'fetch unavailable' }
  }
  try {
    const res = await fetcher(BROWSER_API_PATHS.actions, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(request),
      ...(options?.signal ? { signal: options.signal } : {}),
    })
    const body = await readJsonSafe<BrowserUiActionResponse>(res)
    if (!res.ok) {
      return {
        ok: false,
        ...(body?.snapshot ? { snapshot: body.snapshot } : {}),
        error: body?.error ?? `HTTP ${String(res.status)}`,
      }
    }
    if (!body || typeof body.ok !== 'boolean') {
      return { ok: false, error: 'Invalid action response' }
    }
    return body
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

// ---------------------------------------------------------------------------
// Key classification for live canvas keyboard forwarding
// ---------------------------------------------------------------------------

const FORWARDED_SPECIAL_KEYS = new Set<string>([
  'Enter',
  'Backspace',
  'Tab',
  'Escape',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
])

function modeLabel(mode: BrowserRunMode, t: BrowserTranslator): string {
  switch (mode) {
    case 'headless':
      return t('mode.headless')
    case 'visible':
      return t('mode.visible')
    case 'remote_cdp':
      return t('mode.remote_cdp')
  }
}

function statusLabel(status: BrowserStatus, t: BrowserTranslator): string {
  switch (status) {
    case 'idle':
      return t('status.idle')
    case 'starting':
      return t('status.starting')
    case 'running':
      return t('status.running')
    case 'paused_for_human':
      return t('status.paused_for_human')
    case 'error':
      return t('status.error')
  }
}

function cx(...names: ReadonlyArray<string | false | null | undefined>): string {
  return names.filter(Boolean).join(' ')
}

function statusPillClass(status: BrowserStatus): string {
  switch (status) {
    case 'running':
      return cx(styles.statusPill, styles.statusRunning)
    case 'paused_for_human':
      return cx(styles.statusPill, styles.statusPaused)
    case 'error':
      return cx(styles.statusPill, styles.statusError)
    default:
      return cx(styles.statusPill)
  }
}

const GLOBE_ICON = (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.titleIcon}
    aria-hidden="true"
  >
    <circle cx="9" cy="9" r="6.75" />
    <path d="M2.5 9h13" />
    <path d="M9 2.25c1.8 1.9 2.75 4.2 2.75 6.75S10.8 13.85 9 15.75c-1.8-1.9-2.75-4.2-2.75-6.75S7.2 4.15 9 2.25Z" />
  </svg>
)

const POPOUT_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.actionIcon}
    aria-hidden="true"
  >
    <path d="M9.5 2.75h3.75V6.5" />
    <path d="M8 8 13.25 2.75" />
    <path d="M12.25 9.25v3a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-7.5a1 1 0 0 1 1-1h3" />
  </svg>
)

const CLOSE_BROWSER_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.actionIcon}
    aria-hidden="true"
  >
    <path d="m4.25 4.25 7.5 7.5M11.75 4.25l-7.5 7.5" />
  </svg>
)

const BACK_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.45"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.actionIcon}
    aria-hidden="true"
  >
    <path d="M10.25 3.75 6 8l4.25 4.25" />
  </svg>
)

const FORWARD_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.45"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.actionIcon}
    aria-hidden="true"
  >
    <path d="M5.75 3.75 10 8l-4.25 4.25" />
  </svg>
)

const RELOAD_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.45"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.actionIcon}
    aria-hidden="true"
  >
    <path d="M12.75 8a4.75 4.75 0 1 1-1.3-3.25" />
    <path d="M12.75 3.25v2.25H10.5" />
  </svg>
)

const DRAG_THRESHOLD_PX = 6

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export interface BrowserPreviewTabProps {
  readonly t?: BrowserTranslator
  readonly fetchFn?: FetchLike
}

export function BrowserPreviewTab(props: BrowserPreviewTabProps) {
  const t = props.t ?? createBrowserTranslator(undefined, 'zh')
  const fetchFn = props.fetchFn

  const [state, setState] = useState<BrowserPreviewState>(INITIAL_BROWSER_PREVIEW_STATE)
  const [urlDraft, setUrlDraft] = useState('')
  const [editingUrl, setEditingUrl] = useState(false)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [zoomMode, setZoomMode] = useState<'fit' | 'actual'>('fit')
  const [cdpProbe, setCdpProbe] = useState<{
    readonly status: 'idle' | 'testing' | 'ok' | 'error'
    readonly detailText?: string
  }>({ status: 'idle' })

  const stageRef = useRef<HTMLDivElement | null>(null)
  const imeInputRef = useRef<HTMLInputElement | null>(null)
  const imgRef = useRef<HTMLImageElement | null>(null)
  const pointerDownRef = useRef<{
    readonly clientX: number
    readonly clientY: number
    readonly vpX: number
    readonly vpY: number
    readonly button: 'left' | 'right' | 'middle'
    readonly clickCount: number
  } | null>(null)
  const composingRef = useRef(false)
  const wheelBufferRef = useRef<{ x: number; y: number; dx: number; dy: number } | null>(null)
  const wheelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const snapshot = state.snapshot
  const snapshotUrl = snapshot?.url ?? ''

  // Lazily mount preview stylesheet strictly while at least one tab instance is mounted
  useEffect(() => acquireBrowserPreviewStyles(), [])

  // Keep address bar in sync with active page URL unless user is typing
  useEffect(() => {
    if (!editingUrl) {
      setUrlDraft(snapshotUrl)
    }
  }, [snapshotUrl, editingUrl])

  // Initial snapshot fetch + live SSE stream subscription (closes immediately on unmount!)
  useEffect(() => {
    let active = true
    const abortCtrl = new AbortController()

    void fetchBrowserSnapshot({ fetchFn, signal: abortCtrl.signal }).then(res => {
      if (!active) return
      if (res.ok && res.snapshot) {
        setState(prev => reduceBrowserPreviewState(prev, { type: 'snapshot', snapshot: res.snapshot! }))
      } else if (res.error) {
        setState(prev =>
          reduceBrowserPreviewState(prev, {
            type: 'error',
            message: res.error ?? t('error.networkFailed'),
          }),
        )
      }
    })

    let es: EventSource | null = null
    if (typeof EventSource === 'function') {
      try {
        es = new EventSource(BROWSER_API_PATHS.stream, { withCredentials: true })
        es.onopen = () => {
          if (!active) return
          setState(prev => reduceBrowserPreviewState(prev, { type: 'streamState', state: 'connected' }))
        }
        es.onerror = () => {
          if (!active) return
          setState(prev => reduceBrowserPreviewState(prev, { type: 'streamState', state: 'disconnected' }))
        }
        const handleTypedEvent = (eventType: string) => (ev: Event) => {
          if (!active) return
          const data = (ev as MessageEvent<string>).data
          const parsed = parseBrowserSseEvent(eventType, data)
          if (!parsed) return
          if (parsed.type === 'snapshot') {
            setState(prev => reduceBrowserPreviewState(prev, { type: 'snapshot', snapshot: parsed.data }))
          } else {
            setState(prev => reduceBrowserPreviewState(prev, { type: 'frame', frame: parsed.data }))
          }
        }
        es.addEventListener('snapshot', handleTypedEvent('snapshot'))
        es.addEventListener('frame', handleTypedEvent('frame'))
        es.onmessage = handleTypedEvent('message')
      } catch {
        setState(prev => reduceBrowserPreviewState(prev, { type: 'streamState', state: 'disconnected' }))
      }
    }

    return () => {
      active = false
      abortCtrl.abort()
      if (wheelTimerRef.current !== null) {
        clearTimeout(wheelTimerRef.current)
        wheelTimerRef.current = null
      }
      if (es) {
        es.close()
        es = null
      }
    }
  }, [fetchFn])

  const runAction = async (
    request: BrowserUiActionRequest,
    options?: { readonly silentBusy?: boolean },
  ): Promise<BrowserUiActionResponse> => {
    if (!options?.silentBusy) {
      setBusyAction(request.action)
    }
    try {
      const response = await postBrowserAction(request, { fetchFn })
      setState(prev => reduceBrowserPreviewState(prev, { type: 'actionResponse', response }))
      return response
    } finally {
      if (!options?.silentBusy) {
        setBusyAction(current => (current === request.action ? null : current))
      }
    }
  }

  const handleNavigateSubmit = (ev: FormEvent) => {
    ev.preventDefault()
    const normalized = normalizeInputUrl(urlDraft)
    if (!normalized) return
    setEditingUrl(false)
    setUrlDraft(normalized)
    void runAction({ action: 'navigate', url: normalized })
  }

  const handleTestRemoteCdp = async () => {
    setCdpProbe({ status: 'testing' })
    const response = await runAction({ action: 'testRemoteCdp' })
    if (response.ok) {
      const detail = response.detail ?? {}
      const browserText = typeof detail.browser === 'string' ? detail.browser : ''
      const summary = response.summary || browserText
      setCdpProbe({
        status: 'ok',
        ...(summary ? { detailText: summary } : {}),
      })
    } else {
      setCdpProbe({
        status: 'error',
        ...(response.error ? { detailText: response.error } : {}),
      })
    }
  }

  const resolveViewportSize = () => ({
    width: state.frame?.width ?? snapshot?.viewport.width ?? 1280,
    height: state.frame?.height ?? snapshot?.viewport.height ?? 800,
  })

  const focusInteractiveCanvas = () => {
    if (imeInputRef.current && typeof imeInputRef.current.focus === 'function') {
      imeInputRef.current.focus({ preventScroll: true })
      return
    }
    stageRef.current?.focus()
  }

  const handleImagePointerDown = (ev: PointerEvent<HTMLImageElement>) => {
    if (!imgRef.current) return
    ev.preventDefault()
    focusInteractiveCanvas()
    const vp = resolveViewportSize()
    const pt = scaleCanvasPointerCoords({
      clientX: ev.clientX,
      clientY: ev.clientY,
      rect: imgRef.current.getBoundingClientRect(),
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    })
    if (!pt) return
    const button = ev.button === 2 ? 'right' : ev.button === 1 ? 'middle' : 'left'
    if (button !== 'left') {
      pointerDownRef.current = null
      void runAction({ action: 'clickAt', x: pt.x, y: pt.y, button, clickCount: 1 }, { silentBusy: true })
      return
    }
    pointerDownRef.current = {
      clientX: ev.clientX,
      clientY: ev.clientY,
      vpX: pt.x,
      vpY: pt.y,
      button,
      clickCount: ev.detail >= 2 ? 2 : 1,
    }
  }

  const handleImagePointerUp = (ev: PointerEvent<HTMLImageElement>) => {
    const start = pointerDownRef.current
    pointerDownRef.current = null
    if (!start || !imgRef.current) return
    const vp = resolveViewportSize()
    const endPt = scaleCanvasPointerCoords({
      clientX: ev.clientX,
      clientY: ev.clientY,
      rect: imgRef.current.getBoundingClientRect(),
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    })
    const dist = Math.hypot(ev.clientX - start.clientX, ev.clientY - start.clientY)
    if (endPt && dist >= DRAG_THRESHOLD_PX) {
      void runAction(
        {
          action: 'drag',
          fromX: start.vpX,
          fromY: start.vpY,
          toX: endPt.x,
          toY: endPt.y,
        },
        { silentBusy: true },
      )
      return
    }
    void runAction(
      {
        action: 'clickAt',
        x: endPt?.x ?? start.vpX,
        y: endPt?.y ?? start.vpY,
        button: start.button,
        clickCount: start.clickCount,
      },
      { silentBusy: true },
    )
  }

  const handleImageWheel = (ev: WheelEvent<HTMLImageElement>) => {
    if (!imgRef.current) return
    const vp = resolveViewportSize()
    const pt = scaleCanvasPointerCoords({
      clientX: ev.clientX,
      clientY: ev.clientY,
      rect: imgRef.current.getBoundingClientRect(),
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    })
    if (!pt) return
    const existing = wheelBufferRef.current
    wheelBufferRef.current = {
      x: pt.x,
      y: pt.y,
      dx: (existing?.dx ?? 0) + ev.deltaX,
      dy: (existing?.dy ?? 0) + ev.deltaY,
    }
    if (wheelTimerRef.current === null) {
      wheelTimerRef.current = setTimeout(() => {
        wheelTimerRef.current = null
        const pending = wheelBufferRef.current
        wheelBufferRef.current = null
        if (!pending) return
        void runAction(
          {
            action: 'scroll',
            x: pending.x,
            y: pending.y,
            deltaX: Math.round(pending.dx),
            deltaY: Math.round(pending.dy),
          },
          { silentBusy: true },
        )
      }, 60)
    }
  }

  const handleStageKeyDown = (ev: KeyboardEvent<HTMLElement>) => {
    if (composingRef.current || ev.nativeEvent.isComposing || ev.key === 'Process') {
      return
    }
    if (ev.key === 'Shift' || ev.key === 'Control' || ev.key === 'Alt' || ev.key === 'Meta') {
      return
    }
    // Preserve native paste shortcut so `onPaste` forwards clipboard text cleanly
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'v') {
      return
    }
    if (FORWARDED_SPECIAL_KEYS.has(ev.key)) {
      ev.preventDefault()
      void runAction({ action: 'keyPress', key: ev.key }, { silentBusy: true })
      return
    }
    if (!ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key.length === 1) {
      ev.preventDefault()
      void runAction({ action: 'typeText', text: ev.key }, { silentBusy: true })
    }
  }

  const handleImeCompositionStart = () => {
    composingRef.current = true
  }

  const handleImeCompositionEnd = (ev: CompositionEvent<HTMLInputElement>) => {
    composingRef.current = false
    const committed = ev.data || ev.currentTarget.value
    ev.currentTarget.value = ''
    if (committed) {
      void runAction({ action: 'typeText', text: committed }, { silentBusy: true })
    }
  }

  const handleStagePaste = (ev: ClipboardEvent<HTMLElement>) => {
    const pasted = ev.clipboardData?.getData('text')
    if (!pasted) return
    ev.preventDefault()
    void runAction({ action: 'typeText', text: pasted }, { silentBusy: true })
  }

  const isIdle = !snapshot || snapshot.status === 'idle'
  const isErrorState = snapshot !== null && snapshot.status === 'error'
  const isDisabled = snapshot !== null && snapshot.enabled === false
  const isBusy = busyAction !== null

  // ── Error recovery view (NEVER falsely display "waiting for first frame" on error!) ──
  if (isErrorState) {
    const retryTarget = normalizeInputUrl(urlDraft) || snapshot.url || 'about:blank'
    return (
      <div className={styles.root} data-apsis-browser-preview="error">
        <div className={styles.idleWrap}>
          <div className={styles.idleCard}>
            <div className={styles.idleHeader}>
              <div className={styles.idleTitleRow}>
                {GLOBE_ICON}
                <h3 className={styles.idleTitle}>{t('error.panelTitle')}</h3>
              </div>
              <span className={statusPillClass('error')}>
                <span className={styles.statusDot} />
                {t('status.error')}
              </span>
            </div>

            <p className={styles.idleDesc}>{t('error.panelBody')}</p>

            {(state.error || snapshot.error) && (
              <div
                className={`${styles.noticeBanner} ${styles.noticeBannerInline} ${styles.noticeError}`}
                role="alert"
                data-apsis-browser-error-detail="true"
              >
                {state.error || snapshot.error}
              </div>
            )}

            <div className={styles.idleFooterActions}>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={isDisabled || isBusy}
                data-apsis-browser-action="retry-launch"
                onClick={() => void runAction({ action: 'navigate', url: retryTarget })}
              >
                {t('actions.retryLaunch')}
              </button>
              <button
                type="button"
                className={styles.btn}
                disabled={isBusy}
                data-apsis-browser-action="reset-browser"
                onClick={() => void runAction({ action: 'close' })}
              >
                {t('actions.resetBrowser')}
              </button>
              {snapshot.customCdpConfigured && (
                <button
                  type="button"
                  className={styles.btn}
                  disabled={isBusy || cdpProbe.status === 'testing'}
                  onClick={() => void handleTestRemoteCdp()}
                >
                  {t('actions.testRemoteCdp')}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    )
  }

  // ── Idle view ──
  if (isIdle) {
    return (
      <div className={styles.root} data-apsis-browser-preview="idle">
        <div className={styles.idleWrap}>
          <div className={styles.idleCard}>
            <div className={styles.idleHeader}>
              <div className={styles.idleTitleRow}>
                {GLOBE_ICON}
                <h3 className={styles.idleTitle}>{t('empty.title')}</h3>
              </div>
              <span className={styles.statusPill}>
                <span className={styles.statusDot} />
                {t('status.idle')}
              </span>
            </div>

            <p className={styles.idleDesc}>
              {isDisabled ? t('empty.disabled') : t('empty.description')}
            </p>
            {isDisabled && <p className={styles.idleSubHint}>{t('empty.disabledHint')}</p>}

            <form className={styles.idleForm} onSubmit={handleNavigateSubmit}>
              <input
                type="text"
                className={styles.urlInput}
                value={urlDraft}
                disabled={isDisabled || isBusy}
                onFocus={() => setEditingUrl(true)}
                onBlur={() => setEditingUrl(false)}
                onChange={e => setUrlDraft(e.target.value)}
                placeholder={t('actions.urlPlaceholder')}
                aria-label={t('actions.urlPlaceholder')}
              />
              <button
                type="submit"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={isDisabled || isBusy || urlDraft.trim().length === 0}
              >
                {t('actions.openUrl')}
              </button>
            </form>

            {(!isDisabled || snapshot?.customCdpConfigured) && (
              <div className={styles.idleFooterActions}>
                {!isDisabled && (
                  <button
                    type="button"
                    className={styles.btn}
                    disabled={isBusy}
                    data-apsis-browser-action="open-blank"
                    onClick={() => void runAction({ action: 'navigate', url: 'about:blank' })}
                  >
                    {t('actions.openBlank')}
                  </button>
                )}
                {snapshot?.customCdpConfigured && (
                  <button
                    type="button"
                    className={styles.btn}
                    disabled={isBusy || cdpProbe.status === 'testing'}
                    onClick={() => void handleTestRemoteCdp()}
                  >
                    {t('actions.testRemoteCdp')}
                  </button>
                )}
              </div>
            )}

            {cdpProbe.status !== 'idle' && (
              <div
                className={`${styles.noticeBanner} ${styles.noticeBannerInline} ${
                  cdpProbe.status === 'error' ? styles.noticeError : styles.noticeOk
                }`}
              >
                {cdpProbe.status === 'testing'
                  ? t('cdpTest.testing')
                  : cdpProbe.status === 'ok'
                    ? cdpProbe.detailText
                      ? `${t('cdpTest.ok')}: ${cdpProbe.detailText}`
                      : t('cdpTest.ok')
                    : cdpProbe.detailText
                      ? `${t('cdpTest.failed')}: ${cdpProbe.detailText}`
                      : t('cdpTest.failed')}
              </div>
            )}

            {state.error && (
              <div className={`${styles.noticeBanner} ${styles.noticeBannerInline} ${styles.noticeError}`}>
                {state.error}
              </div>
            )}
          </div>
        </div>
      </div>
    )
  }

  // ── Active view ──
  const tabs = snapshot.tabs
  const frameSrc = state.frame ? `data:${state.frame.mime};base64,${state.frame.data}` : null
  const statusSummary = `${modeLabel(snapshot.mode, t)} · ${statusLabel(snapshot.status, t)}`
  const showExpandedStatusLabel =
    snapshot.status === 'paused_for_human' || snapshot.status === 'error' || snapshot.status === 'starting'

  return (
    <div
      className={styles.root}
      data-apsis-browser-preview={snapshot.status}
      data-apsis-browser-mode={snapshot.mode}
    >
      {/* Row 1: Unified browser tab strip + compact status & action controls */}
      <div className={styles.chromeRow} data-apsis-browser-chrome="true">
        <div className={styles.tabStrip} role="tablist">
          {tabs.map(tab => (
            <div
              key={tab.id}
              className={tab.active ? `${styles.tabChip} ${styles.tabChipActive}` : styles.tabChip}
              role="tab"
              aria-selected={tab.active}
            >
              <button
                type="button"
                className={styles.tabSelectBtn}
                title={tab.title || tab.url || t('tab.untitled')}
                disabled={isBusy}
                onClick={() => void runAction({ action: 'selectTab', tabId: tab.id })}
              >
                {tab.title || tab.url || t('tab.untitled')}
              </button>
              <button
                type="button"
                className={styles.tabCloseBtn}
                aria-label={t('actions.closeTab')}
                title={t('actions.closeTab')}
                disabled={isBusy}
                onClick={() => void runAction({ action: 'closeTab', tabId: tab.id })}
              >
                ×
              </button>
            </div>
          ))}
          <button
            type="button"
            className={styles.tabAddBtn}
            aria-label={t('actions.newTab')}
            title={t('actions.newTab')}
            disabled={isBusy}
            onClick={() => void runAction({ action: 'newTab' })}
          >
            +
          </button>
        </div>

        <div className={styles.chromeActions}>
          <span
            className={
              showExpandedStatusLabel
                ? statusPillClass(snapshot.status)
                : cx(statusPillClass(snapshot.status), styles.statusPillDotOnly)
            }
            title={statusSummary}
            aria-label={statusSummary}
          >
            <span className={styles.statusDot} />
            {showExpandedStatusLabel ? statusLabel(snapshot.status, t) : null}
          </span>

          {!snapshot.pausedForHuman && (
            <button
              type="button"
              className={styles.btn}
              disabled={isBusy}
              onClick={() => void runAction({ action: 'handoff', reason: 'user' })}
            >
              {t('actions.handoff')}
            </button>
          )}

          {snapshot.mode !== 'visible' && (
            <button
              type="button"
              className={styles.iconActionBtn}
              aria-label={
                snapshot.mode === 'remote_cdp' ? t('actions.focusRemote') : t('actions.popOutVisible')
              }
              title={
                snapshot.mode === 'remote_cdp' ? t('actions.focusRemote') : t('actions.popOutVisible')
              }
              disabled={isBusy}
              onClick={() => void runAction({ action: 'popOutVisible' })}
            >
              {POPOUT_ICON}
            </button>
          )}

          <button
            type="button"
            className={`${styles.iconActionBtn} ${styles.btnDanger}`}
            aria-label={t('actions.closeBrowser')}
            title={t('actions.closeBrowser')}
            disabled={isBusy}
            onClick={() => void runAction({ action: 'close' })}
          >
            {CLOSE_BROWSER_ICON}
          </button>
        </div>
      </div>

      {/* Row 2: Compact navigation controls (Back / Forward / Reload) + Editable glass URL bar */}
      <form className={styles.addressBar} onSubmit={handleNavigateSubmit}>
        <div className={styles.navBtns}>
          <button
            type="button"
            className={styles.iconActionBtn}
            aria-label={t('actions.back')}
            title={t('actions.back')}
            disabled={isBusy}
            data-apsis-browser-nav="back"
            onClick={() => void runAction({ action: 'goBack' })}
          >
            {BACK_ICON}
          </button>
          <button
            type="button"
            className={styles.iconActionBtn}
            aria-label={t('actions.forward')}
            title={t('actions.forward')}
            disabled={isBusy}
            data-apsis-browser-nav="forward"
            onClick={() => void runAction({ action: 'goForward' })}
          >
            {FORWARD_ICON}
          </button>
          <button
            type="button"
            className={styles.iconActionBtn}
            aria-label={t('actions.reload')}
            title={t('actions.reload')}
            disabled={isBusy}
            data-apsis-browser-nav="reload"
            onClick={() => void runAction({ action: 'reload' })}
          >
            {RELOAD_ICON}
          </button>
        </div>
        <input
          type="text"
          className={styles.urlInput}
          value={urlDraft}
          disabled={isBusy}
          onFocus={() => setEditingUrl(true)}
          onBlur={() => setEditingUrl(false)}
          onChange={e => setUrlDraft(e.target.value)}
          placeholder={t('actions.urlPlaceholder')}
          aria-label={t('actions.urlPlaceholder')}
        />
        <button
          type="submit"
          className={styles.btn}
          disabled={isBusy || urlDraft.trim().length === 0}
        >
          {t('actions.navigate')}
        </button>
      </form>

      {/* Human handoff banner */}
      {snapshot.pausedForHuman && (
        <div className={styles.handoffBanner} role="status">
          <div className={styles.handoffText}>
            <span className={styles.handoffTitle}>{t('handoff.bannerTitle')}</span>
            <span className={styles.handoffBody}>
              {snapshot.pauseReason === 'visible_window'
                ? t('handoff.reasonVisible')
                : t('handoff.bannerBody')}
            </span>
          </div>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            disabled={isBusy}
            onClick={() => void runAction({ action: 'handback' })}
          >
            {t('actions.finishHandback')}
          </button>
        </div>
      )}

      {/* Error notice */}
      {state.error && (
        <div className={`${styles.noticeBanner} ${styles.noticeError}`} role="alert">
          {state.error}
        </div>
      )}

      {/* Interactive live screencast viewport */}
      <div className={styles.stageWrap}>
        <div
          ref={stageRef}
          tabIndex={0}
          role="region"
          aria-label={t('canvas.ariaLabel')}
          className={cx(
            styles.viewportStage,
            zoomMode === 'actual' && styles.viewportStageActual,
            snapshot.pausedForHuman && styles.viewportStagePaused,
          )}
          data-apsis-browser-zoom={zoomMode}
          onKeyDown={handleStageKeyDown}
          onPaste={handleStagePaste}
          onContextMenu={e => {
            if (frameSrc) e.preventDefault()
          }}
        >
          {/* Visually hidden IME capture input so CJK composition commits cleanly into remote browser */}
          <input
            ref={imeInputRef}
            type="text"
            tabIndex={-1}
            aria-hidden="true"
            className={styles.srOnlyImeInput}
            data-apsis-browser-ime="true"
            onCompositionStart={handleImeCompositionStart}
            onCompositionEnd={handleImeCompositionEnd}
            onKeyDown={handleStageKeyDown}
            onPaste={handleStagePaste}
          />
          {frameSrc ? (
            <img
              ref={imgRef}
              src={frameSrc}
              alt={snapshot.title || snapshot.url || t('tab.title')}
              className={
                zoomMode === 'actual'
                  ? `${styles.frameImage} ${styles.frameImageActual}`
                  : styles.frameImage
              }
              style={
                zoomMode === 'actual'
                  ? {
                      width: `${String(state.frame?.width ?? snapshot.viewport.width)}px`,
                      height: `${String(state.frame?.height ?? snapshot.viewport.height)}px`,
                    }
                  : undefined
              }
              draggable={false}
              onPointerDown={handleImagePointerDown}
              onPointerUp={handleImagePointerUp}
              onWheel={handleImageWheel}
            />
          ) : (
            <div className={styles.stagePlaceholder}>
              {snapshot.status === 'starting' ? t('empty.starting') : t('empty.waitingFrame')}
            </div>
          )}
        </div>

        <div className={styles.stageFooter}>
          <span className={styles.stageFooterText}>
            {state.streamState === 'disconnected'
              ? t('canvas.disconnected')
              : t('canvas.interactionHint')}
          </span>
          <div className={styles.stageFooterControls}>
            <div className={styles.zoomToggle} role="group">
              <button
                type="button"
                className={
                  zoomMode === 'fit'
                    ? `${styles.zoomBtn} ${styles.zoomBtnActive}`
                    : styles.zoomBtn
                }
                aria-pressed={zoomMode === 'fit'}
                data-apsis-browser-zoom-btn="fit"
                onClick={() => setZoomMode('fit')}
              >
                {t('actions.zoomFit')}
              </button>
              <button
                type="button"
                className={
                  zoomMode === 'actual'
                    ? `${styles.zoomBtn} ${styles.zoomBtnActive}`
                    : styles.zoomBtn
                }
                aria-pressed={zoomMode === 'actual'}
                data-apsis-browser-zoom-btn="actual"
                onClick={() => setZoomMode('actual')}
              >
                {t('actions.zoomActual')}
              </button>
            </div>
            <span>
              {String(snapshot.viewport.width)}×{String(snapshot.viewport.height)}
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}
