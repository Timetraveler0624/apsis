import {
  createElement,
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from 'react'
import { MEDIA_LIMIT, mediaCandidate, mediaMime } from '@apsis-ai/core-infra/media'
import type { ShellTranslate } from '../i18n.js'
import { checkMedia, MediaHint, type MediaError } from './MediaHint.js'

export const CONVERSATION_INPUT_ATTACHMENTS_SLOT = 'conversation.input.attachments'
export const APSIS_SCOPED_ATTACHMENTS_SLOT_ID = 'apsis-scoped-attachments'

const DROP_SCOPE_SELECTOR = '[data-apsis-drop-scope]'
const EMPTY_RECORD: Readonly<Record<string, unknown>> = Object.freeze({})

export interface StoredAttachmentEntryLike {
  readonly component?: unknown
  readonly options?: {
    readonly id?: string
    readonly key?: string
    readonly priority?: number
  }
  readonly inject?: ((...args: never[]) => Record<string, unknown>) | undefined
  readonly locale?: string | undefined
}

export interface ScopedAttachmentsSlotRegistryLike {
  register(
    options: {
      readonly name: string
      readonly id?: string
      readonly priority?: number
      readonly locale?: string
    },
    component: (props: never) => ReactNode,
  ): () => void
  inject?(slotName: string, callback: () => () => void): () => void
  entries?(slotName: string): readonly StoredAttachmentEntryLike[]
  entriesOfSlot?(slotName: string): readonly StoredAttachmentEntryLike[]
  subscribe?(slotName: string, fn: () => void): () => void
}

export interface ScopedAttachmentsContextLike {
  readonly slots: ScopedAttachmentsSlotRegistryLike
  get?(name: string): unknown
}

export interface DropEventLike {
  readonly target: EventTarget | null
  readonly defaultPrevented: boolean
}

function toClosestElement(target: EventTarget | null): Element | null {
  if (!target || typeof target !== 'object') return null
  const maybeEl = target as Partial<Element> & {
    readonly parentElement?: Element | null
    readonly parentNode?: Node | null
  }
  if (typeof maybeEl.closest === 'function') return maybeEl as Element
  if (maybeEl.parentElement && typeof maybeEl.parentElement.closest === 'function') {
    return maybeEl.parentElement
  }
  const parentNode = maybeEl.parentNode as Partial<Element> | null | undefined
  if (parentNode && typeof parentNode.closest === 'function') {
    return parentNode as Element
  }
  return null
}

/**
 * Resolves the closest marked Apsis drop-scope container (`main`, `atlas-window`, `btw`, `lounge`)
 * for any DOM `EventTarget` (including `#text` nodes).
 */
export function resolveTargetDropScope(target: EventTarget | null): Element | null {
  const el = toClosestElement(target)
  if (!el) return null
  return el.closest(DROP_SCOPE_SELECTOR)
}

/**
 * Returns `true` when the anchor node is detached or has any hidden, inert, Atlas/Page-obscured,
 * or Atlas-backdrop ancestor. Walks ancestors via `parentNode` directly so a `hidden` attribute
 * on an anchor sentinel itself never produces a false positive.
 */
export function isNodeDropInactive(anchor: Element | null): boolean {
  if (!anchor) return true
  if ('isConnected' in anchor && anchor.isConnected === false) return true
  let cur: Node | null = anchor
  while (cur) {
    const el = cur as Partial<Element> & { readonly parentNode?: Node | null }
    const isSelfAnchor = cur === anchor && el.getAttribute?.('data-apsis-attachment-scope-anchor') === 'true'
    if (typeof el.hasAttribute === 'function' && typeof el.getAttribute === 'function') {
      if (
        (!isSelfAnchor && el.hasAttribute('hidden')) ||
        el.hasAttribute('inert') ||
        el.getAttribute('data-apsis-drop-inactive') === 'true' ||
        el.getAttribute('data-apsis-atlas-backdrop') === 'true'
      ) {
        return true
      }
    }
    cur = el.parentNode ?? null
  }
  return false
}

/**
 * Pure cross-window drop routing predicate:
 * - Rejects inactive/hidden/inert anchors (`main` behind Atlas/Page/Focus-Lounge, hidden tabs, etc.).
 * - Rejects drops already handled/prevented before reaching `document` or targeting a `lounge` scope.
 * - Routes explicit drops inside a marked scope (`main`, `atlas-window`, `btw`) EXCLUSIVELY to that
 *   exact scope element (including unfocused tiled Atlas floating windows).
 * - Routes empty-background drops (`hitScope === null`) only to active visible `main` or the
 *   currently focused `atlas-window`.
 */
export function isDropScopeEligibleForNode(
  anchor: Element | null,
  dropEvent: DropEventLike | null | undefined,
): boolean {
  if (!anchor || isNodeDropInactive(anchor)) return false
  if (!dropEvent) return true
  if (dropEvent.defaultPrevented) return false

  const hitScope = resolveTargetDropScope(dropEvent.target)
  if (hitScope?.getAttribute('data-apsis-drop-scope') === 'lounge') {
    return false
  }

  const myScope = resolveTargetDropScope(anchor)
  if (!myScope) return false

  if (hitScope !== null) {
    return myScope === hitScope
  }

  const myKind = myScope.getAttribute('data-apsis-drop-scope')
  if (myKind === 'main') return true
  if (myKind === 'atlas-window') {
    return myScope.getAttribute('data-focused') === 'true'
  }
  return false
}

// ---------------------------------------------------------------------------
// Ref-counted Document Drag/Drop Router (zero residue on last unmount)
// ---------------------------------------------------------------------------

interface MountedAttachmentInstance {
  getAnchor(): HTMLElement | null
  getCanAcceptDrop(): boolean
  getComposerCard(): Element | null
  intakeFiles(files: readonly File[], directories?: ReadonlySet<File>): void
  clearError(): void
}

interface ActiveDropSnapshot {
  readonly token: number
  readonly event: Event
  readonly target: EventTarget | null
  handledBeforeDocument: boolean
  cleanupTimer: ReturnType<typeof setTimeout> | null
}

interface DragHoverSnapshot {
  readonly active: boolean
  readonly hasEligibleTarget: boolean
  readonly targetCanAcceptDrop: boolean
}

const IDLE_HOVER_SNAPSHOT: DragHoverSnapshot = Object.freeze({
  active: false,
  hasEligibleTarget: false,
  targetCanAcceptDrop: false,
})

const mountedInstances = new Set<MountedAttachmentInstance>()
const hoverSubscribers = new Set<() => void>()
const replayingPasteEvents = new WeakSet<Event>()

let lastFocusedInstance: MountedAttachmentInstance | null = null
let activeDropSnapshot: ActiveDropSnapshot | null = null
let nextDropToken = 0
let hoverSnapshot: DragHoverSnapshot = IDLE_HOVER_SNAPSHOT
let dshOverlayMayBeOpen = false
let synthesizingDragEnd = false
let trackerTeardown: (() => void) | null = null

function publishHoverSnapshot(next: DragHoverSnapshot): void {
  if (
    hoverSnapshot.active === next.active &&
    hoverSnapshot.hasEligibleTarget === next.hasEligibleTarget &&
    hoverSnapshot.targetCanAcceptDrop === next.targetCanAcceptDrop
  ) {
    return
  }
  hoverSnapshot = next
  for (const listener of [...hoverSubscribers]) {
    try {
      listener()
    } catch {
      // Isolate subscriber errors.
    }
  }
}

function getHoverSnapshot(): DragHoverSnapshot {
  return hoverSnapshot
}

function subscribeHoverSnapshot(listener: () => void): () => void {
  hoverSubscribers.add(listener)
  return () => {
    hoverSubscribers.delete(listener)
  }
}

function isFileDragEvent(event: Event): boolean {
  const dt = (event as { readonly dataTransfer?: DataTransfer | null }).dataTransfer
  if (!dt || !dt.types) return false
  try {
    const types = Array.from(dt.types)
    return types.includes('Files') || types.some(type => type.includes('file-drag'))
  } catch {
    return false
  }
}

function resolveEligibleMountedInstance(
  target: EventTarget | null,
  defaultPrevented: boolean,
): MountedAttachmentInstance | null {
  const dropView: DropEventLike = { target, defaultPrevented }
  for (const instance of mountedInstances) {
    if (isDropScopeEligibleForNode(instance.getAnchor(), dropView)) {
      return instance
    }
  }
  return null
}

const EDITABLE_TARGET_SELECTOR = 'input, textarea, select, [contenteditable]'
const MODAL_OVERLAY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-menu-popup], [aria-modal="true"], dialog[open]'
const DOCUMENT_FOREGROUND_OVERLAY_SELECTOR =
  '[aria-modal="true"], dialog[open], [data-menu-popup], [role="menu"], [role="listbox"]'

