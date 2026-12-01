import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import styles from './PrismReading.module.css'

/** Minimum line count for a completed `.md-code-block` to receive a manual sticky fold bar. */
export const LONG_CODE_FOLD_MIN_LINES = 48

const CODE_BLOCK_SELECTOR = '.md-code-block'
const CODE_CONTENT_SELECTOR = '[data-code-block-content]'
const STREAMING_ANCESTOR_SELECTOR =
  '[data-streaming="true"], [data-chat-running], [aria-busy="true"]'
const SCROLL_CONTAINER_SELECTOR = '[data-conversation-scroll]'

export interface ScrollCompensationInput {
  readonly beforeScrollTop: number
  /** `block.getBoundingClientRect().top - scrollContainer.getBoundingClientRect().top` before toggle. */
  readonly blockTopInViewport: number
  readonly beforeHeight: number
  readonly afterHeight: number
}

/**
 * Pure scroll-position compensator for long code block collapse/expand toggles.
 *
 * - If the code block's top is already at or below the scrollport's top (`blockTopInViewport >= 0`),
 *   keeping `scrollTop` unchanged preserves the top of the block under the reader's gaze.
 * - If the block is completely above the viewport (`blockTopInViewport + beforeHeight <= 0`),
 *   shifting `scrollTop` by `afterHeight - beforeHeight` keeps everything currently visible locked.
 * - If the reader is mid-block (`blockTopInViewport < 0` and block extends into viewport),
 *   collapsing pulls `scrollTop` up by `max(blockTopInViewport, heightDelta)` so the collapsed
 *   block header/preview lands cleanly in view instead of leaving a disorienting jump.
 */
export function computeFoldScrollTopCompensation(input: ScrollCompensationInput): number {
  const { beforeScrollTop, blockTopInViewport, beforeHeight, afterHeight } = input
  if (
    !Number.isFinite(beforeScrollTop) ||
    !Number.isFinite(blockTopInViewport) ||
    !Number.isFinite(beforeHeight) ||
    !Number.isFinite(afterHeight)
  ) {
    return Math.max(0, Number.isFinite(beforeScrollTop) ? beforeScrollTop : 0)
  }

  const heightDelta = afterHeight - beforeHeight
  if (heightDelta === 0 || blockTopInViewport >= 0) {
    return Math.max(0, beforeScrollTop)
  }

  const blockBottomInViewport = blockTopInViewport + beforeHeight
  if (blockBottomInViewport <= 0) {
    return Math.max(0, beforeScrollTop + heightDelta)
  }

  if (heightDelta < 0) {
    // Collapsing while scrolled partway inside the block: compensate without overshooting past block top.
    const adjustment = Math.max(blockTopInViewport, heightDelta)
    return Math.max(0, beforeScrollTop + adjustment)
  }

  // Expanding while block top is above viewport: keep content below anchored.
  return Math.max(0, beforeScrollTop + heightDelta)
}

/**
 * Counts source lines inside a `.md-code-block`, preferring Shiki/CodeBlock `.line` spans
 * and falling back to `<pre>` text newline counting (trimming one trailing newline).
 */
export function countCodeBlockLines(blockEl: Element): number {
  const codeEl = blockEl.querySelector('pre code') ?? blockEl.querySelector('pre')
  if (!codeEl) return 0

  const lineSpans = codeEl.querySelectorAll('span.line')
  if (lineSpans.length > 0) {
    return lineSpans.length
  }

  const raw = codeEl.textContent ?? ''
  if (raw.length === 0) return 0
  const normalized = raw.endsWith('\n') ? raw.slice(0, -1) : raw
  if (normalized.length === 0) return 0
  return normalized.split('\n').length
}

/**
 * Checks whether a code block resides inside an actively streaming / running message.
 */
export function isCodeBlockStreaming(blockEl: Element): boolean {
  if (blockEl.getAttribute('data-streaming') === 'true') return true
  if (typeof blockEl.closest === 'function' && blockEl.closest(STREAMING_ANCESTOR_SELECTOR) !== null) {
    return true
  }
  return false
}

/**
 * Resolves the scroll container governing a code block (preferring `[data-conversation-scroll]`,
 * then the nearest vertically scrollable ancestor).
 */
