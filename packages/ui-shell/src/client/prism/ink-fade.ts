/**
 * Clean-room streaming "Ink Character Fade-in" controller using the native
 * CSS Custom Highlight API (`CSS.highlights` + `Highlight` + `Range`).
 *
 * - Zero DOM element wrapping and zero layout reflow during token streaming.
 * - 3-tier progressive opacity (`apsis-ink-1` -> `apsis-ink-2` -> `apsis-ink-3` -> solid).
 * - Strictly 0fps when idle: timer stops automatically once all buckets drain,
 *   and `clear()` / `dispose()` immediately purges all Ranges from `CSS.highlights`.
 * - Safe no-op when `CSS.highlights` is absent or `prefers-reduced-motion: reduce` is active.
 */

export const INK_FADE_HIGHLIGHT_NAMES = Object.freeze([
  'apsis-ink-1',
  'apsis-ink-2',
  'apsis-ink-3',
] as const)

export type InkFadeHighlightName = (typeof INK_FADE_HIGHLIGHT_NAMES)[number]

export interface HighlightSetLike {
  add(range: AbstractRange): unknown
  clear(): void
  readonly size: number
}

export interface HighlightRegistryLike {
  set(name: string, highlight: HighlightSetLike): unknown
  delete(name: string): boolean
  get?(name: string): HighlightSetLike | undefined
}

export interface InkFadeControllerOptions {
  /** Duration between tier promotions in milliseconds. Default: `64`. */
  readonly stepIntervalMs?: number
  /** Explicit reduced-motion override; when omitted, queries `matchMedia`. */
  readonly reducedMotion?: boolean
  /** Injectable highlight registry for deterministic tests (defaults to `CSS.highlights`). */
  readonly registry?: HighlightRegistryLike | null
  /** Injectable Highlight constructor for deterministic tests (defaults to `globalThis.Highlight`). */
  readonly HighlightCtor?: (new () => HighlightSetLike) | null
  /** Injectable Range factory (defaults to `document.createRange()` / `new Range()`). */
  readonly createRange?: () => Range
}

interface TrackedInkSpan {
  readonly node: Text
  readonly start: number
  readonly end: number
  /** Tier index: `0` -> `apsis-ink-1`, `1` -> `apsis-ink-2`, `2` -> `apsis-ink-3`. */
  tier: 0 | 1 | 2
}

const DEFAULT_STEP_INTERVAL_MS = 64
const MAX_ACTIVE_SPANS = 96
const EXCLUDED_CODE_ANCESTOR_SELECTOR = 'pre, code, script, style, svg'

function readMediaReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function resolveDefaultRegistry(): HighlightRegistryLike | null {
  const cssGlobal = (globalThis as { CSS?: { highlights?: HighlightRegistryLike } }).CSS
  const highlights = cssGlobal?.highlights
  if (
    highlights &&
    typeof highlights.set === 'function' &&
    typeof highlights.delete === 'function'
  ) {
    return highlights
  }
  return null
}

function resolveDefaultHighlightCtor(): (new () => HighlightSetLike) | null {
  const ctor = (globalThis as { Highlight?: new () => HighlightSetLike }).Highlight
  return typeof ctor === 'function' ? ctor : null
}

function createDefaultRange(): Range {
  if (typeof document !== 'undefined' && typeof document.createRange === 'function') {
    return document.createRange()
  }
  return new Range()
}

export interface InkFadeController {
  /** Whether CSS Custom Highlight API is active (false when unsupported or reduced-motion). */
  isEnabled(): boolean
  /** Whether the advancement timer is currently running (always false at idle). */
  isRunning(): boolean
  /** Total active spans across all 3 buckets. */
  getActiveCount(): number
  /** Span counts per tier `[tier1, tier2, tier3]`. */
  getBucketCounts(): readonly [number, number, number]
  /** Registers a newly arrived character span `[startOffset, endOffset)` on `textNode`. */
  registerSpan(textNode: Text, startOffset: number, endOffset: number): boolean
  /** Incrementally tracks a streaming `Text` node, registering only newly appended characters. */
  trackTextNode(textNode: Text): number
  /** Advances all active spans by one tier (`1 -> 2 -> 3 -> released`) and syncs `CSS.highlights`. */
  tick(): void
  /** Attaches a MutationObserver to a streaming container and returns a disposer that clears all highlights. */
  observeContainer(container: Element): () => void
  /** Immediately clears all active Ranges & timers (call when stream ends to restore 0fps). */
  clear(): void
  /** Alias for `clear()` marking end of a streaming turn. */
  endStream(): void
  /** Permanently disposes the controller and removes all registered highlight entries. */
  dispose(): void
}