function extractClipboardFiles(data: DataTransfer): {
  readonly files: File[]
  readonly directories: ReadonlySet<File>
} {
  // Mirror DSH `clipboardFiles()` verbatim: inspect `data.items` first so directory entries
  // (`webkitGetAsEntry()?.isDirectory`) are preserved for both desktop and browser handlers.
  const files: File[] = []
  const directories = new Set<File>()
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file') continue
    const file = item.getAsFile()
    if (file === null) continue
    files.push(file)
    const entry =
      typeof (item as { webkitGetAsEntry?: () => { isDirectory?: boolean } | null })
        .webkitGetAsEntry === 'function'
        ? (item as { webkitGetAsEntry: () => { isDirectory?: boolean } | null }).webkitGetAsEntry()
        : null
    if (entry?.isDirectory === true) {
      directories.add(file)
    }
  }
  if (files.length === 0) {
    for (const file of Array.from(data.files ?? [])) {
      files.push(file)
    }
  }
  return { files, directories }
}

function isEditableElement(target: EventTarget | null): Element | null {
  const el = toClosestElement(target)
  if (!el || typeof el.closest !== 'function') return null
  const hit = el.closest(EDITABLE_TARGET_SELECTOR)
  if (!hit) return null
  if (hit.getAttribute?.('contenteditable') === 'false') return null
  return hit
}