export function findCodeFoldScrollContainer(
  blockEl: Element,
  explicitContainer?: HTMLElement | null,
): HTMLElement | null {
  if (explicitContainer) return explicitContainer
  if (typeof blockEl.closest === 'function') {
    const convScroll = blockEl.closest<HTMLElement>(SCROLL_CONTAINER_SELECTOR)
    if (convScroll) return convScroll
  }

  let cur: HTMLElement | null = blockEl.parentElement
  while (cur) {
    if (typeof getComputedStyle === 'function') {
      const overflowY = getComputedStyle(cur).overflowY
      if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
        return cur
      }
    }
    if (cur.scrollHeight > cur.clientHeight && cur.clientHeight > 0) {
      return cur
    }
    cur = cur.parentElement
  }
  return null
}

interface MountedFoldRecord {
  readonly blockEl: HTMLElement
  readonly contentEl: HTMLElement
  readonly barEl: HTMLDivElement
  readonly btnEl: HTMLButtonElement
  readonly fadeEl: HTMLDivElement
  readonly onClick: () => void
  lineCount: number
  folded: boolean
}

export interface LongCodeFoldManagerOptions {
  /** Minimum lines required to attach manual folding. Default: `48`. */
  readonly minLines?: number
  /** Whether newly discovered qualifying code blocks start collapsed. Default: `false` (manual opt-in fold). */
  readonly defaultFolded?: boolean
  /** Optional explicit scroll container for scrollTop compensation. */
  readonly scrollContainer?: HTMLElement | null
  /** Optional bilingual translator (defaults to `createShellTranslator()`). */
  readonly t?: ShellTranslate
}

export interface LongCodeFoldController {
  /** Scans the container and mounts/updates fold bars for all completed ≥48-line `.md-code-block`s. */
  scan(): number
  /** Programmatically toggles or sets fold state on an enhanced code block with scroll compensation. */
  setFolded(blockEl: Element, folded: boolean): boolean
  /** Returns currently mounted fold record count. */
  getMountedCount(): number
  /** Disconnects observer and removes 100% of injected DOM nodes, attributes, and listeners. */
  dispose(): void
}

/**
 * Mounts manual sticky folding controls onto completed `.md-code-block` elements with `>= 48` lines
 * inside `rootContainer`. Preserves native sticky `[data-code-block-banner]` by clipping only
 * `[data-code-block-content]` and sticking the fold bar at `bottom: 0`. Compensates `scrollTop`
 * on collapse/expand so the reader's viewport never jumps, and tears down cleanly on `dispose()`.
 */