export function createInkFadeController(
  options: InkFadeControllerOptions = {},
): InkFadeController {
  const stepIntervalMs = Math.max(16, Math.round(options.stepIntervalMs ?? DEFAULT_STEP_INTERVAL_MS))
  const reducedMotion = options.reducedMotion ?? readMediaReducedMotion()
  const registry =
    options.registry !== undefined ? options.registry : resolveDefaultRegistry()
  const HighlightCtor =
    options.HighlightCtor !== undefined ? options.HighlightCtor : resolveDefaultHighlightCtor()
  const makeRange = options.createRange ?? createDefaultRange

  const supported = !reducedMotion && registry !== null && HighlightCtor !== null

  let disposed = false
  let timerId: ReturnType<typeof setInterval> | null = null
  const spans: TrackedInkSpan[] = []
  const trackedLengths = new WeakMap<Text, number>()

  let buckets: readonly [HighlightSetLike, HighlightSetLike, HighlightSetLike] | null = null

  const ensureBuckets = (): readonly [HighlightSetLike, HighlightSetLike, HighlightSetLike] | null => {
    if (!supported || disposed || !HighlightCtor) return null
    if (!buckets) {
      buckets = [new HighlightCtor(), new HighlightCtor(), new HighlightCtor()]
    }
    return buckets
  }

  const stopTimer = (): void => {
    if (timerId !== null) {
      clearInterval(timerId)
      timerId = null
    }
  }

  const detachRegistryEntries = (): void => {
    if (buckets) {
      for (const bucket of buckets) {
        bucket.clear()
      }
    }
    if (registry) {
      for (const name of INK_FADE_HIGHLIGHT_NAMES) {
        registry.delete(name)
      }
    }
  }

  const syncHighlights = (): void => {
    if (!supported || disposed || !registry) return
    const currentBuckets = ensureBuckets()
    if (!currentBuckets) return

    for (const bucket of currentBuckets) {
      bucket.clear()
    }

    let writeIdx = 0
    for (let i = 0; i < spans.length; i += 1) {
      const span = spans[i]
      if (!span) continue
      const textLen = typeof span.node.data === 'string' ? span.node.data.length : 0
      if (span.node.isConnected === false || textLen === 0 || span.start >= textLen) {
        continue
      }
      const clampedEnd = Math.min(span.end, textLen)
      if (clampedEnd <= span.start) continue

      try {
        const range = makeRange()
        range.setStart(span.node, span.start)
        range.setEnd(span.node, clampedEnd)
        currentBuckets[span.tier].add(range)
        spans[writeIdx] = span
        writeIdx += 1
      } catch {
        // Ignore stale range bounds if a node mutated mid-frame.
      }
    }
    spans.length = writeIdx

    if (spans.length === 0) {
      stopTimer()
      detachRegistryEntries()
      return
    }

    for (let tier = 0; tier < INK_FADE_HIGHLIGHT_NAMES.length; tier += 1) {
      const name = INK_FADE_HIGHLIGHT_NAMES[tier]!
      const bucket = currentBuckets[tier]!
      if (bucket.size > 0) {
        registry.set(name, bucket)
      } else {
        registry.delete(name)
      }
    }
  }

  const tick = (): void => {
    if (!supported || disposed) return
    if (spans.length === 0) {
      stopTimer()
      detachRegistryEntries()
      return
    }

    let writeIdx = 0
    for (let i = 0; i < spans.length; i += 1) {
      const span = spans[i]
      if (!span) continue
      if (span.tier === 0) {
        span.tier = 1
        spans[writeIdx] = span
        writeIdx += 1
      } else if (span.tier === 1) {
        span.tier = 2
        spans[writeIdx] = span
        writeIdx += 1
      }
      // tier === 2 completes fade-in and drops out cleanly to full opacity
    }
    spans.length = writeIdx
    syncHighlights()
  }

  const ensureTimer = (): void => {
    if (timerId !== null || disposed || !supported) return
    timerId = setInterval(tick, stepIntervalMs)
  }

  const registerSpan = (textNode: Text, startOffset: number, endOffset: number): boolean => {
    if (!supported || disposed) return false
    const textLen = typeof textNode.data === 'string' ? textNode.data.length : 0
    const start = Math.max(0, Math.min(Math.floor(startOffset), textLen))
    const end = Math.max(0, Math.min(Math.floor(endOffset), textLen))
    if (end <= start) return false

    if (spans.length >= MAX_ACTIVE_SPANS) {
      spans.splice(0, spans.length - MAX_ACTIVE_SPANS + 1)
    }
    spans.push({ node: textNode, start, end, tier: 0 })
    syncHighlights()
    if (spans.length > 0) {
      ensureTimer()
    }
    return true
  }

  const trackTextNode = (textNode: Text): number => {
    if (!supported || disposed) return 0
    const currentLen = typeof textNode.data === 'string' ? textNode.data.length : 0
    const prevLen = trackedLengths.get(textNode) ?? 0
    trackedLengths.set(textNode, currentLen)
    if (currentLen <= prevLen) return 0
    const added = registerSpan(textNode, prevLen, currentLen)
    return added ? currentLen - prevLen : 0
  }

  const clear = (): void => {
    stopTimer()
    spans.length = 0
    detachRegistryEntries()
  }

  const isInsideCodeOrIgnored = (node: Node): boolean => {
    const parentEl = node.parentElement
    if (!parentEl || typeof parentEl.closest !== 'function') return false
    return parentEl.closest(EXCLUDED_CODE_ANCESTOR_SELECTOR) !== null
  }

  const seedExistingTextNodes = (root: Element): void => {
    if (typeof document === 'undefined' || typeof document.createTreeWalker !== 'function') return
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let cur = walker.nextNode()
    while (cur) {
      const textNode = cur as Text
      trackedLengths.set(textNode, textNode.data.length)
      cur = walker.nextNode()
    }
  }

  const observeContainer = (container: Element): (() => void) => {
    if (!supported || disposed || typeof MutationObserver === 'undefined') {
      return () => {}
    }

    seedExistingTextNodes(container)

    const observer = new MutationObserver(records => {
      if (disposed) return
      for (const record of records) {
        if (record.type === 'characterData' && record.target.nodeType === Node.TEXT_NODE) {
          const textNode = record.target as Text
          if (!isInsideCodeOrIgnored(textNode)) {
            trackTextNode(textNode)
          }
        } else if (record.type === 'childList') {
          for (const added of Array.from(record.addedNodes)) {
            if (added.nodeType === Node.TEXT_NODE) {
              const textNode = added as Text
              if (!isInsideCodeOrIgnored(textNode)) {
                trackTextNode(textNode)
              }
            } else if (added.nodeType === Node.ELEMENT_NODE && typeof document !== 'undefined') {
              const walker = document.createTreeWalker(added, NodeFilter.SHOW_TEXT)
              let cur = walker.nextNode()
              while (cur) {
                const textNode = cur as Text
                if (!isInsideCodeOrIgnored(textNode)) {
                  trackTextNode(textNode)
                }
                cur = walker.nextNode()
              }
            }
          }
        }
      }
    })

    observer.observe(container, {
      subtree: true,
      childList: true,
      characterData: true,
    })

    let stopped = false
    return () => {
      if (stopped) return
      stopped = true
      observer.disconnect()
      clear()
    }
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    clear()
    buckets = null
  }

  return {
    isEnabled: () => supported && !disposed,
    isRunning: () => timerId !== null,
    getActiveCount: () => spans.length,
    getBucketCounts: () => {
      let c0 = 0
      let c1 = 0
      let c2 = 0
      for (const span of spans) {
        if (span.tier === 0) c0 += 1
        else if (span.tier === 1) c1 += 1
        else c2 += 1
      }
      return [c0, c1, c2] as const
    },
    registerSpan,
    trackTextNode,
    tick,
    observeContainer,
    clear,
    endStream: clear,
    dispose,
  }
}