function getTopForegroundOverlay(doc: Document): Element | null {
  if (typeof doc.querySelectorAll === 'function') {
    const overlays = Array.from(doc.querySelectorAll(DOCUMENT_FOREGROUND_OVERLAY_SELECTOR))
    return overlays.length > 0 ? overlays[overlays.length - 1]! : null
  }
  if (typeof doc.querySelector === 'function') {
    return doc.querySelector(DOCUMENT_FOREGROUND_OVERLAY_SELECTOR)
  }
  return null
}

function isBlockedByForegroundModal(
  target: EventTarget | null,
  doc: Document,
  candidateCard?: Element | null,
): boolean {
  const el = toClosestElement(target)
  if (
    el &&
    typeof el.closest === 'function' &&
    el.closest(MODAL_OVERLAY_SELECTOR) &&
    (!candidateCard || !el.closest(MODAL_OVERLAY_SELECTOR)?.contains(candidateCard))
  ) {
    return true
  }
  const topOverlay = getTopForegroundOverlay(doc)
  if (topOverlay && (!candidateCard || !topOverlay.contains(candidateCard))) {
    return true
  }
  return false
}

function resolvePasteInstance(
  target: EventTarget | null,
  doc: Document,
): {
  readonly instance: MountedAttachmentInstance | null
  readonly insideCard: boolean
  readonly blockDshFallback: boolean
} {
  const el = toClosestElement(target)
  const hitCard = el && typeof el.closest === 'function' ? el.closest('[data-composer-card]') : null
  if (hitCard) {
    if (!isEditableElement(target) && isBlockedByForegroundModal(target, doc, hitCard)) {
      return { instance: null, insideCard: false, blockDshFallback: true }
    }
    for (const instance of mountedInstances) {
      if (instance.getComposerCard() === hitCard && !isNodeDropInactive(instance.getAnchor())) {
        return {
          instance: instance.getCanAcceptDrop() ? instance : null,
          insideCard: true,
          blockDshFallback: true,
        }
      }
    }
    return { instance: null, insideCard: true, blockDshFallback: false }
  }
  // Never steal clipboard pastes aimed at editable inputs outside our composer card
  // (Lounge composer textarea, Settings, Memory, modal textboxes).
  if (isEditableElement(target)) {
    return { instance: null, insideCard: false, blockDshFallback: false }
  }
  // Non-editable pastes inside Lounge (e.g. Atlas Lounge titlebar/transcript) must neither route
  // to a background single-chat composer nor bubble to DSH's document paste fallback.
  const hitScope = resolveTargetDropScope(target)
  if (hitScope?.getAttribute('data-apsis-drop-scope') === 'lounge') {
    return { instance: null, insideCard: false, blockDshFallback: true }
  }
  // Never route non-editable paste events through an open foreground modal/menu/popup (even when focus
  // stays on the trigger button outside the popup) to a background composer.
  if (isBlockedByForegroundModal(target, doc)) {
    return { instance: null, insideCard: false, blockDshFallback: true }
  }
  // Always prioritize the explicit drop-scope under `target` (or currently focused Atlas window / main)
  // before falling back to `lastFocusedInstance`, so switching windows via titlebar (including into a
  // window whose composer failed to mount) never routes pastes back to a previously focused sibling (`P2-06`).
  const eligible = resolveEligibleMountedInstance(target, false)
  if (eligible) {
    return {
      instance: eligible.getCanAcceptDrop() ? eligible : null,
      insideCard: false,
      blockDshFallback: true,
    }
  }
  const hasFocusedScope =
    typeof doc.querySelector === 'function' &&
    doc.querySelector('[data-apsis-drop-scope][data-focused="true"]') !== null
  if (hitScope !== null || hasFocusedScope) {
    return { instance: null, insideCard: false, blockDshFallback: true }
  }
  if (
    lastFocusedInstance &&
    mountedInstances.has(lastFocusedInstance) &&
    !isNodeDropInactive(lastFocusedInstance.getAnchor()) &&
    lastFocusedInstance.getCanAcceptDrop()
  ) {
    return { instance: lastFocusedInstance, insideCard: false, blockDshFallback: true }
  }
  return { instance: null, insideCard: false, blockDshFallback: true }
}