export function attachLongCodeFoldManager(
  rootContainer: Element,
  options: LongCodeFoldManagerOptions = {},
): LongCodeFoldController {
  const minLines = Math.max(1, Math.floor(options.minLines ?? LONG_CODE_FOLD_MIN_LINES))
  const defaultFolded = Boolean(options.defaultFolded)
  const t = options.t ?? createShellTranslator()

  const records = new Map<HTMLElement, MountedFoldRecord>()
  let disposed = false

  const applyRecordVisualState = (record: MountedFoldRecord): void => {
    record.blockEl.setAttribute('data-apsis-code-folded', record.folded ? 'true' : 'false')
    record.blockEl.setAttribute('data-apsis-code-lines', String(record.lineCount))
    record.btnEl.setAttribute('aria-expanded', record.folded ? 'false' : 'true')
    record.btnEl.textContent = record.folded
      ? t('code.fold.expand', { lines: record.lineCount })
      : t('code.fold.collapse', { lines: record.lineCount })

    if (record.folded) {
      if (styles.codeContentFolded) {
        record.contentEl.classList.add(styles.codeContentFolded)
      }
      record.contentEl.setAttribute('data-apsis-code-content-folded', 'true')
      if (!record.fadeEl.isConnected) {
        record.contentEl.appendChild(record.fadeEl)
      }
    } else {
      if (styles.codeContentFolded) {
        record.contentEl.classList.remove(styles.codeContentFolded)
      }
      record.contentEl.removeAttribute('data-apsis-code-content-folded')
      if (record.fadeEl.isConnected) {
        record.fadeEl.remove()
      }
    }
  }

  const toggleRecordWithCompensation = (record: MountedFoldRecord, nextFolded: boolean): void => {
    if (record.folded === nextFolded) return
    const scrollContainer = findCodeFoldScrollContainer(record.blockEl, options.scrollContainer)
    const beforeScrollTop = scrollContainer ? scrollContainer.scrollTop : 0
    const beforeBlockRect = record.blockEl.getBoundingClientRect()
    const scrollRect = scrollContainer ? scrollContainer.getBoundingClientRect() : null
    const blockTopInViewport = scrollRect ? beforeBlockRect.top - scrollRect.top : beforeBlockRect.top
    const beforeHeight = beforeBlockRect.height

    record.folded = nextFolded
    applyRecordVisualState(record)

    if (scrollContainer) {
      const afterHeight = record.blockEl.getBoundingClientRect().height
      const compensated = computeFoldScrollTopCompensation({
        beforeScrollTop,
        blockTopInViewport,
        beforeHeight,
        afterHeight,
      })
      scrollContainer.scrollTop = compensated
    }
  }

  const unmountRecord = (blockEl: HTMLElement): void => {
    const record = records.get(blockEl)
    if (!record) return
    records.delete(blockEl)
    record.btnEl.removeEventListener('click', record.onClick)
    record.barEl.remove()
    record.fadeEl.remove()
    if (styles.codeContentFolded) {
      record.contentEl.classList.remove(styles.codeContentFolded)
    }
    record.contentEl.removeAttribute('data-apsis-code-content-folded')
    record.blockEl.removeAttribute('data-apsis-code-fold-enhanced')
    record.blockEl.removeAttribute('data-apsis-code-folded')
    record.blockEl.removeAttribute('data-apsis-code-lines')
  }

  const scan = (): number => {
    if (disposed || typeof document === 'undefined') return 0

    // Clean up detached records first.
    for (const [blockEl] of [...records]) {
      if (!blockEl.isConnected || !rootContainer.contains(blockEl)) {
        unmountRecord(blockEl)
      }
    }

    const candidates = Array.from(rootContainer.querySelectorAll<HTMLElement>(CODE_BLOCK_SELECTOR))
    for (const blockEl of candidates) {
      if (isCodeBlockStreaming(blockEl)) {
        if (records.has(blockEl)) {
          unmountRecord(blockEl)
        }
        continue
      }

      const lines = countCodeBlockLines(blockEl)
      if (lines < minLines) {
        if (records.has(blockEl)) {
          unmountRecord(blockEl)
        }
        continue
      }

      const existing = records.get(blockEl)
      if (existing) {
        if (existing.lineCount !== lines) {
          existing.lineCount = lines
          applyRecordVisualState(existing)
        }
        continue
      }

      const contentEl =
        blockEl.querySelector<HTMLElement>(CODE_CONTENT_SELECTOR) ??
        blockEl.querySelector<HTMLElement>('pre')
      if (!contentEl) continue

      const barEl = document.createElement('div')
      barEl.className = styles.codeFoldBar ?? ''
      barEl.setAttribute('data-apsis-code-fold-bar', 'true')

      const btnEl = document.createElement('button')
      btnEl.type = 'button'
      btnEl.className = styles.codeFoldBtn ?? ''
      btnEl.setAttribute('data-apsis-code-fold-toggle', 'true')

      const fadeEl = document.createElement('div')
      fadeEl.className = styles.codeFadeMask ?? ''
      fadeEl.setAttribute('data-apsis-code-fold-fade', 'true')
      fadeEl.setAttribute('aria-hidden', 'true')

      const record: MountedFoldRecord = {
        blockEl,
        contentEl,
        barEl,
        btnEl,
        fadeEl,
        lineCount: lines,
        folded: defaultFolded,
        onClick: () => {
          toggleRecordWithCompensation(record, !record.folded)
        },
      }

      btnEl.addEventListener('click', record.onClick)
      barEl.appendChild(btnEl)
      blockEl.setAttribute('data-apsis-code-fold-enhanced', 'true')
      blockEl.appendChild(barEl)

      records.set(blockEl, record)
      applyRecordVisualState(record)
    }

    return records.size
  }

  let observer: MutationObserver | null = null
  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(() => {
      if (!disposed) {
        scan()
      }
    })
    observer.observe(rootContainer, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-streaming', 'aria-busy'],
    })
  }

  scan()

  const setFolded = (blockEl: Element, folded: boolean): boolean => {
    const record = records.get(blockEl as HTMLElement)
    if (!record) return false
    toggleRecordWithCompensation(record, folded)
    return true
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    observer?.disconnect()
    observer = null
    for (const [blockEl] of [...records]) {
      unmountRecord(blockEl)
    }
    records.clear()
  }

  return {
    scan,
    setFolded,
    getMountedCount: () => records.size,
    dispose,
  }
}
