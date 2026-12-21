import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import styles from './PrismReading.module.css'

/** Minimum line count for a completed `.md-code-block` to receive a manual sticky fold bar. */
export const LONG_CODE_FOLD_MIN_LINES = 48

const CODE_BLOCK_SELECTOR = '.md-code-block'
const CODE_CONTENT_SELECTOR = '[data-code-block-content]'
const CODE_LINES_HINT_ATTR = 'data-apsis-code-lines-hint'
const STREAMING_ANCESTOR_SELECTOR =
  '[data-streaming="true"], [data-chat-running], [aria-busy="true"]'
const SCROLL_CONTAINER_SELECTOR = '[data-conversation-scroll]'
const OWN_FOLD_ANCESTOR_SELECTOR =
  '[data-apsis-code-fold-bar], [data-apsis-code-fold-fade]'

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

function countLinesNoSplit(raw: string): number {
  const end = raw.endsWith('\n') ? raw.length - 1 : raw.length
  if (end <= 0) return 0
  let count = 1
  for (let i = 0; i < end; i += 1) {
    if (raw.charCodeAt(i) === 10) count += 1
  }
  return count
}

/**
 * Counts source lines inside a `.md-code-block`, preferring an explicit O(1)
 * `data-apsis-code-lines-hint` attribute, then Shiki/CodeBlock `.line` spans,
 * and falling back to zero-allocation newline counting (trimming one trailing newline).
 */
export function countCodeBlockLines(blockEl: Element): number {
  const hintRaw = blockEl.getAttribute(CODE_LINES_HINT_ATTR)
  if (hintRaw !== null && hintRaw.length > 0) {
    const parsed = Number.parseInt(hintRaw, 10)
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed
    }
  }

  const codeEl = blockEl.querySelector('pre code') ?? blockEl.querySelector('pre')
  if (!codeEl) return 0

  const lineSpans = codeEl.querySelectorAll('span.line')
  if (lineSpans.length > 0) {
    return lineSpans.length
  }

  const raw = codeEl.textContent ?? ''
  if (raw.length === 0) return 0
  return countLinesNoSplit(raw)
}

function isOwnFoldNode(node: Node): boolean {
  if (node.nodeType !== 1) return false
  const el = node as Element
  if (
    el.hasAttribute('data-apsis-code-fold-bar') ||
    el.hasAttribute('data-apsis-code-fold-fade') ||
    el.hasAttribute('data-apsis-code-fold-toggle')
  ) {
    return true
  }
  return typeof el.closest === 'function' && el.closest(OWN_FOLD_ANCESTOR_SELECTOR) !== null
}