function replayPlainTextPaste(
  target: EventTarget | null,
  plainText: string,
  htmlText: string,
): void {
  if (!plainText && !htmlText) return
  const editable = isEditableElement(target)
  if (!editable) return
  const maybeInput = editable as Partial<HTMLTextAreaElement> & {
    dispatchEvent?(ev: Event): boolean
  }
  if (
    typeof maybeInput.setRangeText === 'function' &&
    (editable.tagName === 'TEXTAREA' || editable.tagName === 'INPUT')
  ) {
    const start = maybeInput.selectionStart ?? (maybeInput.value?.length ?? 0)
    const end = maybeInput.selectionEnd ?? start
    maybeInput.setRangeText(plainText, start, end, 'end')
    if (typeof Event === 'function' && typeof maybeInput.dispatchEvent === 'function') {
      maybeInput.dispatchEvent(new Event('input', { bubbles: true }))
    }
    return
  }
  // Lexical / contenteditable composers consume synthetic `ClipboardEvent` via `instanceof ClipboardEvent`.
  if (typeof editable.dispatchEvent !== 'function') return
  let synthetic: Event | null = null
  if (typeof ClipboardEvent === 'function' && typeof DataTransfer === 'function') {
    try {
      const dt = new DataTransfer()
      if (plainText) dt.setData('text/plain', plainText)
      if (htmlText) dt.setData('text/html', htmlText)
      synthetic = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      })
    } catch {
      synthetic = null
    }
  }
  if (!synthetic) {
    const EventCtor =
      typeof ClipboardEvent === 'function'
        ? ClipboardEvent
        : typeof Event === 'function'
          ? Event
          : null
    if (!EventCtor) return
    const types: string[] = []
    if (plainText) types.push('text/plain')
    if (htmlText) types.push('text/html')
    const textOnlyClipboard = {
      files: [] as unknown as FileList,
      items: [] as unknown as DataTransferItemList,
      types,
      getData(format: string): string {
        if (format === 'text/plain' || format === 'Text') return plainText
        if (format === 'text/html') return htmlText
        return ''
      },
    }
    synthetic = new EventCtor('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(synthetic, 'clipboardData', {
      configurable: true,
      value: textOnlyClipboard,
    })
  }
  replayingPasteEvents.add(synthetic)
  try {
    editable.dispatchEvent(synthetic)
  } finally {
    replayingPasteEvents.delete(synthetic)
  }
}

function resetDshOverlayIfNeeded(win: Window | null): void {
  if (!dshOverlayMayBeOpen) return
  dshOverlayMayBeOpen = false
  if (!win || typeof win.dispatchEvent !== 'function' || typeof Event !== 'function') return
  synthesizingDragEnd = true
  try {
    win.dispatchEvent(new Event('dragend'))
  } catch {
    // Ignore synthetic dragend failures in minimal environments.
  } finally {
    synthesizingDragEnd = false
  }
}

function clearActiveDropSnapshot(expected?: ActiveDropSnapshot): void {
  const current = activeDropSnapshot
  if (!current) return
  if (expected && current !== expected) return
  if (current.cleanupTimer !== null) {
    clearTimeout(current.cleanupTimer)
    current.cleanupTimer = null
  }
  activeDropSnapshot = null
}

function scheduleDropCleanup(snapshot: ActiveDropSnapshot): void {
  // Macrotask fallback (`setTimeout(..., 0)`), never `queueMicrotask`: under the HTML Living
  // Standard, browsers run a microtask checkpoint between individual native event listeners
  // whenever the JS call stack empties, which would clear `activeDropSnapshot` between `document`
  // capture `drop` and DSH's `document` bubble `drop` listener (`R6-P1-01`).
  snapshot.cleanupTimer = setTimeout(() => {
    snapshot.cleanupTimer = null
    clearActiveDropSnapshot(snapshot)
  }, 0)
}

function installGlobalDropTracker(): (() => void) | null {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
    return null
  }
  const doc = document
  const body = doc.body
  const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null)

  const handleDragHoverCapture = (event: Event): void => {
    if (!isFileDragEvent(event)) return
    const eligible = resolveEligibleMountedInstance(event.target, false)
    if (eligible) {
      dshOverlayMayBeOpen = true
      publishHoverSnapshot({
        active: true,
        hasEligibleTarget: true,
        targetCanAcceptDrop: eligible.getCanAcceptDrop(),
      })
    } else {
      publishHoverSnapshot({
        active: true,
        hasEligibleTarget: false,
        targetCanAcceptDrop: false,
      })
      resetDshOverlayIfNeeded(win)
    }
  }

  const handleDragLeaveCapture = (event: Event): void => {
    if (!isFileDragEvent(event)) return
    const dragEv = event as DragEvent
    const leftViewport =
      win !== null &&
      typeof dragEv.clientX === 'number' &&
      typeof dragEv.clientY === 'number' &&
      (dragEv.clientX <= 0 ||
        dragEv.clientY <= 0 ||
        dragEv.clientX >= win.innerWidth ||
        dragEv.clientY >= win.innerHeight)
    if ((event.target === doc.documentElement || event.target === doc.body) && leftViewport) {
      dshOverlayMayBeOpen = false
      publishHoverSnapshot(IDLE_HOVER_SNAPSHOT)
    }
  }

  const handleDropCapture = (event: Event): void => {
    clearActiveDropSnapshot()
    nextDropToken += 1
    const snapshot: ActiveDropSnapshot = {
      token: nextDropToken,
      event,
      target: event.target,
      handledBeforeDocument: Boolean(event.defaultPrevented),
      cleanupTimer: null,
    }
    activeDropSnapshot = snapshot
    dshOverlayMayBeOpen = false
    publishHoverSnapshot(IDLE_HOVER_SNAPSHOT)
    scheduleDropCleanup(snapshot)
  }

  // Runs strictly AFTER React #root synthetic handlers (e.g. LoungeComposer) and BEFORE
  // `document` bubble listeners installed by DSH `ComposerAttachments`.
  const handleBodyBubbleDrag = (event: Event): void => {
    if (!isFileDragEvent(event)) return
    const hitScope = resolveTargetDropScope(event.target)
    const isLoungeHit = hitScope?.getAttribute('data-apsis-drop-scope') === 'lounge'
    if (isLoungeHit || !resolveEligibleMountedInstance(event.target, Boolean(event.defaultPrevented))) {
      if (event.type !== 'dragleave') {
        event.stopPropagation()
      }
      resetDshOverlayIfNeeded(win)
    }
  }

  const handleBodyBubbleDrop = (event: Event): void => {
    if (activeDropSnapshot && activeDropSnapshot.event === event && event.defaultPrevented) {
      activeDropSnapshot.handledBeforeDocument = true
    }
    const hitScope = resolveTargetDropScope(event.target)
    const isLoungeHit = hitScope?.getAttribute('data-apsis-drop-scope') === 'lounge'
    if (isLoungeHit) {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  const handleWindowBubbleDragOver = (event: Event): void => {
    if (!isFileDragEvent(event)) return
    const hitScope = resolveTargetDropScope(event.target)
    if (hitScope?.getAttribute('data-apsis-drop-scope') === 'lounge') return
    const eligible = resolveEligibleMountedInstance(event.target, false)
    const dt = (event as { readonly dataTransfer?: DataTransfer | null }).dataTransfer
    if (eligible && dt) {
      try {
        dt.dropEffect = eligible.getCanAcceptDrop() ? 'copy' : 'none'
      } catch {
        // Ignore read-only dataTransfer in synthetic environments.
      }
    }
  }

  const handleWindowDragEnd = (): void => {
    if (synthesizingDragEnd) return
    dshOverlayMayBeOpen = false
    publishHoverSnapshot(IDLE_HOVER_SNAPSHOT)
  }

  const handleWindowDropEnd = (event: Event): void => {
    if (activeDropSnapshot && activeDropSnapshot.event === event) {
      clearActiveDropSnapshot(activeDropSnapshot)
    }
  }

  const handleDocumentFocusInCapture = (event: Event): void => {
    const el = toClosestElement(event.target)
    const card = el && typeof el.closest === 'function' ? el.closest('[data-composer-card]') : null
    if (!card) return
    for (const instance of mountedInstances) {
      if (instance.getComposerCard() === card && !isNodeDropInactive(instance.getAnchor())) {
        lastFocusedInstance = instance
        break
      }
    }
  }

  const handleDocumentPasteCapture = (event: Event): void => {
    if (event.defaultPrevented || replayingPasteEvents.has(event)) return
    const clipEv = event as ClipboardEvent
    const data = clipEv.clipboardData
    if (!data) return
    const { files, directories } = extractClipboardFiles(data)
    if (files.length === 0) return
    const isMediaOrOversize = files.some(
      file => !directories.has(file) && (mediaCandidate(file.name, file.type) || file.size > MEDIA_LIMIT),
    )
    const { instance, insideCard, blockDshFallback } = resolvePasteInstance(event.target, doc)
    if (!instance) {
      // Whenever paste targets a blocked surface (foreground modal/menu/popup, Lounge titlebar,
      // disabled/unmounted focused Atlas window), block DSH's document fallback for ALL files
      // (including PNG screenshots and plain files) so nothing leaks into a background single chat.
      if (blockDshFallback) {
        event.preventDefault()
        if (typeof event.stopImmediatePropagation === 'function') {
          event.stopImmediatePropagation()
        } else {
          event.stopPropagation()
        }
      }
      return
    }
    // Inside a composer card, let DSH's own editor paste handler process ordinary non-media files
    // (preserving native Lexical mixed text+image handling); for non-editable document-level pastes
    // outside a card, route ALL files (PNG/TXT/folders/media) directly to the resolved target window
    // so DSH's document fallback never misdelivers them to a stale previously-focused sibling window (`P2-06`).
    if (!isMediaOrOversize && insideCard) {
      instance.clearError()
      return
    }
    const plainText = typeof data.getData === 'function' ? data.getData('text/plain') : ''
    const htmlText = typeof data.getData === 'function' ? data.getData('text/html') : ''
    event.preventDefault()
    if (typeof event.stopImmediatePropagation === 'function') {
      event.stopImmediatePropagation()
    } else {
      event.stopPropagation()
    }
    instance.intakeFiles(files, directories.size > 0 ? directories : undefined)
    if (insideCard && (plainText || htmlText)) {
      replayPlainTextPaste(event.target, plainText, htmlText)
    }
  }

  doc.addEventListener('dragenter', handleDragHoverCapture, true)
  doc.addEventListener('dragover', handleDragHoverCapture, true)
  doc.addEventListener('dragleave', handleDragLeaveCapture, true)
  doc.addEventListener('drop', handleDropCapture, true)
  doc.addEventListener('focusin', handleDocumentFocusInCapture, true)
  doc.addEventListener('paste', handleDocumentPasteCapture, true)

  if (body && typeof body.addEventListener === 'function') {
    body.addEventListener('dragenter', handleBodyBubbleDrag, false)
    body.addEventListener('dragover', handleBodyBubbleDrag, false)
    body.addEventListener('dragleave', handleBodyBubbleDrag, false)
    body.addEventListener('drop', handleBodyBubbleDrop, false)
  }

  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('dragover', handleWindowBubbleDragOver, false)
    win.addEventListener('dragend', handleWindowDragEnd, false)
    win.addEventListener('drop', handleWindowDropEnd, false)
  }

  return () => {
    doc.removeEventListener('dragenter', handleDragHoverCapture, true)
    doc.removeEventListener('dragover', handleDragHoverCapture, true)
    doc.removeEventListener('dragleave', handleDragLeaveCapture, true)
    doc.removeEventListener('drop', handleDropCapture, true)
    doc.removeEventListener('focusin', handleDocumentFocusInCapture, true)
    doc.removeEventListener('paste', handleDocumentPasteCapture, true)
    if (body && typeof body.removeEventListener === 'function') {
      body.removeEventListener('dragenter', handleBodyBubbleDrag, false)
      body.removeEventListener('dragover', handleBodyBubbleDrag, false)
      body.removeEventListener('dragleave', handleBodyBubbleDrag, false)
      body.removeEventListener('drop', handleBodyBubbleDrop, false)
    }
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('dragover', handleWindowBubbleDragOver, false)
      win.removeEventListener('dragend', handleWindowDragEnd, false)
      win.removeEventListener('drop', handleWindowDropEnd, false)
    }
    clearActiveDropSnapshot()
    lastFocusedInstance = null
    dshOverlayMayBeOpen = false
    publishHoverSnapshot(IDLE_HOVER_SNAPSHOT)
  }
}