function isElementCodeBlock(el: Element): boolean {
  if (typeof el.matches === 'function') {
    return el.matches(CODE_BLOCK_SELECTOR)
  }
  return el.classList ? el.classList.contains('md-code-block') : false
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

/**
 * Returns true strictly for `.md-code-block` nodes inside a completed single-chat
 * assistant flow (never Lounge, document previews, or settings/page shells).
 */
export function isSingleChatCodeBlock(blockEl: Element): boolean {
  if (typeof blockEl.closest !== 'function') return false
  if (
    blockEl.closest(
      '[data-apsis-lounge], [data-apsis-page-shell-body], [data-document-markdown], [data-textpreview-body]',
    ) !== null
  ) {
    return false
  }
  return (
    blockEl.closest('[data-chat-flow-kind="assistant-step"], [data-chat-flow]') !== null
  )
}

/**
 * Returns true for `.md-code-block` nodes inside a Lounge group-chat message stream
 * (excluding document previews and text previews).
 */
export function isLoungeChatCodeBlock(blockEl: Element): boolean {
  if (typeof blockEl.closest !== 'function') return false
  if (blockEl.closest('[data-document-markdown], [data-textpreview-body]') !== null) {
    return false
  }
  return (
    blockEl.closest(
      '[data-apsis-lounge-stream], [data-apsis-lounge-message], [data-apsis-lounge]',
    ) !== null
  )
}

/**
 * Returns true for `.md-code-block` nodes inside either a single-chat flow or a Lounge
 * message stream (while keeping document previews and non-Lounge page shells expanded).
 */
export function isChatStreamCodeBlock(blockEl: Element): boolean {
  return isSingleChatCodeBlock(blockEl) || isLoungeChatCodeBlock(blockEl)
}

export interface LongCodeFoldManagerOptions {
  /** Minimum lines required to attach manual folding. Default: `48`. */
  readonly minLines?: number
  /** Whether newly discovered qualifying code blocks start collapsed. Default: `false` (manual opt-in fold). */
  readonly defaultFolded?: boolean
  /** Optional predicate narrowing which qualifying blocks start collapsed when `defaultFolded` is true. */
  readonly shouldDefaultFold?: (blockEl: Element) => boolean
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
  const shouldDefaultFold = options.shouldDefaultFold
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

  const pruneDetachedRecords = (): void => {
    for (const [blockEl] of [...records]) {
      if (!blockEl.isConnected || !rootContainer.contains(blockEl)) {
        unmountRecord(blockEl)
      }
    }
  }

  const enhanceBlock = (blockEl: HTMLElement): void => {
    if (!blockEl.isConnected || !rootContainer.contains(blockEl)) {
      if (records.has(blockEl)) {
        unmountRecord(blockEl)
      }
      return
    }

    if (isCodeBlockStreaming(blockEl)) {
      if (records.has(blockEl)) {
        unmountRecord(blockEl)
      }
      return
    }

    const lines = countCodeBlockLines(blockEl)
    if (lines < minLines) {
      if (records.has(blockEl)) {
        unmountRecord(blockEl)
      }
      return
    }

    const existing = records.get(blockEl)
    if (existing) {
      if (existing.lineCount !== lines) {
        existing.lineCount = lines
        applyRecordVisualState(existing)
      }
      return
    }

    const contentEl =
      blockEl.querySelector<HTMLElement>(CODE_CONTENT_SELECTOR) ??
      blockEl.querySelector<HTMLElement>('pre')
    if (!contentEl) return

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

    const initialFolded = defaultFolded && (shouldDefaultFold ? shouldDefaultFold(blockEl) : true)
    const record: MountedFoldRecord = {
      blockEl,
      contentEl,
      barEl,
      btnEl,
      fadeEl,
      lineCount: lines,
      folded: initialFolded,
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

  let flushRafId: number | null = null
  const pendingBlocks = new Set<HTMLElement>()
  const pendingContainers = new Set<Element>()
  let pendingPrune = false

  const clearPendingQueue = (): void => {
    if (flushRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(flushRafId)
    }
    flushRafId = null
    pendingBlocks.clear()
    pendingContainers.clear()
    pendingPrune = false
  }

  const flushIncremental = (): void => {
    flushRafId = null
    if (disposed || typeof document === 'undefined') {
      pendingBlocks.clear()
      pendingContainers.clear()
      pendingPrune = false
      return
    }
    if (pendingPrune) {
      pendingPrune = false
      pruneDetachedRecords()
    }
    if (pendingContainers.size > 0) {
      const containers = [...pendingContainers]
      pendingContainers.clear()
      for (const container of containers) {
        if (!container.isConnected || !rootContainer.contains(container)) continue
        const found = container.querySelectorAll<HTMLElement>(CODE_BLOCK_SELECTOR)
        for (let i = 0; i < found.length; i += 1) {
          pendingBlocks.add(found[i]!)
        }
      }
    }
    if (pendingBlocks.size > 0) {
      const blocks = [...pendingBlocks]
      pendingBlocks.clear()
      for (const blockEl of blocks) {
        enhanceBlock(blockEl)
      }
    }
  }

  const scheduleIncrementalFlush = (): void => {
    if (disposed) return
    if (typeof requestAnimationFrame === 'function') {
      if (flushRafId === null) {
        flushRafId = requestAnimationFrame(flushIncremental)
      }
    } else {
      flushIncremental()
    }
  }

  const scan = (): number => {
    if (disposed || typeof document === 'undefined') return 0
    clearPendingQueue()
    pruneDetachedRecords()

    const candidates = rootContainer.querySelectorAll<HTMLElement>(CODE_BLOCK_SELECTOR)
    for (let i = 0; i < candidates.length; i += 1) {
      enhanceBlock(candidates[i]!)
    }

    return records.size
  }

  let observer: MutationObserver | null = null
  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(mutations => {
      if (disposed) return
      let hasWork = false

      for (let i = 0; i < mutations.length; i += 1) {
        const m = mutations[i]!
        if (m.type === 'attributes') {
          const target = m.target
          if (target.nodeType !== 1) continue
          const targetEl = target as Element
          if (isOwnFoldNode(targetEl)) continue
          const hostBlock =
            typeof targetEl.closest === 'function'
              ? targetEl.closest<HTMLElement>(CODE_BLOCK_SELECTOR)
              : isElementCodeBlock(targetEl)
                ? (targetEl as HTMLElement)
                : null
          if (hostBlock) {
            pendingBlocks.add(hostBlock)
            hasWork = true
          } else if (
            typeof targetEl.querySelector === 'function' &&
            targetEl.querySelector(CODE_BLOCK_SELECTOR) !== null
          ) {
            pendingContainers.add(targetEl)
            hasWork = true
          }
          continue
        }

        if (m.type === 'childList') {
          // Ignore pure self-injected fold bar/fade mutations
          let hasNonOwnMutation = false
          for (let a = 0; a < m.addedNodes.length; a += 1) {
            if (!isOwnFoldNode(m.addedNodes[a]!)) {
              hasNonOwnMutation = true
              break
            }
          }
          if (!hasNonOwnMutation) {
            for (let r = 0; r < m.removedNodes.length; r += 1) {
              if (!isOwnFoldNode(m.removedNodes[r]!)) {
                hasNonOwnMutation = true
                break
              }
            }
          }
          if (!hasNonOwnMutation) continue

          const target = m.target
          const targetEl = target.nodeType === 1 ? (target as Element) : target.parentElement
          const hostBlock =
            targetEl && typeof targetEl.closest === 'function'
              ? targetEl.closest<HTMLElement>(CODE_BLOCK_SELECTOR)
              : null
          if (hostBlock) {
            pendingBlocks.add(hostBlock)
            hasWork = true
            continue
          }

          // Inspect only newly added Element subtrees; ignore Text-only updates (e.g. telemetry readouts)
          for (let a = 0; a < m.addedNodes.length; a += 1) {
            const added = m.addedNodes[a]!
            if (added.nodeType !== 1 || isOwnFoldNode(added)) continue
            const el = added as Element
            if (isElementCodeBlock(el)) {
              pendingBlocks.add(el as HTMLElement)
              hasWork = true
            } else if (
              el.childNodes.length > 0 &&
              typeof el.querySelectorAll === 'function'
            ) {
              const nested = el.querySelectorAll<HTMLElement>(CODE_BLOCK_SELECTOR)
              for (let n = 0; n < nested.length; n += 1) {
                pendingBlocks.add(nested[n]!)
                hasWork = true
              }
            }
          }

          if (records.size > 0 && !pendingPrune) {
            for (let r = 0; r < m.removedNodes.length; r += 1) {
              const removed = m.removedNodes[r]!
              if (removed.nodeType === 1 && !isOwnFoldNode(removed)) {
                pendingPrune = true
                hasWork = true
                break
              }
            }
          }
        }
      }

      if (hasWork) {
        scheduleIncrementalFlush()
      }
    })
    observer.observe(rootContainer, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-streaming', 'aria-busy', 'data-chat-running'],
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
    clearPendingQueue()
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