function registerMountedInstance(instance: MountedAttachmentInstance): () => void {
  mountedInstances.add(instance)
  if (mountedInstances.size === 1 && trackerTeardown === null) {
    trackerTeardown = installGlobalDropTracker()
  }
  return () => {
    mountedInstances.delete(instance)
    if (lastFocusedInstance === instance) {
      lastFocusedInstance = null
    }
    if (mountedInstances.size === 0 && trackerTeardown !== null) {
      const teardown = trackerTeardown
      trackerTeardown = null
      teardown()
    }
  }
}

// ---------------------------------------------------------------------------
// Transparent Slot Wrapper around Native DSH `ComposerAttachments`
// ---------------------------------------------------------------------------

interface ComposerAttachmentsSlotPropsLike extends Record<string, unknown> {
  readonly sessionId?: string
  readonly attachments?: readonly { file: File }[]
  readonly canAcceptDrop?: boolean
  readonly onAddFiles?: (files: readonly File[], directories?: ReadonlySet<File>) => void
}

interface NativeEntryStore {
  getSnapshot(): StoredAttachmentEntryLike | null
  subscribe(listener: () => void): () => void
}

function createScopedAttachmentsComponent(nativeStore: NativeEntryStore, resolveT?: () => ShellTranslate) {
  function ApsisScopedComposerAttachments(props: ComposerAttachmentsSlotPropsLike): ReactNode {
    const nativeEntry = useSyncExternalStore(
      nativeStore.subscribe,
      nativeStore.getSnapshot,
      nativeStore.getSnapshot,
    )
    const hover = useSyncExternalStore(
      subscribeHoverSnapshot,
      getHoverSnapshot,
      getHoverSnapshot,
    )
    const anchorRef = useRef<HTMLSpanElement | null>(null)
    const propsRef = useRef(props)
    propsRef.current = props
    const [error, setError] = useState<MediaError>()
    const intake = useCallback((files: readonly File[], directories?: ReadonlySet<File>) => {
      const current = propsRef.current
      setError(undefined)
      const media = files.filter(file => !directories?.has(file) && mediaCandidate(file.name, file.type))
      if (files.some(file => file.size > MEDIA_LIMIT)) { setError('media.tooLarge'); return }
      if (!media.length) return current.onAddFiles?.(files, directories)
      void Promise.all(media.map(checkMedia)).then(errors => {
        if (!anchorRef.current || propsRef.current.sessionId !== current.sessionId) return
        const rejected = errors.find(Boolean)
        if (rejected) { setError(rejected); return }
        // Desktop resolves OS-backed File objects into path mentions. A Blob-backed File
        // keeps the native streaming upload/receipt path without copying bytes into JS.
        propsRef.current.onAddFiles?.(files.map(file => media.includes(file)
          ? new File([file], file.name, { type: mediaMime(file.name), lastModified: file.lastModified })
          : file), directories)
      })
    }, [])

    useEffect(() => {
      const card = anchorRef.current?.closest('[data-composer-card]')
      if (!card) return
      const picked = (event: Event) => {
        const input = event.target
        if (!(input instanceof HTMLInputElement) || input.type !== 'file' || !input.files) return
        const files = Array.from(input.files)
        if (!files.some(file => mediaCandidate(file.name, file.type) || file.size > MEDIA_LIMIT)) {
          setError(undefined)
          return
        }
        event.stopPropagation()
        input.value = ''
        intake(files)
      }
      card.addEventListener('change', picked, true)
      return () => {
        card.removeEventListener('change', picked, true)
      }
    }, [intake])
    useEffect(() => { setError(undefined) }, [props.sessionId])

    useEffect(() => {
      const instance: MountedAttachmentInstance = {
        getAnchor: () => anchorRef.current,
        getCanAcceptDrop: () => Boolean(propsRef.current.canAcceptDrop),
        getComposerCard: () => anchorRef.current?.closest('[data-composer-card]') ?? null,
        intakeFiles: (files, directories) => intake(files, directories),
        clearError: () => setError(undefined),
      }
      return registerMountedInstance(instance)
    }, [intake])

    const nativeInjected = useMemo<Readonly<Record<string, unknown>>>(() => {
      if (!nativeEntry?.inject) return EMPTY_RECORD
      try {
        const result = (
          nativeEntry.inject as (sessionId?: string) => Record<string, unknown> | undefined
        )(typeof props.sessionId === 'string' ? props.sessionId : undefined)
        return result && typeof result === 'object' ? result : EMPTY_RECORD
      } catch {
        return EMPTY_RECORD
      }
    }, [nativeEntry, props.sessionId])

    const rawOnAddFiles = props.onAddFiles
    const guardedOnAddFiles = useCallback(
      (files: readonly File[], directories?: ReadonlySet<File>): void => {
        if (typeof rawOnAddFiles !== 'function') return
        const drop = activeDropSnapshot
        if (!drop) {
          intake(files, directories)
          return
        }
        if (!propsRef.current.canAcceptDrop) return
        const eligible = isDropScopeEligibleForNode(anchorRef.current, {
          target: drop.target,
          defaultPrevented: drop.handledBeforeDocument,
        })
        if (!eligible) return
        intake(files, directories)
      },
      [rawOnAddFiles, intake],
    )

    const effectiveCanAcceptDrop = hover.active
      ? hover.hasEligibleTarget && hover.targetCanAcceptDrop
      : Boolean(props.canAcceptDrop)

    const NativeComponent =
      nativeEntry && typeof nativeEntry.component === 'function'
        ? (nativeEntry.component as ComponentType<Record<string, unknown>>)
        : null

    return createElement(
      Fragment,
      null,
      createElement('span', {
        ref: anchorRef,
        'aria-hidden': 'true',
        style: { display: 'none' },
        'data-apsis-attachment-scope-anchor': 'true',
      }),
      NativeComponent
        ? createElement(NativeComponent, {
            ...props,
            ...nativeInjected,
            canAcceptDrop: effectiveCanAcceptDrop,
            onAddFiles: guardedOnAddFiles,
          })
        : null,
      resolveT && error ? createElement(MediaHint, {
        t: resolveT(), error,
      }) : null,
    )
  }

  return ApsisScopedComposerAttachments
}

function findNativeAttachmentEntry(
  entries: readonly StoredAttachmentEntryLike[] | undefined,
  wrapperComponent: unknown,
): StoredAttachmentEntryLike | null {
  if (!Array.isArray(entries) || entries.length === 0) return null
  for (const entry of entries) {
    if (!entry || typeof entry.component !== 'function') continue
    if (entry.options?.id === APSIS_SCOPED_ATTACHMENTS_SLOT_ID) continue
    if (entry.component === wrapperComponent) continue
    return entry
  }
  return null
}

/**
 * Wraps DSH's native `conversation.input.attachments` (`ComposerAttachments`) at `priority: -10`
 * once a native occupant is present (whether registered before or after `ui-shell`) so document-level
 * file drops route strictly to the single composer under the cursor instead of fanning out across
 * every mounted single-chat instance (Focus main, Atlas floating windows, `/btw` rightbar, Lounge).
 *
 * Hot-disable reversible: disposing unregisters our wrapper and tears down all global listeners,
 * immediately restoring native `ComposerAttachments` untouched.
 */
export function registerScopedAttachmentsSlot(ctx: ScopedAttachmentsContextLike, resolveT?: () => ShellTranslate): () => void {
  const slots = ctx?.slots
  if (!slots || typeof slots.register !== 'function') return () => {}
  const hasEntries = typeof slots.entries === 'function'
  const hasEntriesOfSlot = typeof slots.entriesOfSlot === 'function'
  if (!hasEntries && !hasEntriesOfSlot) return () => {}

  const mountForDeclaration = (): (() => void) => {
    let disposed = false
    let mutatingWrapper = false
    let currentNative: StoredAttachmentEntryLike | null = null
    let wrapperDisposer: (() => void) | null = null
    const listeners = new Set<() => void>()

    const notify = (): void => {
      for (const fn of [...listeners]) {
        try {
          fn()
        } catch {
          // Isolate subscriber errors.
        }
      }
    }

    const nativeStore: NativeEntryStore = {
      getSnapshot: () => currentNative,
      subscribe: listener => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }

    const ScopedAttachmentsWrapper = createScopedAttachmentsComponent(nativeStore, resolveT)

    const sync = (): void => {
      if (disposed || mutatingWrapper) return
      let nextNative: StoredAttachmentEntryLike | null
      if (hasEntries) {
        nextNative = findNativeAttachmentEntry(
          slots.entries?.(CONVERSATION_INPUT_ATTACHMENTS_SLOT),
          ScopedAttachmentsWrapper,
        )
      } else if (wrapperDisposer === null) {
        nextNative = findNativeAttachmentEntry(
          slots.entriesOfSlot?.(CONVERSATION_INPUT_ATTACHMENTS_SLOT),
          ScopedAttachmentsWrapper,
        )
      } else {
        nextNative = currentNative
      }

      if (nextNative !== currentNative) {
        currentNative = nextNative
        notify()
      }

      if (currentNative !== null && wrapperDisposer === null) {
        mutatingWrapper = true
        try {
          wrapperDisposer = slots.register(
            {
              name: CONVERSATION_INPUT_ATTACHMENTS_SLOT,
              id: APSIS_SCOPED_ATTACHMENTS_SLOT_ID,
              priority: -10,
              locale: 'conversation',
            },
            ScopedAttachmentsWrapper as (props: never) => ReactNode,
          )
        } finally {
          mutatingWrapper = false
        }
      } else if (currentNative === null && wrapperDisposer !== null) {
        const old = wrapperDisposer
        wrapperDisposer = null
        mutatingWrapper = true
        try {
          old()
        } finally {
          mutatingWrapper = false
        }
      }
    }

    const unsubscribe =
      typeof slots.subscribe === 'function'
        ? slots.subscribe(CONVERSATION_INPUT_ATTACHMENTS_SLOT, sync)
        : () => {}

    sync()

    return () => {
      if (disposed) return
      disposed = true
      unsubscribe()
      if (wrapperDisposer !== null) {
        const old = wrapperDisposer
        wrapperDisposer = null
        old()
      }
      currentNative = null
      listeners.clear()
    }
  }

  return typeof slots.inject === 'function'
    ? slots.inject(CONVERSATION_INPUT_ATTACHMENTS_SLOT, mountForDeclaration)
    : mountForDeclaration()
}
