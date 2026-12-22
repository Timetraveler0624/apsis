import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { ArtifactCardBlock } from '../artifacts/ArtifactCardBlock.js'
import {
  ApsisEmbeddedArtifactOpenContext,
  type EmbeddedArtifactOpenRequest,
} from '../artifacts/artifact-open-context.js'
import { MermaidInlineBlock } from '../artifacts/MermaidInlineBlock.js'
import {
  classifyArtifactFence,
  countLines,
  deriveArtifactFilename,
  deriveArtifactTitle,
  fnv1a32Hex,
} from '../artifacts/scanner.js'
import type { ArtifactEntry, ArtifactKind } from '../artifacts/types.js'
import type { ApsisServiceLookupLike } from '../chat/apsis-stores.js'
import {
  buildProcessSummary,
  classifyProcessStep,
  type ProcessStepLike,
} from '../chat/process-model.js'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import { useEffectiveMotionLevel } from '../motion/index.js'
import {
  LoungeMarkdown,
  type LoungeCodeBlockRenderContext,
  type LoungeMarkdownClassNames,
  type LoungeMentionTarget,
} from '../lounge/markdown.js'
import { LOUNGE_MAX_ATTACHMENTS } from '../lounge/types.js'
import { MOON_KIND_RGB, rgb01ToHex } from './atlasMath.js'
import {
  useAtlasEmbeddedSessionObserver,
  useAtlasLiveSession,
} from './atlasSessionBridge.js'
import {
  ApsisEmbeddedSessionRefContext,
  type EmbeddedSessionReferenceLike,
} from '../wing/ApsisEmbeddedConversation.js'
import type {
  AtlasFloatingWindowState,
  AtlasLiveMessageItem,
  AtlasLiveToolCallSummary,
  AtlasMoonItem,
  AtlasPendingAttachment,
  AtlasSessionNode,
  AtlasTabDragPreview,
} from './atlasTypes.js'
import {
  ATLAS_MIN_WINDOW_H,
  ATLAS_MIN_WINDOW_W,
  ATLAS_WINDOW_BOTTOM_SAFE_PX,
  getAtlasWindowId,
} from './atlasWindowLayout.js'
import type { AtlasZoomRect } from './atlasZoomTransition.js'
import css from './ApsisAtlasFloatingWindow.module.css'

export interface AtlasDetachedWindowSpawn {
  readonly windowId: string
  readonly x: number
  readonly y: number
}

export interface ApsisAtlasFloatingWindowProps {
  readonly ctx: ApsisServiceLookupLike | undefined
  readonly win: AtlasFloatingWindowState
  readonly session: AtlasSessionNode
  /** All sessions hosted as tabs in this floating window (defaults to `[session]` when omitted). */
  readonly tabs?: readonly AtlasSessionNode[]
  readonly focused: boolean
  readonly enabled?: boolean
  readonly draft?: string
  readonly attachments?: readonly AtlasPendingAttachment[]
  readonly mentionTargets?: readonly LoungeMentionTarget[]
  readonly mergeDropActive?: boolean
  readonly mergeInsertIndex?: number | null
  readonly onDraftChange?: (sessionId: string, value: string) => void
  readonly onAttachmentsChange?: (
    sessionId: string,
    updater: (prev: readonly AtlasPendingAttachment[]) => readonly AtlasPendingAttachment[],
  ) => void
  readonly onFocus: (windowId: string) => void
  readonly onSelectTab?: (windowId: string, sessionId: string) => void
  readonly onCloseTab?: (windowId: string, sessionId: string) => void
  readonly onReorderTab?: (windowId: string, sessionId: string, targetIndex: number) => void
  readonly onDetachTab?: (
    sourceWindowId: string,
    sessionId: string,
    dropPoint: { readonly clientX: number; readonly clientY: number },
  ) => AtlasDetachedWindowSpawn | null | void
  /** Called when a live-detached tab drag is cancelled (`Escape`/`pointercancel`/`blur`) so host restores the full pre-detach layout snapshot (`R2-P2-04`). */
  readonly onCancelDetachedTab?: (detachedWindowId: string) => void
  readonly onMergeTab?: (
    sourceWindowId: string,
    sessionId: string,
    targetWindowId: string,
    insertIndex?: number,
  ) => void
  readonly onMergeWindow?: (
    sourceWindowId: string,
    targetWindowId: string,
    insertIndex?: number,
  ) => void
  readonly onTabDragChange?: (preview: AtlasTabDragPreview | null) => void
  readonly onUpdateGeometry: (
    windowId: string,
    next: Partial<Pick<AtlasFloatingWindowState, 'x' | 'y' | 'w' | 'h'>>,
  ) => void
  readonly onLocatePlanet: (sessionId: string) => void
  readonly onMaximizeFocus: (
    sessionId: string,
    isGroup: boolean,
    sourceRect?: AtlasZoomRect,
  ) => void
  readonly onMinimize: (windowId: string) => void
  readonly onClose: (windowId: string) => void
  readonly onSelectMoon: (moon: AtlasMoonItem, session: AtlasSessionNode) => void
  readonly onMoonsHydrated: (
    sessionId: string,
    moons: readonly AtlasMoonItem[] | null,
    preview: string,
  ) => void
  /** Optional full DSH main-conversation renderer reused for active single-chat tabs (UX-4 R2-D). */
  readonly renderEmbeddedConversation?: (
    sessionId: string,
    options?: { readonly active: boolean },
  ) => ReactNode
  /** Optional UX-5 embedded Lounge renderer reused for active Lounge group room tabs (UX-6). */
  readonly renderEmbeddedLounge?: (
    sessionId: string,
    options: {
      readonly settingsOpen: boolean
      readonly onCloseSettings: () => void
      readonly active: boolean
      readonly renderCodeBlock?: (ctx: LoungeCodeBlockRenderContext) => ReactNode
    },
  ) => ReactNode
  /** Per-tab catalog readiness gate (defaults to `() => true`) so hidden keep-alive tabs never mount before their catalog is ready. */
  readonly isTabReady?: (session: AtlasSessionNode) => boolean
  /** Fires `true` while dragging/resizing/tab-dragging, `false` on end/cancel/unmount. */
  readonly onInteractionChange?: (interacting: boolean) => void
  readonly t?: ShellTranslate
}

type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
const RESIZE_DIRS: readonly ResizeDir[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']

const CONTEXT_RING_R = 5.2
const CONTEXT_RING_C = 2 * Math.PI * CONTEXT_RING_R
const MAX_ATLAS_ATTACHMENTS = 6

const SLASH_QUICK_COMMANDS: readonly { readonly token: string; readonly labelKey: 'atlas.composer.cmdCompact' | 'atlas.composer.cmdBtw' | 'atlas.composer.cmdModel' }[] = [
  { token: '/btw ', labelKey: 'atlas.composer.cmdBtw' },
  { token: '/compact', labelKey: 'atlas.composer.cmdCompact' },
  { token: '/model', labelKey: 'atlas.composer.cmdModel' },
]

const MARKDOWN_CLASSNAMES: LoungeMarkdownClassNames = {
  root: css.mdRoot,
  paragraph: css.mdP,
  heading: css.mdHeading,
  blockquote: css.mdQuote,
  list: css.mdList,
  listItem: css.mdListItem,
  hr: css.mdHr,
  tableWrap: css.mdTableWrap,
  table: css.mdTable,
  th: css.mdTh,
  td: css.mdTd,
  inlineCode: css.mdInlineCode,
  link: css.mdLink,
  mention: css.mdMention,
  mentionAll: css.mdMentionAll,
  codeBlock: css.mdCodeBlock,
  codeHeader: css.mdCodeHeader,
  codeLang: css.mdCodeLang,
  codeCopyBtn: css.mdCodeCopyBtn,
  codeContent: css.mdCodeContent,
}

const SETTINGS_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 .92-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51.92H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
  </svg>
)

const LOCATE_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <circle cx="12" cy="12" r="7" />
    <circle cx="12" cy="12" r="2" className={css.iconFill} />
  </svg>
)

const FOCUS_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
  </svg>
)

const MIN_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <path d="M5 12h14" />
  </svg>
)

const CLOSE_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <path d="M6 6l12 12M18 6 6 18" />
  </svg>
)

const TAB_CLOSE_ICON = (
  <svg viewBox="0 0 16 16" className={css.tabCloseSvg} aria-hidden="true">
    <path d="M4.5 4.5 11.5 11.5M11.5 4.5l-7 7" />
  </svg>
)

const ATTACH_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <path d="M12 5v14M5 12h14" />
  </svg>
)

const CHEVRON_ICON = (
  <svg viewBox="0 0 16 16" className={css.tinySvg} aria-hidden="true">
    <path d="m4.5 6.25 3.5 3.5 3.5-3.5" />
  </svg>
)

const PROCESS_CHEVRON_ICON = (
  <svg viewBox="0 0 16 16" className={css.processChevron} aria-hidden="true">
    <path d="m6 4 4 4-4 4" />
  </svg>
)

const SEND_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <path d="M12 19V5M6 11l6-6 6 6" />
  </svg>
)

const STOP_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <rect x="7" y="7" width="10" height="10" rx="1.5" className={css.iconFill} />
  </svg>
)

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

function trySetPointerCapture(el: Element | null | undefined, pointerId: number): boolean {
  if (!el || typeof (el as HTMLElement).setPointerCapture !== 'function') return false
  try {
    ;(el as HTMLElement).setPointerCapture(pointerId)
    return true
  } catch {
    return false
  }
}

function tryReleasePointerCapture(el: Element | null | undefined, pointerId: number): void {
  if (!el || typeof (el as HTMLElement).releasePointerCapture !== 'function') return
  try {
    if (
      typeof (el as HTMLElement).hasPointerCapture !== 'function' ||
      (el as HTMLElement).hasPointerCapture(pointerId)
    ) {
      ;(el as HTMLElement).releasePointerCapture(pointerId)
    }
  } catch {
    // Ignore pointer capture release errors after detach
  }
}

function readAtlasStageBounds(
  el: HTMLElement | null,
): { readonly width: number; readonly height: number } | null {
  const parent = el?.parentElement
  if (parent && typeof parent.getBoundingClientRect === 'function') {
    const r = parent.getBoundingClientRect()
    if (Number.isFinite(r.width) && r.width > 0 && Number.isFinite(r.height) && r.height > 0) {
      return { width: r.width, height: r.height }
    }
  }
  if (typeof window !== 'undefined' && window.innerWidth > 0 && window.innerHeight > 0) {
    return { width: window.innerWidth, height: window.innerHeight }
  }
  return null
}

const EMPTY_ATLAS_MOONS: readonly AtlasMoonItem[] = Object.freeze([])
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect
const ATLAS_TILE_FLIP_DURATION_MS = 240
const ATLAS_TILE_FLIP_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'

interface AtlasEmbeddedTabPaneProps {
  readonly tab: AtlasSessionNode
  readonly kind: 'single' | 'lounge'
  readonly active: boolean
  readonly settingsOpen: boolean
  readonly onCloseTabSettings: (tabId: string) => void
  readonly renderTabCodeBlock: (
    targetSession: AtlasSessionNode,
    blockCtx: LoungeCodeBlockRenderContext,
  ) => ReactNode | undefined
  readonly renderEmbeddedConversation?: ApsisAtlasFloatingWindowProps['renderEmbeddedConversation']
  readonly renderEmbeddedLounge?: ApsisAtlasFloatingWindowProps['renderEmbeddedLounge']
}

const AtlasEmbeddedTabPane = memo(function AtlasEmbeddedTabPane({
  tab,
  kind,
  active,
  settingsOpen,
  onCloseTabSettings,
  renderTabCodeBlock,
  renderEmbeddedConversation,
  renderEmbeddedLounge,
}: AtlasEmbeddedTabPaneProps): ReactNode {
  const tabId = tab.id
  const tabRef = useRef(tab)
  tabRef.current = tab
  const paneRef = useRef<HTMLDivElement | null>(null)
  const handleCloseSettings = useCallback(() => {
    onCloseTabSettings(tabId)
  }, [onCloseTabSettings, tabId])
  const handleRenderCodeBlock = useCallback(
    (blockCtx: LoungeCodeBlockRenderContext): ReactNode =>
      renderTabCodeBlock(tabRef.current, blockCtx),
    [renderTabCodeBlock],
  )

  useEffect(() => {
    const el = paneRef.current as (HTMLDivElement & { inert?: boolean }) | null
    if (!el) return
    if (active) {
      el.removeAttribute('inert')
      el.inert = false
    } else {
      el.setAttribute('inert', '')
      el.inert = true
    }
  }, [active])

  return (
    <div
      ref={paneRef}
      className={cx(css.embeddedBody, !active && css.tabPaneHidden)}
      hidden={!active}
      aria-hidden={!active || undefined}
      data-atlas-embedded-body={active ? 'true' : 'hidden'}
      data-atlas-embedded-tab={tabId}
      data-atlas-embedded-kind={kind}
    >
      {kind === 'lounge'
        ? renderEmbeddedLounge?.(tabId, {
            settingsOpen,
            onCloseSettings: handleCloseSettings,
            active,
            renderCodeBlock: handleRenderCodeBlock,
          })
        : renderEmbeddedConversation?.(tabId, { active })}
    </div>
  )
})

function hitTestOtherWindowHeaderInLayer(
  searchRoot: ParentNode | null | undefined,
  cxPos: number,
  cyPos: number,
  excludeWindowId: string,
): { readonly windowId: string; readonly insertIndex: number } | null {
  if (!searchRoot || typeof searchRoot.querySelectorAll !== 'function') return null
  const headers = searchRoot.querySelectorAll('[data-atlas-window-head]')
  let bestHit: { readonly windowId: string; readonly insertIndex: number; readonly z: number } | null = null
  for (let i = 0; i < headers.length; i += 1) {
    const hEl = headers[i] as HTMLElement | undefined
    if (!hEl) continue
    const targetWinId = hEl.getAttribute('data-atlas-window-head')
    if (!targetWinId || targetWinId === excludeWindowId) continue
    if (typeof hEl.getBoundingClientRect !== 'function') continue
    const rect = hEl.getBoundingClientRect()
    if (!rect || rect.width <= 0 || rect.height <= 0 || rect.height > 120) continue
    if (
      cxPos >= rect.left - 8 &&
      cxPos <= rect.right + 8 &&
      cyPos >= rect.top - 12 &&
      cyPos <= rect.bottom + 18
    ) {
      const parentSec = hEl.closest?.('[data-atlas-window-id]') as HTMLElement | null
      const zVal = Number(parentSec?.style?.zIndex || '0') || 0
      if (!bestHit || zVal >= bestHit.z) {
        const tabEls =
          typeof hEl.querySelectorAll === 'function'
            ? hEl.querySelectorAll('[data-atlas-tab]')
            : []
        let insertIndex = tabEls.length
        for (let tIdx = 0; tIdx < tabEls.length; tIdx += 1) {
          const tEl = tabEls[tIdx] as HTMLElement | undefined
          if (!tEl || typeof tEl.getBoundingClientRect !== 'function') continue
          const tRect = tEl.getBoundingClientRect()
          if (tRect.width > 0 && cxPos < tRect.left + tRect.width * 0.5) {
            insertIndex = tIdx
            break
          }
        }
        bestHit = { windowId: targetWinId, insertIndex, z: zVal }
      }
    }
  }
  return bestHit ? { windowId: bestHit.windowId, insertIndex: bestHit.insertIndex } : null
}

function findWindowElementById(
  searchRoot: ParentNode | null | undefined,
  targetWinId: string,
): HTMLElement | null {
  if (!searchRoot || typeof searchRoot.querySelectorAll !== 'function') return null
  const nodes = searchRoot.querySelectorAll('[data-atlas-window-id]')
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i] as HTMLElement | undefined
    if (node && node.getAttribute('data-atlas-window-id') === targetWinId) return node
  }
  return null
}

function resizeDirClass(dir: ResizeDir): string {
  switch (dir) {
    case 'n':
      return css.rzN!
    case 's':
      return css.rzS!
    case 'e':
      return css.rzE!
    case 'w':
      return css.rzW!
    case 'ne':
      return css.rzNe!
    case 'nw':
      return css.rzNw!
    case 'se':
      return css.rzSe!
    case 'sw':
      return css.rzSw!
  }
}

function formatCompactTokens(value: number): string {
  if (value < 1_000) return String(value)
  if (value < 1_000_000) {
    const k = value / 1_000
    return `${k >= 100 ? Math.round(k) : Math.round(k * 10) / 10}K`
  }
  const m = value / 1_000_000
  return `${Math.round(m * 10) / 10}M`
}

function shortenModelName(label: string): string {
  const clean = label.trim()
  if (clean.length <= 20) return clean
  return `${clean.slice(0, 18)}…`
}

export function revokeAtlasAttachmentUrls(items: readonly AtlasPendingAttachment[]): void {
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return
  for (const att of items) {
    if (att.previewUrl && att.previewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(att.previewUrl)
    }
  }
}

export interface AtlasProcessStepGroupItem {
  readonly id: string
  readonly reasoning?: string
  readonly tools?: readonly AtlasLiveToolCallSummary[]
  readonly streaming?: boolean
  readonly interrupted?: boolean
}

export type AtlasFloatingGroupedEntry =
  | {
      readonly kind: 'user'
      readonly id: string
      readonly msg: AtlasLiveMessageItem
    }
  | {
      readonly kind: 'assistant'
      readonly id: string
      readonly primaryMsg: AtlasLiveMessageItem
      readonly processSteps: readonly AtlasProcessStepGroupItem[]
      readonly senderName?: string
      readonly senderColor?: string
      readonly streaming: boolean
      readonly interrupted: boolean
    }

/**
 * Merges consecutive intermediate reasoning/tool-only assistant steps (from the same sender)
 * onto the top of the following prose reply so multi-step agent turns collapse into one
 * clean expandable process summary aligned with main-chat `TurnProcessNode`.
 */
export function groupAtlasFloatingMessages(
  messages: readonly AtlasLiveMessageItem[],
): readonly AtlasFloatingGroupedEntry[] {
  if (messages.length === 0) return []
  const result: AtlasFloatingGroupedEntry[] = []

  let pending: {
    readonly senderKey: string
    readonly senderName?: string
    readonly senderColor?: string
    readonly steps: AtlasProcessStepGroupItem[]
    lastMsg: AtlasLiveMessageItem
  } | null = null

  const flushPending = (): void => {
    if (!pending) return
    const cur = pending
    pending = null
    const streaming = cur.steps.some(s => s.streaming) || Boolean(cur.lastMsg.streaming)
    const interrupted = cur.steps.some(s => s.interrupted) || Boolean(cur.lastMsg.interrupted)
    result.push({
      kind: 'assistant',
      id: cur.steps[0]?.id ?? cur.lastMsg.id,
      primaryMsg: cur.lastMsg,
      processSteps: cur.steps,
      ...(cur.senderName ? { senderName: cur.senderName } : {}),
      ...(cur.senderColor ? { senderColor: cur.senderColor } : {}),
      streaming,
      interrupted,
    })
  }

  for (const msg of messages) {
    if (msg.role === 'user') {
      flushPending()
      result.push({ kind: 'user', id: msg.id, msg })
      continue
    }

    const senderKey = msg.senderName ?? ''
    if (pending && pending.senderKey !== senderKey) {
      flushPending()
    }

    const hasText = msg.text.trim().length > 0
    const trimmedReasoning = msg.reasoning?.trim() ?? ''
    const hasReasoning = trimmedReasoning.length > 0
    const hasTools = Boolean(msg.tools && msg.tools.length > 0)
    const step: AtlasProcessStepGroupItem | null =
      hasReasoning || hasTools
        ? {
            id: msg.id,
            ...(hasReasoning ? { reasoning: trimmedReasoning } : {}),
            ...(hasTools ? { tools: msg.tools } : {}),
            ...(msg.streaming ? { streaming: true } : {}),
            ...(msg.interrupted ? { interrupted: true } : {}),
          }
        : null

    if (!hasText && step !== null) {
      if (!pending) {
        pending = {
          senderKey,
          ...(msg.senderName ? { senderName: msg.senderName } : {}),
          ...(msg.senderColor ? { senderColor: msg.senderColor } : {}),
          steps: [step],
          lastMsg: msg,
        }
      } else {
        pending.steps.push(step)
        pending.lastMsg = msg
      }
      continue
    }

    const combinedSteps: AtlasProcessStepGroupItem[] = pending ? [...pending.steps] : []
    const stableId = pending?.steps[0]?.id ?? msg.id
    const senderName = msg.senderName ?? pending?.senderName
    const senderColor = msg.senderColor ?? pending?.senderColor
    const anyInterrupted =
      Boolean(msg.interrupted) || Boolean(pending?.steps.some(s => s.interrupted))
    pending = null
    if (step) {
      combinedSteps.push(step)
    }

    result.push({
      kind: 'assistant',
      id: stableId,
      primaryMsg: msg,
      processSteps: combinedSteps,
      ...(senderName ? { senderName } : {}),
      ...(senderColor ? { senderColor } : {}),
      streaming: Boolean(msg.streaming),
      interrupted: anyInterrupted,
    })
  }

  flushPending()
  return result
}

function resolveAtlasSyntheticMoon(
  sessionId: string,
  params: {
    readonly kind: ArtifactKind
    readonly lang: string
    readonly code: string
    readonly meta?: string
  },
): AtlasMoonItem {
  const normalizedLang = (params.lang || params.kind).trim().toLowerCase()
  const { title, semanticKey } = deriveArtifactTitle(params.kind, params.code, params.meta, 1)
  const filename = deriveArtifactFilename(params.kind, normalizedLang, title, params.meta)
  const lineCount = countLines(params.code)
  const fp = fnv1a32Hex(`${params.kind}:${normalizedLang}:${params.code}`)
  const groupKey = semanticKey ? `${params.kind}:${semanticKey}` : `${params.kind}:inline:${fp}`
  const entryId = `art-inline-${fp}`
  const entry: ArtifactEntry = {
    id: entryId,
    groupKey,
    version: 1,
    totalVersions: 1,
    kind: params.kind,
    lang: normalizedLang,
    title,
    filename,
    code: params.code,
    ...(params.meta ? { meta: params.meta } : {}),
    lineCount,
    sourceIndex: 0,
  }
  return {
    id: `moon-art-${entryId}`,
    sessionId,
    type: 'artifact',
    name: title,
    detail: `${params.kind.toUpperCase()} · v1 · ${String(lineCount)} lines`,
    snippet: params.code.slice(0, 600),
    artifactKind: params.kind,
    artifactLang: normalizedLang,
    artifactEntry: entry,
  }
}

interface AtlasTurnProcessSectionProps {
  readonly processSteps: readonly AtlasProcessStepGroupItem[]
  readonly hasAnswerStarted: boolean
  readonly streaming: boolean
  readonly interrupted: boolean
  readonly t: ShellTranslate
}

const AtlasTurnProcessSection = memo(function AtlasTurnProcessSection({
  processSteps,
  hasAnswerStarted,
  streaming,
  interrupted,
  t,
}: AtlasTurnProcessSectionProps): ReactNode {
  const [expanded, setExpanded] = useState(false)

  const summaryData = useMemo(() => {
    const allTools: AtlasLiveToolCallSummary[] = []
    let hasReasoning = false
    for (const step of processSteps) {
      if (step.reasoning) hasReasoning = true
      if (step.tools) {
        for (const tool of step.tools) allTools.push(tool)
      }
    }
    const hasRunningTool = allTools.some(tool => tool.status === 'running')
    const latestRunningTool = hasRunningTool
      ? [...allTools].reverse().find(tool => tool.status === 'running')
      : undefined
    const hasErrorTool = allTools.some(tool => tool.status === 'error')
    const lang: 'zh' | 'en' = t('chat.process.step.thinkingDone') === 'Thought' ? 'en' : 'zh'

    const stepsForSummary: ProcessStepLike[] | number =
      allTools.length > 0
        ? allTools.length + (hasReasoning ? 1 : 0)
        : hasReasoning
          ? [{ kind: 'reasoning' }]
          : 0

    const outcome: 'completed' | 'stopped' | 'failed' =
      interrupted && !hasAnswerStarted
        ? 'stopped'
        : hasErrorTool && !hasAnswerStarted
          ? 'failed'
          : 'completed'

    const summaryLabel =
      buildProcessSummary({
        steps: stepsForSummary,
        t,
        lang,
        outcome,
      }) || t('chat.process.summary.thoughtOnly')

    const liveLabel = latestRunningTool
      ? `${t(classifyProcessStep('tool-call', latestRunningTool.name).runningLabelKey)} · ${latestRunningTool.name}`
      : t('chat.process.step.thinkingRunning')

    return {
      summaryLabel,
      liveLabel,
      outcome,
      hasErrorTool,
      hasRunningTool,
    }
  }, [processSteps, hasAnswerStarted, interrupted, t])

  if (processSteps.length === 0) return null

  const isLiveStage = (streaming || summaryData.hasRunningTool) && !hasAnswerStarted
  const toggleAriaLabel = expanded
    ? t('chat.process.toggle.collapse')
    : t('chat.process.toggle.expand')

  return (
    <div
      className={css.processWrap}
      data-atlas-process="true"
      data-atlas-process-stage={isLiveStage ? 'live' : 'settled'}
      data-open={expanded ? 'true' : 'false'}
    >
      <button
        type="button"
        className={cx(
          css.processSummaryBtn,
          isLiveStage && css.processSummaryLive,
          summaryData.outcome === 'failed' && css.processSummaryFailed,
        )}
        data-atlas-process-toggle="true"
        data-open={expanded ? 'true' : 'false'}
        aria-expanded={expanded}
        aria-label={`${isLiveStage ? summaryData.liveLabel : summaryData.summaryLabel} · ${toggleAriaLabel}`}
        onClick={() => setExpanded(prev => !prev)}
      >
        {isLiveStage && <span className={css.liveDot} aria-hidden="true" />}
        {!isLiveStage && summaryData.hasErrorTool && summaryData.outcome === 'completed' && (
          <span className={css.processErrorDot} aria-hidden="true" />
        )}
        <span className={css.processSummaryText}>
          {isLiveStage ? summaryData.liveLabel : summaryData.summaryLabel}
        </span>
        {PROCESS_CHEVRON_ICON}
      </button>

      {expanded && (
        <div className={css.processTimeline} data-atlas-process-timeline="true">
          {processSteps.map(step => (
            <div key={step.id} className={css.processStep}>
              {step.tools && step.tools.length > 0 && (
                <div className={css.toolStrip}>
                  {step.tools.map(tool => (
                    <span
                      key={tool.id}
                      className={cx(
                        css.toolChip,
                        tool.status === 'error' && css.toolChipError,
                      )}
                      data-atlas-tool-status={tool.status}
                    >
                      {tool.status === 'running' ? (
                        <span className={css.liveDot} aria-hidden="true" />
                      ) : tool.status === 'error' ? (
                        <span className={css.processErrorDot} aria-hidden="true" />
                      ) : (
                        <span className={css.processDoneDot} aria-hidden="true" />
                      )}
                      <span>{tool.name}</span>
                    </span>
                  ))}
                </div>
              )}
              {step.reasoning && (
                <div className={css.processReasoning} data-atlas-process-reasoning="true">
                  {step.reasoning}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
})

interface AtlasFloatingMessageRowProps {
  readonly entry: AtlasFloatingGroupedEntry
  readonly defaultPartnerName: string
  readonly defaultPartnerColor: string
  readonly mentionTargets?: readonly LoungeMentionTarget[]
  readonly renderCodeBlock?: (ctx: LoungeCodeBlockRenderContext) => ReactNode | undefined
  readonly t: ShellTranslate
}

function areProcessStepListsEqual(
  a: readonly AtlasProcessStepGroupItem[],
  b: readonly AtlasProcessStepGroupItem[],
): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const sa = a[i]!
    const sb = b[i]!
    if (
      sa.id !== sb.id ||
      sa.reasoning !== sb.reasoning ||
      sa.tools !== sb.tools ||
      sa.streaming !== sb.streaming ||
      sa.interrupted !== sb.interrupted
    ) {
      return false
    }
  }
  return true
}

function areAtlasMessageRowPropsEqual(
  prev: AtlasFloatingMessageRowProps,
  next: AtlasFloatingMessageRowProps,
): boolean {
  if (
    prev.defaultPartnerName !== next.defaultPartnerName ||
    prev.defaultPartnerColor !== next.defaultPartnerColor ||
    prev.mentionTargets !== next.mentionTargets ||
    prev.renderCodeBlock !== next.renderCodeBlock ||
    prev.t !== next.t
  ) {
    return false
  }
  if (prev.entry === next.entry) return true
  if (prev.entry.kind !== next.entry.kind || prev.entry.id !== next.entry.id) return false
  if (prev.entry.kind === 'user' && next.entry.kind === 'user') {
    return prev.entry.msg === next.entry.msg
  }
  if (prev.entry.kind === 'assistant' && next.entry.kind === 'assistant') {
    return (
      prev.entry.primaryMsg === next.entry.primaryMsg &&
      prev.entry.senderName === next.entry.senderName &&
      prev.entry.senderColor === next.entry.senderColor &&
      prev.entry.streaming === next.entry.streaming &&
      prev.entry.interrupted === next.entry.interrupted &&
      areProcessStepListsEqual(prev.entry.processSteps, next.entry.processSteps)
    )
  }
  return false
}

const AtlasFloatingMessageRow = memo(function AtlasFloatingMessageRow({
  entry,
  defaultPartnerName,
  defaultPartnerColor,
  mentionTargets,
  renderCodeBlock,
  t,
}: AtlasFloatingMessageRowProps): ReactNode {
  if (entry.kind === 'user') {
    return (
      <div className={cx(css.msg, css.msgUser)}>
        <div className={css.msgText}>{entry.msg.text}</div>
      </div>
    )
  }

  const msg = entry.primaryMsg
  const senderName = entry.senderName ?? defaultPartnerName
  const senderColor = entry.senderColor ?? defaultPartnerColor
  const hasAnswerStarted = msg.text.trim().length > 0

  return (
    <div className={cx(css.msg, css.msgAssistant)}>
      <div className={css.msgSender}>
        <span
          className={css.senderDot}
          style={{ backgroundColor: senderColor }}
          aria-hidden="true"
        />
        <span>{senderName}</span>
      </div>
      {entry.processSteps.length > 0 && (
        <AtlasTurnProcessSection
          processSteps={entry.processSteps}
          hasAnswerStarted={hasAnswerStarted}
          streaming={entry.streaming}
          interrupted={entry.interrupted}
          t={t}
        />
      )}
      {(hasAnswerStarted || entry.streaming) && (
        <div className={css.msgMarkdownWrap} data-atlas-md="true">
          {msg.text && (
            <LoungeMarkdown
              text={msg.text}
              mentions={mentionTargets}
              streaming={entry.streaming}
              renderCodeBlock={renderCodeBlock}
              classNames={MARKDOWN_CLASSNAMES}
              t={t}
            />
          )}
          {entry.streaming && <span className={css.caret} aria-hidden="true" />}
        </div>
      )}
    </div>
  )
}, areAtlasMessageRowPropsEqual)

export const ApsisAtlasFloatingWindow = memo(function ApsisAtlasFloatingWindow({
  ctx,
  win,
  session,
  tabs,
  focused,
  enabled = true,
  draft: controlledDraft,
  attachments: controlledAttachments,
  mentionTargets,
  mergeDropActive = false,
  mergeInsertIndex = null,
  onDraftChange,
  onAttachmentsChange,
  onFocus,
  onSelectTab,
  onCloseTab,
  onReorderTab,
  onDetachTab,
  onCancelDetachedTab,
  onMergeTab,
  onMergeWindow,
  onTabDragChange,
  onUpdateGeometry,
  onLocatePlanet,
  onMaximizeFocus,
  onMinimize,
  onClose,
  onSelectMoon,
  onMoonsHydrated,
  renderEmbeddedConversation,
  renderEmbeddedLounge,
  isTabReady,
  onInteractionChange,
  t: providedT,
}: ApsisAtlasFloatingWindowProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const reducedMotion = useEffectiveMotionLevel() === 'off'

  const windowId = getAtlasWindowId(win)
  const effectiveTabs = useMemo<readonly AtlasSessionNode[]>(() => {
    if (!tabs || tabs.length === 0) return [session]
    return tabs
  }, [tabs, session])
  const isMultiTab = effectiveTabs.length > 1

  const [localDraft, setLocalDraft] = useState('')
  const draft = controlledDraft ?? localDraft
  const draftRef = useRef(draft)
  draftRef.current = draft
  const updateDraft = useCallback(
    (nextValue: string) => {
      if (onDraftChange) {
        onDraftChange(session.id, nextValue)
      } else {
        setLocalDraft(nextValue)
      }
    },
    [onDraftChange, session.id],
  )
  const [sending, setSending] = useState(false)
  const [interacting, setInteracting] = useState(false)
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null)
  const [tabScrollOverflow, setTabScrollOverflow] = useState<{
    readonly left: boolean
    readonly right: boolean
  }>({ left: false, right: false })
  const [loungeSettingsOpenByTab, setLoungeSettingsOpenByTab] = useState<
    Readonly<Record<string, boolean>>
  >({})
  const [localAttachments, setLocalAttachments] = useState<readonly AtlasPendingAttachment[]>([])
  const attachments = controlledAttachments ?? localAttachments
  const isControlledAttachments = controlledAttachments !== undefined && onAttachmentsChange !== undefined
  const updateAttachments = useCallback(
    (updater: (prev: readonly AtlasPendingAttachment[]) => readonly AtlasPendingAttachment[]) => {
      if (onAttachmentsChange) {
        onAttachmentsChange(session.id, updater)
      } else {
        setLocalAttachments(updater)
      }
    },
    [onAttachmentsChange, session.id],
  )
  const [dropActive, setDropActive] = useState(false)
  const [openMenu, setOpenMenu] = useState<'model' | 'context' | 'quick' | null>(null)
  const [switchingModel, setSwitchingModel] = useState(false)

  const maxAttachments = session.isGroup ? LOUNGE_MAX_ATTACHMENTS : MAX_ATLAS_ATTACHMENTS
  const sectionRef = useRef<HTMLElement | null>(null)
  const headRef = useRef<HTMLElement | null>(null)
  const tabStripRef = useRef<HTMLDivElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const moonsStripRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const footerRef = useRef<HTMLDivElement | null>(null)
  const composingRef = useRef(false)
  const stickToBottomRef = useRef(true)
  const winRef = useRef(win)
  winRef.current = win
  const windowIdRef = useRef(windowId)
  windowIdRef.current = windowId
  const effectiveTabsRef = useRef(effectiveTabs)
  effectiveTabsRef.current = effectiveTabs
  const attachmentsRef = useRef(attachments)
  attachmentsRef.current = attachments
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map())
  const activeGestureCleanupRef = useRef<(() => void) | null>(null)
  const activeFlipAnimRef = useRef<Animation | null>(null)
  const prevWinGeomRef = useRef<{
    readonly x: number
    readonly y: number
    readonly w: number
    readonly h: number
  }>({ x: win.x, y: win.y, w: win.w, h: win.h })
  const mountedRef = useRef(true)
  const onInteractionChangeRef = useRef(onInteractionChange)
  onInteractionChangeRef.current = onInteractionChange
  const gestureInteractingRef = useRef(false)
  const flipInteractingRef = useRef(false)
  const reportedInteractingRef = useRef(false)
  const syncInteractionToHost = useCallback(() => {
    const combined = gestureInteractingRef.current || flipInteractingRef.current
    if (reportedInteractingRef.current !== combined) {
      reportedInteractingRef.current = combined
      onInteractionChangeRef.current?.(combined)
    }
  }, [])
  const setInteractingTracked = useCallback(
    (next: boolean) => {
      setInteracting(next)
      gestureInteractingRef.current = next
      syncInteractionToHost()
    },
    [syncInteractionToHost],
  )
  const setFlippingTracked = useCallback(
    (next: boolean) => {
      flipInteractingRef.current = next
      syncInteractionToHost()
    },
    [syncInteractionToHost],
  )
  const cancelActiveFlipAnim = useCallback(() => {
    const anim = activeFlipAnimRef.current
    if (anim) {
      activeFlipAnimRef.current = null
      try {
        anim.cancel()
      } catch {
        // Ignore already-finished animation cancel errors
      }
    }
    sectionRef.current?.removeAttribute('data-atlas-flipping')
    setFlippingTracked(false)
  }, [setFlippingTracked])

  // Pure GPU FLIP animation for Tile / Restore layout transitions (1 layout commit instead of per-frame reflow).
  useIsomorphicLayoutEffect(() => {
    const prev = prevWinGeomRef.current
    const next = { x: win.x, y: win.y, w: win.w, h: win.h }
    prevWinGeomRef.current = next

    const el = sectionRef.current
    const changed =
      prev.x !== next.x || prev.y !== next.y || prev.w !== next.w || prev.h !== next.h
    if (!win.animateLayout || !changed || reducedMotion || !el || typeof el.animate !== 'function') {
      return
    }
    cancelActiveFlipAnim()
    const dx = prev.x - next.x
    const dy = prev.y - next.y
    const sx = prev.w / Math.max(1, next.w)
    const sy = prev.h / Math.max(1, next.h)
    el.setAttribute('data-atlas-flipping', 'true')
    setFlippingTracked(true)
    const anim = el.animate(
      [
        { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})` },
        { transform: 'translate3d(0px, 0px, 0) scale(1, 1)' },
      ],
      {
        duration: ATLAS_TILE_FLIP_DURATION_MS,
        easing: ATLAS_TILE_FLIP_EASING,
      },
    )
    activeFlipAnimRef.current = anim
    const finish = (): void => {
      if (activeFlipAnimRef.current !== anim) return
      activeFlipAnimRef.current = null
      el.removeAttribute('data-atlas-flipping')
      setFlippingTracked(false)
    }
    anim.onfinish = finish
    anim.oncancel = finish
  }, [win.x, win.y, win.w, win.h, win.animateLayout, reducedMotion, cancelActiveFlipAnim, setFlippingTracked])

  // Prune per-tab Lounge settings drawer state when tabs are closed
  useEffect(() => {
    const validIds = new Set(effectiveTabs.map(tab => tab.id))
    setLoungeSettingsOpenByTab(prev => {
      const keys = Object.keys(prev)
      if (keys.every(k => validIds.has(k))) return prev
      const next: Record<string, boolean> = {}
      for (const k of keys) {
        if (validIds.has(k)) next[k] = prev[k]!
      }
      return next
    })
  }, [effectiveTabs])

  const handleCloseTabSettings = useCallback((tabId: string) => {
    setLoungeSettingsOpenByTab(prev => {
      if (!prev[tabId]) return prev
      return { ...prev, [tabId]: false }
    })
  }, [])

  // Reset per-tab transient popover/composer states cleanly when switching active tab
  useEffect(() => {
    setOpenMenu(null)
    setDropActive(false)
    setSending(false)
    setSwitchingModel(false)
    stickToBottomRef.current = true
  }, [session.id])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      activeGestureCleanupRef.current?.()
      activeGestureCleanupRef.current = null
      if (activeFlipAnimRef.current) {
        try {
          activeFlipAnimRef.current.cancel()
        } catch {
          // Ignore already-finished animation cancel errors
        }
        activeFlipAnimRef.current = null
      }
      gestureInteractingRef.current = false
      flipInteractingRef.current = false
      if (reportedInteractingRef.current) {
        reportedInteractingRef.current = false
        onInteractionChangeRef.current?.(false)
      }
      for (const ctrl of uploadControllersRef.current.values()) {
        ctrl.abort()
      }
      uploadControllersRef.current.clear()
      // Only revoke local uncontrolled Blob URLs on unmount; parent-owned attachments persist across minimize/restore
      if (!isControlledAttachments) {
        revokeAtlasAttachmentUrls(attachmentsRef.current)
      }
    }
  }, [isControlledAttachments])

  // Close open composer popover when clicking outside footer or pressing Escape
  useEffect(() => {
    if (!openMenu || typeof document === 'undefined') return
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (target && footerRef.current?.contains(target)) return
      setOpenMenu(null)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setOpenMenu(null)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [openMenu])

  // Auto-size 1..5 line textarea height cleanly
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const nextH = Math.min(112, Math.max(24, el.scrollHeight))
    el.style.height = `${nextH}px`
  }, [draft])

  const placeholders = useMemo(
    () => ({
      image: t('drawer.archived.imagePlaceholder'),
      attachment: t('drawer.archived.attachmentPlaceholder'),
    }),
    [t],
  )

  // Reuse DSH's native main-conversation renderer + InputBar for active single-chat tabs (UX-4 R2-D)
  // and UX-5 `ApsisEmbeddedLounge` for active Lounge group room tabs (UX-6), gated per-tab by `isTabReady`
  // so hidden keep-alive Lounge tabs never mount/retain before `groupChatReady` is true (`P2-03`).
  const activeTabReady = isTabReady ? isTabReady(session) : true
  const useEmbeddedSingleChat = Boolean(
    renderEmbeddedConversation && !session.isGroup && !session.archived && enabled && activeTabReady,
  )
  const useEmbeddedLounge = Boolean(
    renderEmbeddedLounge && session.isGroup && !session.archived && enabled && activeTabReady,
  )
  const activeUsesEmbedded = useEmbeddedSingleChat || useEmbeddedLounge
  const activeLoungeSettingsOpen = useEmbeddedLounge && Boolean(loungeSettingsOpenByTab[session.id])

  const embeddedTabPanes = useMemo(() => {
    if (!enabled || (!renderEmbeddedConversation && !renderEmbeddedLounge)) return []
    const items: { readonly tab: AtlasSessionNode; readonly kind: 'single' | 'lounge' }[] = []
    for (const tab of effectiveTabs) {
      if (tab.archived) continue
      if (isTabReady && !isTabReady(tab)) continue
      if (tab.isGroup) {
        if (renderEmbeddedLounge) items.push({ tab, kind: 'lounge' })
      } else if (renderEmbeddedConversation) {
        items.push({ tab, kind: 'single' })
      }
    }
    return items
  }, [enabled, effectiveTabs, isTabReady, renderEmbeddedConversation, renderEmbeddedLounge])

  const [embeddedSessionRefsById, setEmbeddedSessionRefsById] = useState<
    Readonly<Record<string, EmbeddedSessionReferenceLike>>
  >({})

  const handleEmbeddedSessionRef = useCallback(
    (refSessionId: string, ref: EmbeddedSessionReferenceLike | null) => {
      setEmbeddedSessionRefsById(prev => {
        if (!ref) {
          if (!(refSessionId in prev)) return prev
          const next = { ...prev }
          delete next[refSessionId]
          return next
        }
        if (prev[refSessionId] === ref) return prev
        return { ...prev, [refSessionId]: ref }
      })
    },
    [],
  )

  const activeEmbeddedRef = embeddedSessionRefsById[session.id] ?? null

  const embeddedObserver = useAtlasEmbeddedSessionObserver({
    ctx,
    sessionId: session.id,
    sessionRef: activeEmbeddedRef,
    enabled: useEmbeddedSingleChat,
    hostRunning: session.streaming,
    placeholders,
    onMoonsHydrated,
  })

  const {
    snapshot,
    sendMessage,
    uploadAttachmentFile,
    selectModel,
    cancelRun,
    loadOlder,
  } = useAtlasLiveSession({
    ctx,
    sessionId: session.id,
    isGroup: session.isGroup,
    isArchived: session.archived,
    enabled: enabled && !activeUsesEmbedded,
    hostRunning: session.streaming,
    placeholders,
    onMoonsHydrated,
  })
  const activeRunning = useEmbeddedSingleChat
    ? embeddedObserver.running
    : useEmbeddedLounge
      ? session.streaming
      : snapshot.running
  const liveMoons = useEmbeddedSingleChat
    ? embeddedObserver.moons
    : useEmbeddedLounge
      ? EMPTY_ATLAS_MOONS
      : snapshot.moons
  const activeMoons = liveMoons.length > 0 ? liveMoons : session.moons
  const hasMoons = activeMoons.length > 0

  const activeMoonsRef = useRef(activeMoons)
  activeMoonsRef.current = activeMoons
  const sessionRef = useRef(session)
  sessionRef.current = session
  const onSelectMoonRef = useRef(onSelectMoon)
  onSelectMoonRef.current = onSelectMoon

  const openInlineArtifactForSession = useCallback(
    (
      targetSession: AtlasSessionNode,
      params: {
        readonly kind: ArtifactKind
        readonly lang: string
        readonly code: string
        readonly meta?: string
      },
    ) => {
      const isCurrentActive = targetSession.id === sessionRef.current.id
      const resolvedSession = isCurrentActive ? sessionRef.current : targetSession
      const moons = isCurrentActive ? activeMoonsRef.current : resolvedSession.moons
      const trimmedCode = params.code.trim()
      const matched =
        moons.find(
          m => m.artifactEntry?.kind === params.kind && m.artifactEntry.code === params.code,
        ) ??
        moons.find(
          m =>
            m.artifactKind === params.kind &&
            m.artifactEntry !== undefined &&
            m.artifactEntry.code.trim() === trimmedCode,
        )
      const targetMoon = matched ?? resolveAtlasSyntheticMoon(resolvedSession.id, params)
      onSelectMoonRef.current(targetMoon, resolvedSession)
    },
    [],
  )

  const openInlineArtifact = useCallback(
    (params: {
      readonly kind: ArtifactKind
      readonly lang: string
      readonly code: string
      readonly meta?: string
    }) => {
      openInlineArtifactForSession(sessionRef.current, params)
    },
    [openInlineArtifactForSession],
  )

  const handleEmbeddedArtifactOpen = useCallback(
    (req: EmbeddedArtifactOpenRequest): boolean => {
      openInlineArtifact({
        kind: req.kind,
        lang: req.lang,
        code: req.code,
        ...(req.meta ? { meta: req.meta } : {}),
      })
      return true
    },
    [openInlineArtifact],
  )

  const renderMarkdownCodeBlockForSession = useCallback(
    (
      targetSession: AtlasSessionNode,
      blockCtx: LoungeCodeBlockRenderContext,
    ): ReactNode | undefined => {
      const kind = classifyArtifactFence(blockCtx.language, blockCtx.code, blockCtx.meta)
      if (!kind) return undefined
      const normalizedLang = (blockCtx.language || kind).trim().toLowerCase()
      const handleOpen = (): void => {
        openInlineArtifactForSession(targetSession, {
          kind,
          lang: normalizedLang,
          code: blockCtx.code,
          ...(blockCtx.meta ? { meta: blockCtx.meta } : {}),
        })
      }
      if (kind === 'mermaid') {
        return (
          <MermaidInlineBlock
            code={blockCtx.code}
            {...(blockCtx.meta ? { meta: blockCtx.meta } : {})}
            streaming={blockCtx.streaming}
            t={t}
            onOpenInCanvas={handleOpen}
          >
            {blockCtx.defaultNode}
          </MermaidInlineBlock>
        )
      }
      return (
        <ArtifactCardBlock
          lang={normalizedLang}
          code={blockCtx.code}
          {...(blockCtx.meta ? { meta: blockCtx.meta } : {})}
          streaming={blockCtx.streaming}
          t={t}
          onOpenInCanvas={handleOpen}
        >
          {blockCtx.defaultNode}
        </ArtifactCardBlock>
      )
    },
    [openInlineArtifactForSession, t],
  )

  const renderMarkdownCodeBlock = useCallback(
    (blockCtx: LoungeCodeBlockRenderContext): ReactNode | undefined =>
      renderMarkdownCodeBlockForSession(sessionRef.current, blockCtx),
    [renderMarkdownCodeBlockForSession],
  )

  const groupedMessages = useMemo(
    () => groupAtlasFloatingMessages(snapshot.messages),
    [snapshot.messages],
  )

  // Map vertical mouse-wheel scrolling over the single-row artifact strip to smooth horizontal scroll
  useEffect(() => {
    const el = moonsStripRef.current
    if (!el || !hasMoons) return
    const onWheel = (event: WheelEvent): void => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
      const maxScrollLeft = el.scrollWidth - el.clientWidth
      if (maxScrollLeft <= 0) return
      event.preventDefault()
      const deltaPx =
        event.deltaMode === 1
          ? event.deltaY * 24
          : event.deltaMode === 2
            ? event.deltaY * el.clientWidth
            : event.deltaY
      el.scrollLeft = Math.max(0, Math.min(maxScrollLeft, el.scrollLeft + deltaPx))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [hasMoons])

  // Map vertical mouse-wheel scrolling over the overflowing tab strip to smooth horizontal scroll
  // and keep subtle horizontal overflow fade masks synchronized with scroll/resize/tab count.
  useEffect(() => {
    const el = tabStripRef.current
    if (!el) return
    const syncOverflow = (): void => {
      const maxScrollLeft = el.scrollWidth - el.clientWidth
      const nextLeft = el.scrollLeft > 2
      const nextRight = maxScrollLeft > 2 && el.scrollLeft < maxScrollLeft - 2
      setTabScrollOverflow(prev =>
        prev.left === nextLeft && prev.right === nextRight
          ? prev
          : { left: nextLeft, right: nextRight },
      )
    }
    const onWheel = (event: WheelEvent): void => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
      const maxScrollLeft = el.scrollWidth - el.clientWidth
      if (maxScrollLeft <= 0) return
      event.preventDefault()
      const deltaPx =
        event.deltaMode === 1
          ? event.deltaY * 24
          : event.deltaMode === 2
            ? event.deltaY * el.clientWidth
            : event.deltaY
      el.scrollLeft = Math.max(0, Math.min(maxScrollLeft, el.scrollLeft + deltaPx))
      syncOverflow()
    }
    syncOverflow()
    el.addEventListener('wheel', onWheel, { passive: false })
    el.addEventListener('scroll', syncOverflow, { passive: true })
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(syncOverflow) : null
    ro?.observe(el)
    return () => {
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('scroll', syncOverflow)
      ro?.disconnect()
    }
  }, [effectiveTabs.length, win.w])

  // Keep newly activated tab scrolled cleanly into view inside an overflowing tab strip
  useEffect(() => {
    const strip = tabStripRef.current
    if (!strip || typeof strip.querySelectorAll !== 'function') return
    const items = strip.querySelectorAll('[data-atlas-tab]')
    for (let i = 0; i < items.length; i += 1) {
      const node = items[i] as HTMLElement | undefined
      if (node && node.getAttribute('data-atlas-tab') === session.id) {
        if (typeof node.scrollIntoView === 'function') {
          node.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        }
        break
      }
    }
  }, [session.id, effectiveTabs.length])

  const handleBodyScroll = useCallback(() => {
    const el = bodyRef.current
    if (!el) return
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    stickToBottomRef.current = distFromBottom < 48
  }, [])

  useEffect(() => {
    const el = bodyRef.current
    if (!el || !stickToBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [snapshot.messages.length, snapshot.running, session.id])

  const handleHeaderPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0) return
      const targetEl = event.target as HTMLElement | null
      if (targetEl?.closest('button') || targetEl?.closest('[data-atlas-tab]')) return
      event.preventDefault()
      const activeWinId = windowIdRef.current
      onFocus(activeWinId)

      cancelActiveFlipAnim()
      activeGestureCleanupRef.current?.()
      const pointerId = event.pointerId
      const captureTarget = headRef.current ?? event.currentTarget
      const captured = trySetPointerCapture(captureTarget, pointerId)
      const startX = event.clientX
      const startY = event.clientY
      const originX = winRef.current.x
      const originY = winRef.current.y
      const sourceTabCount = effectiveTabsRef.current.length
      const doc = sectionRef.current?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
      const searchRoot = sectionRef.current?.parentElement ?? doc?.body ?? doc
      let lastDx = 0
      let lastDy = 0
      let moved = false
      let mergeTargetWindowId: string | null = null
      let mergeTargetInsertIdx: number | null = null
      let wasHoveringMerge = false
      let rafId: number | null = null
      let finished = false

      const applyDragTransform = (): void => {
        rafId = null
        const el = sectionRef.current
        if (el) {
          el.style.transform = `translate3d(${Math.round(lastDx)}px, ${Math.round(lastDy)}px, 0)`
        }
      }

      const cleanup = (mode: 'commit' | 'revert' | 'abort'): void => {
        if (finished) return
        finished = true
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId)
          rafId = null
        }
        if (captured) {
          tryReleasePointerCapture(captureTarget, pointerId)
        }
        const el = sectionRef.current
        if (el) {
          el.style.transform = ''
          el.removeAttribute('data-atlas-merge-source')
        }
        if (wasHoveringMerge) {
          wasHoveringMerge = false
          onTabDragChange?.(null)
        }
        setInteractingTracked(false)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('keydown', onEsc, true)
        window.removeEventListener('blur', onBlur)
        if (activeGestureCleanupRef.current === abortCleanup) {
          activeGestureCleanupRef.current = null
        }
        if (mode !== 'commit') return
        if (mergeTargetWindowId) {
          if (onMergeWindow) {
            onMergeWindow(activeWinId, mergeTargetWindowId, mergeTargetInsertIdx ?? undefined)
          } else {
            onMergeTab?.(
              activeWinId,
              sessionRef.current.id,
              mergeTargetWindowId,
              mergeTargetInsertIdx ?? undefined,
            )
          }
          return
        }
        if (moved) {
          onUpdateGeometry(activeWinId, {
            x: originX + lastDx,
            y: originY + lastDy,
          })
        }
      }

      const onMove = (moveEv: PointerEvent): void => {
        if (moveEv.pointerId !== pointerId) return
        if (typeof moveEv.buttons === 'number' && moveEv.buttons === 0) {
          cleanup('commit')
          return
        }
        lastDx = moveEv.clientX - startX
        lastDy = moveEv.clientY - startY
        moved = true
        if (typeof requestAnimationFrame === 'function') {
          if (rafId === null) {
            rafId = requestAnimationFrame(applyDragTransform)
          }
        } else {
          applyDragTransform()
        }

        // Allow dragging non-tab header space onto another window's header to merge all tabs at once
        if (Math.hypot(lastDx, lastDy) > 6 && (onMergeWindow || onMergeTab)) {
          const otherHit = hitTestOtherWindowHeaderInLayer(
            searchRoot,
            moveEv.clientX,
            moveEv.clientY,
            activeWinId,
          )
          if (otherHit) {
            mergeTargetWindowId = otherHit.windowId
            mergeTargetInsertIdx = otherHit.insertIndex
            wasHoveringMerge = true
            sectionRef.current?.setAttribute('data-atlas-merge-source', 'true')
            onTabDragChange?.({
              sourceWindowId: activeWinId,
              sessionId: sessionRef.current.id,
              title: sessionRef.current.title,
              partnerColor: sessionRef.current.partnerColor,
              tabCount: sourceTabCount,
              clientX: moveEv.clientX,
              clientY: moveEv.clientY,
              mode: 'merge',
              targetWindowId: otherHit.windowId,
              insertIndex: otherHit.insertIndex,
            })
            return
          }
        }
        if (wasHoveringMerge) {
          wasHoveringMerge = false
          mergeTargetWindowId = null
          mergeTargetInsertIdx = null
          sectionRef.current?.removeAttribute('data-atlas-merge-source')
          onTabDragChange?.(null)
        }
      }

      const abortCleanup = (): void => cleanup('abort')
      const onUp = (upEv: PointerEvent): void => {
        if (upEv.pointerId !== pointerId) return
        cleanup('commit')
      }
      const onCancel = (cancelEv: PointerEvent): void => {
        if (cancelEv.pointerId !== pointerId) return
        cleanup('revert')
      }
      const onEsc = (keyEv: KeyboardEvent): void => {
        const legacyCode = (keyEv as KeyboardEvent & { readonly keyCode?: number }).keyCode
        if (keyEv.isComposing || legacyCode === 229) return
        if (keyEv.key === 'Escape') {
          keyEv.preventDefault()
          keyEv.stopPropagation()
          keyEv.stopImmediatePropagation?.()
          cleanup('revert')
        }
      }
      const onBlur = (): void => {
        cleanup('revert')
      }
      setInteractingTracked(true)
      activeGestureCleanupRef.current = abortCleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('keydown', onEsc, { capture: true })
      window.addEventListener('blur', onBlur)
    },
    [cancelActiveFlipAnim, onFocus, onMergeTab, onMergeWindow, onTabDragChange, onUpdateGeometry, setInteractingTracked],
  )

  const handleTabPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, tab: AtlasSessionNode) => {
      if (event.button === 1) {
        // Prevent browser autoscroll on middle-click press; close ONLY once in `onAuxClick` (P0 fix).
        event.preventDefault()
        event.stopPropagation()
        return
      }
      if (event.button !== 0) return
      if ((event.target as HTMLElement | null)?.closest('[data-atlas-tab-close]')) return
      event.stopPropagation()
      event.preventDefault()

      const activeWinId = windowIdRef.current
      onFocus(activeWinId)
      if (tab.id !== sessionRef.current.id) {
        onSelectTab?.(activeWinId, tab.id)
      }

      cancelActiveFlipAnim()
      activeGestureCleanupRef.current?.()
      const pointerId = event.pointerId
      // Capture on the persistent header element (not the tab element which unmounts on detach).
      const captureTarget = headRef.current
      const captured = trySetPointerCapture(captureTarget, pointerId)
      const startX = event.clientX
      const startY = event.clientY
      const originX = winRef.current.x
      const originY = winRef.current.y
      const sourceTabCount = effectiveTabsRef.current.length
      const sourceTabIndex = Math.max(
        0,
        effectiveTabsRef.current.findIndex(item => item.id === tab.id),
      )

      let dragActivated = false
      let reorderedDuringDrag = false
      let mode: 'idle' | 'reorder' | 'detach' | 'merge' | 'move-single' | 'live-detached' = 'idle'
      let mergeTargetWindowId: string | null = null
      let mergeTargetInsertIdx: number | null = null
      let wasShowingOverlay = false
      let lastClientX = startX
      let lastClientY = startY
      let lastDx = 0
      let lastDy = 0
      let rafId: number | null = null
      let finished = false

      // When a tab from a multi-tab window crosses the header tear-out threshold, we spawn a real
      // floating window immediately on the spot and seamlessly hand GPU-composited drag follow to it.
      let detachedSession: {
        readonly windowId: string
        readonly anchorClientX: number
        readonly anchorClientY: number
        readonly originX: number
        readonly originY: number
        movedAfterDetach: boolean
        el: HTMLElement | null
      } | null = null

      const doc = sectionRef.current?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
      const searchRoot = sectionRef.current?.parentElement ?? doc?.body ?? doc

      const resolveDetachedEl = (): HTMLElement | null => {
        if (!detachedSession) return null
        if (detachedSession.el && detachedSession.el.parentNode) {
          return detachedSession.el
        }
        detachedSession.el = findWindowElementById(searchRoot, detachedSession.windowId)
        return detachedSession.el
      }

      const tryReorderInSource = (cx: number): void => {
        if (!onReorderTab || sourceTabCount < 2) return
        const strip = tabStripRef.current
        if (!strip || typeof strip.querySelectorAll !== 'function') return
        const tabEls = strip.querySelectorAll('[data-atlas-tab]')
        if (tabEls.length < 2) return
        let targetIdx = tabEls.length - 1
        let measuredAny = false
        for (let i = 0; i < tabEls.length; i += 1) {
          const tEl = tabEls[i] as HTMLElement | undefined
          if (!tEl || typeof tEl.getBoundingClientRect !== 'function') continue
          const r = tEl.getBoundingClientRect()
          if (r.width <= 0) continue
          measuredAny = true
          if (cx < r.left + r.width * 0.5) {
            targetIdx = i
            break
          }
        }
        if (!measuredAny) return
        const curIdx = effectiveTabsRef.current.findIndex(item => item.id === tab.id)
        if (curIdx >= 0 && curIdx !== targetIdx) {
          reorderedDuringDrag = true
          onReorderTab(activeWinId, tab.id, targetIdx)
        }
      }

      const applyActiveWindowTransform = (): void => {
        rafId = null
        if (detachedSession) {
          const detEl = resolveDetachedEl()
          if (detEl) {
            const ddx = lastClientX - detachedSession.anchorClientX
            const ddy = lastClientY - detachedSession.anchorClientY
            detEl.style.transform = `translate3d(${Math.round(ddx)}px, ${Math.round(ddy)}px, 0)`
            detEl.setAttribute('data-atlas-live-dragging', 'true')
            if (mergeTargetWindowId) {
              detEl.setAttribute('data-atlas-merge-source', 'true')
            } else {
              detEl.removeAttribute('data-atlas-merge-source')
            }
          }
          return
        }
        const el = sectionRef.current
        if (el && (mode === 'move-single' || (sourceTabCount <= 1 && mode === 'merge'))) {
          el.style.transform = `translate3d(${Math.round(lastDx)}px, ${Math.round(lastDy)}px, 0)`
        }
      }

      const scheduleWindowTransform = (): void => {
        if (typeof requestAnimationFrame === 'function') {
          if (rafId === null) {
            rafId = requestAnimationFrame(applyActiveWindowTransform)
          }
        } else {
          applyActiveWindowTransform()
        }
      }

      const clearAllTransforms = (): void => {
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId)
          rafId = null
        }
        const el = sectionRef.current
        if (el) {
          el.style.transform = ''
          el.removeAttribute('data-atlas-merge-source')
        }
        const detEl = resolveDetachedEl()
        if (detEl) {
          detEl.style.transform = ''
          detEl.removeAttribute('data-atlas-merge-source')
          detEl.removeAttribute('data-atlas-live-dragging')
        }
      }

      const cleanup = (finishMode: 'commit' | 'revert' | 'abort'): void => {
        if (finished) return
        finished = true
        clearAllTransforms()
        if (captured) {
          tryReleasePointerCapture(captureTarget, pointerId)
        }
        setDraggingTabId(null)
        if (wasShowingOverlay) {
          wasShowingOverlay = false
          onTabDragChange?.(null)
        }
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('keydown', onEsc, true)
        window.removeEventListener('blur', onBlur)
        if (activeGestureCleanupRef.current === abortCleanup) {
          activeGestureCleanupRef.current = null
        }

        if (finishMode === 'abort') {
          setInteractingTracked(false)
          return
        }

        if (finishMode === 'revert') {
          // Cancelling (`Escape`/`pointercancel`/`blur`) restores full pre-detach snapshot when supported (`R2-P2-04`),
          // strictly BEFORE broadcasting `onInteractionChange(false)`.
          if (detachedSession) {
            if (onCancelDetachedTab) {
              onCancelDetachedTab(detachedSession.windowId)
            } else if (onMergeWindow) {
              onMergeWindow(detachedSession.windowId, activeWinId, sourceTabIndex)
            } else {
              onMergeTab?.(detachedSession.windowId, tab.id, activeWinId, sourceTabIndex)
            }
          } else if (reorderedDuringDrag && onReorderTab) {
            onReorderTab(activeWinId, tab.id, sourceTabIndex)
          }
          setInteractingTracked(false)
          return
        }
        if (!dragActivated) {
          setInteractingTracked(false)
          return
        }

        if (detachedSession) {
          if (mode === 'merge' && mergeTargetWindowId) {
            if (onMergeWindow) {
              onMergeWindow(
                detachedSession.windowId,
                mergeTargetWindowId,
                mergeTargetInsertIdx ?? undefined,
              )
            } else {
              onMergeTab?.(
                detachedSession.windowId,
                tab.id,
                mergeTargetWindowId,
                mergeTargetInsertIdx ?? undefined,
              )
            }
          } else if (detachedSession.movedAfterDetach) {
            const ddx = lastClientX - detachedSession.anchorClientX
            const ddy = lastClientY - detachedSession.anchorClientY
            onUpdateGeometry(detachedSession.windowId, {
              x: detachedSession.originX + ddx,
              y: detachedSession.originY + ddy,
            })
          }
          setInteractingTracked(false)
          return
        }

        if (mode === 'merge' && mergeTargetWindowId) {
          if (sourceTabCount <= 1 && onMergeWindow) {
            onMergeWindow(activeWinId, mergeTargetWindowId, mergeTargetInsertIdx ?? undefined)
          } else {
            onMergeTab?.(
              activeWinId,
              tab.id,
              mergeTargetWindowId,
              mergeTargetInsertIdx ?? undefined,
            )
          }
        } else if (mode === 'detach') {
          onDetachTab?.(activeWinId, tab.id, {
            clientX: lastClientX,
            clientY: lastClientY,
          })
        } else if (mode === 'move-single') {
          onUpdateGeometry(activeWinId, {
            x: originX + lastDx,
            y: originY + lastDy,
          })
        }
        setInteractingTracked(false)
      }

      const onMove = (moveEv: PointerEvent): void => {
        if (moveEv.pointerId !== pointerId) return
        if (typeof moveEv.buttons === 'number' && moveEv.buttons === 0) {
          cleanup('commit')
          return
        }
        lastClientX = moveEv.clientX
        lastClientY = moveEv.clientY
        lastDx = moveEv.clientX - startX
        lastDy = moveEv.clientY - startY

        if (!dragActivated) {
          if (Math.hypot(lastDx, lastDy) <= 6) return
          dragActivated = true
          setInteractingTracked(true)
          if (sourceTabCount > 1) {
            setDraggingTabId(tab.id)
          }
        }

        // Stage B: Already live-detached into a real floating window -> drag that live window directly
        // and allow merging it into any other floating window (including back into the source window!).
        if (detachedSession) {
          detachedSession.movedAfterDetach = true
          const otherHit =
            onMergeWindow || onMergeTab
              ? hitTestOtherWindowHeaderInLayer(
                  searchRoot,
                  lastClientX,
                  lastClientY,
                  detachedSession.windowId,
                )
              : null
          if (otherHit) {
            mode = 'merge'
            mergeTargetWindowId = otherHit.windowId
            mergeTargetInsertIdx = otherHit.insertIndex
            wasShowingOverlay = true
            resolveDetachedEl()?.setAttribute('data-atlas-merge-source', 'true')
            onTabDragChange?.({
              sourceWindowId: detachedSession.windowId,
              sessionId: tab.id,
              title: tab.title,
              partnerColor: tab.partnerColor,
              tabCount: 1,
              clientX: lastClientX,
              clientY: lastClientY,
              mode: 'merge',
              targetWindowId: otherHit.windowId,
              insertIndex: otherHit.insertIndex,
            })
          } else {
            mode = 'live-detached'
            mergeTargetWindowId = null
            mergeTargetInsertIdx = null
            resolveDetachedEl()?.removeAttribute('data-atlas-merge-source')
            if (wasShowingOverlay) {
              wasShowingOverlay = false
              onTabDragChange?.(null)
            }
          }
          scheduleWindowTransform()
          return
        }

        // Stage A1: Direct hover onto another visible floating window's header -> highlight merge target
        const otherHit =
          onMergeWindow || onMergeTab
            ? hitTestOtherWindowHeaderInLayer(searchRoot, lastClientX, lastClientY, activeWinId)
            : null
        if (otherHit) {
          mode = 'merge'
          mergeTargetWindowId = otherHit.windowId
          mergeTargetInsertIdx = otherHit.insertIndex
          wasShowingOverlay = true
          if (sourceTabCount <= 1) {
            sectionRef.current?.setAttribute('data-atlas-merge-source', 'true')
            scheduleWindowTransform()
          }
          onTabDragChange?.({
            sourceWindowId: activeWinId,
            sessionId: tab.id,
            title: tab.title,
            partnerColor: tab.partnerColor,
            tabCount: 1,
            clientX: lastClientX,
            clientY: lastClientY,
            mode: 'merge',
            targetWindowId: otherHit.windowId,
            insertIndex: otherHit.insertIndex,
          })
          return
        }

        mergeTargetWindowId = null
        mergeTargetInsertIdx = null
        sectionRef.current?.removeAttribute('data-atlas-merge-source')

        // Stage A2: Single-tab window dragged outside another header smoothly moves the whole window
        if (sourceTabCount <= 1) {
          mode = 'move-single'
          if (wasShowingOverlay) {
            wasShowingOverlay = false
            onTabDragChange?.(null)
          }
          scheduleWindowTransform()
          return
        }

        // Stage A3: Multi-tab window — stay inside header band to reorder, or tear out to spawn a live window immediately!
        const hRect =
          headRef.current && typeof headRef.current.getBoundingClientRect === 'function'
            ? headRef.current.getBoundingClientRect()
            : null
        const hasLayoutRect = Boolean(
          hRect && hRect.width > 0 && hRect.height > 0 && hRect.height <= 120,
        )
        const inSourceBand = hasLayoutRect
          ? lastClientY >= hRect!.top - 26 &&
            lastClientY <= hRect!.bottom + 30 &&
            lastClientX >= hRect!.left - 24 &&
            lastClientX <= hRect!.right + 24
          : Math.abs(lastDy) <= 36 && Math.abs(lastDx) <= 180

        if (inSourceBand) {
          mode = 'reorder'
          tryReorderInSource(lastClientX)
          if (wasShowingOverlay) {
            wasShowingOverlay = false
            onTabDragChange?.(null)
          }
          return
        }

        // Tear-out crossed! Spawn a real floating window right now and hand drag control over to it
        const spawned = onDetachTab?.(activeWinId, tab.id, {
          clientX: lastClientX,
          clientY: lastClientY,
        })
        if (spawned && spawned.windowId) {
          detachedSession = {
            windowId: spawned.windowId,
            anchorClientX: lastClientX,
            anchorClientY: lastClientY,
            originX: spawned.x,
            originY: spawned.y,
            movedAfterDetach: false,
            el: null,
          }
          mode = 'live-detached'
          setDraggingTabId(null)
          if (wasShowingOverlay) {
            wasShowingOverlay = false
            onTabDragChange?.(null)
          }
          return
        }

        // Fallback when caller does not return synchronous spawn info: preview ghost until pointerup
        mode = 'detach'
        wasShowingOverlay = true
        onTabDragChange?.({
          sourceWindowId: activeWinId,
          sessionId: tab.id,
          title: tab.title,
          partnerColor: tab.partnerColor,
          tabCount: 1,
          clientX: lastClientX,
          clientY: lastClientY,
          mode: 'detach',
          targetWindowId: null,
          insertIndex: null,
        })
      }

      const abortCleanup = (): void => cleanup('abort')
      const onUp = (upEv: PointerEvent): void => {
        if (upEv.pointerId !== pointerId) return
        lastClientX = upEv.clientX
        lastClientY = upEv.clientY
        lastDx = upEv.clientX - startX
        lastDy = upEv.clientY - startY
        cleanup('commit')
      }
      const onCancel = (cancelEv: PointerEvent): void => {
        if (cancelEv.pointerId !== pointerId) return
        cleanup('revert')
      }
      const onEsc = (keyEv: KeyboardEvent): void => {
        const legacyCode = (keyEv as KeyboardEvent & { readonly keyCode?: number }).keyCode
        if (keyEv.isComposing || legacyCode === 229) return
        if (keyEv.key === 'Escape') {
          keyEv.preventDefault()
          keyEv.stopPropagation()
          keyEv.stopImmediatePropagation?.()
          cleanup('revert')
        }
      }
      const onBlur = (): void => {
        cleanup('revert')
      }

      activeGestureCleanupRef.current = abortCleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('keydown', onEsc, { capture: true })
      window.addEventListener('blur', onBlur)
    },
    [
      cancelActiveFlipAnim,
      onFocus,
      onSelectTab,
      onReorderTab,
      onDetachTab,
      onCancelDetachedTab,
      onMergeTab,
      onMergeWindow,
      onTabDragChange,
      onUpdateGeometry,
      setInteractingTracked,
    ],
  )

  const handleResizePointerDown = useCallback(
    (dir: ResizeDir) => (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      event.stopPropagation()
      event.preventDefault()
      const activeWinId = windowIdRef.current
      onFocus(activeWinId)

      cancelActiveFlipAnim()
      activeGestureCleanupRef.current?.()
      const pointerId = event.pointerId
      const captureTarget = event.currentTarget
      const captured = trySetPointerCapture(captureTarget, pointerId)
      const startX = event.clientX
      const startY = event.clientY
      const ox = winRef.current.x
      const oy = winRef.current.y
      const ow = winRef.current.w
      const oh = winRef.current.h
      const rightAnchor = ox + ow
      const bottomAnchor = oy + oh
      const stageBounds = readAtlasStageBounds(sectionRef.current)
      const minLeft = Math.min(ox, 8)
      const minTop = Math.min(oy, 56)
      let latestRect: { x: number; y: number; w: number; h: number } | null = null
      let rafId: number | null = null
      let finished = false

      // Lock heavy embedded conversation/lounge body to its pre-resize layout box while dragging
      // so the crystal-glass frame resizes at full refresh rate with zero per-frame DOM reflow.
      const hostEl = sectionRef.current
      if (hostEl) {
        const stackEl =
          typeof hostEl.querySelector === 'function'
            ? hostEl.querySelector<HTMLElement>('[data-atlas-embedded-stack]')
            : null
        const lockW = stackEl?.clientWidth || ow
        const lockH = stackEl?.clientHeight || Math.max(0, oh - 40)
        if (lockW > 0 && lockH > 0) {
          hostEl.style.setProperty('--apsis-atlas-resize-lock-w', `${Math.round(lockW)}px`)
          hostEl.style.setProperty('--apsis-atlas-resize-lock-h', `${Math.round(lockH)}px`)
        }
        hostEl.setAttribute('data-atlas-resizing', 'true')
        hostEl.setAttribute('data-atlas-resize-dir', dir)
      }

      const releaseResizeLock = (): void => {
        const el = sectionRef.current
        if (!el) return
        el.removeAttribute('data-atlas-resizing')
        el.removeAttribute('data-atlas-resize-dir')
        el.style.removeProperty('--apsis-atlas-resize-lock-w')
        el.style.removeProperty('--apsis-atlas-resize-lock-h')
      }

      const applyDomResizePreview = (rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }): void => {
        const el = sectionRef.current
        if (!el) return
        el.style.left = `${Math.round(rect.x)}px`
        el.style.top = `${Math.round(rect.y)}px`
        el.style.width = `${Math.round(rect.w)}px`
        el.style.height = `${Math.round(rect.h)}px`
      }

      const flushPreview = (): void => {
        rafId = null
        if (!latestRect) return
        applyDomResizePreview(latestRect)
      }

      const cleanup = (finishMode: 'commit' | 'revert' | 'abort'): void => {
        if (finished) return
        finished = true
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId)
          rafId = null
        }
        if (captured) {
          tryReleasePointerCapture(captureTarget, pointerId)
        }
        releaseResizeLock()
        if (finishMode === 'commit') {
          // ALWAYS reset DOM inline preview styles back to canonical pre-gesture props BEFORE
          // committing so a boundary clamp returning unchanged `win` never leaves stale
          // out-of-bounds preview styles stuck on the DOM (`R2-P2-03`).
          applyDomResizePreview({ x: ox, y: oy, w: ow, h: oh })
          if (latestRect) {
            onUpdateGeometry(activeWinId, latestRect)
          }
        } else {
          // Revert inline DOM preview without calling `onUpdateGeometry` so tiled state (`isTiled`/`preTileSnapshot`) stays intact (`P2-07`)
          applyDomResizePreview({ x: ox, y: oy, w: ow, h: oh })
        }
        latestRect = null
        setInteractingTracked(false)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('keydown', onEsc, true)
        window.removeEventListener('blur', onBlur)
        if (activeGestureCleanupRef.current === abortCleanup) {
          activeGestureCleanupRef.current = null
        }
      }

      const onMove = (moveEv: PointerEvent): void => {
        if (moveEv.pointerId !== pointerId) return
        if (typeof moveEv.buttons === 'number' && moveEv.buttons === 0) {
          cleanup('commit')
          return
        }
        const dx = moveEv.clientX - startX
        const dy = moveEv.clientY - startY
        let nx = ox
        let ny = oy
        let nw = ow
        let nh = oh
        if (dir.includes('e')) {
          nw = Math.max(ATLAS_MIN_WINDOW_W, ow + dx)
          if (stageBounds) {
            const maxW = Math.max(ATLAS_MIN_WINDOW_W, Math.max(ow, stageBounds.width - ox - 8))
            nw = Math.min(nw, maxW)
          }
        }
        if (dir.includes('s')) {
          nh = Math.max(ATLAS_MIN_WINDOW_H, oh + dy)
          if (stageBounds) {
            const maxH = Math.max(
              ATLAS_MIN_WINDOW_H,
              Math.max(oh, stageBounds.height - oy - ATLAS_WINDOW_BOTTOM_SAFE_PX),
            )
            nh = Math.min(nh, maxH)
          }
        }
        if (dir.includes('w')) {
          const maxW = Math.max(ATLAS_MIN_WINDOW_W, rightAnchor - minLeft)
          nw = Math.min(maxW, Math.max(ATLAS_MIN_WINDOW_W, ow - dx))
          nx = rightAnchor - nw
        }
        if (dir.includes('n')) {
          const maxH = Math.max(ATLAS_MIN_WINDOW_H, bottomAnchor - minTop)
          nh = Math.min(maxH, Math.max(ATLAS_MIN_WINDOW_H, oh - dy))
          ny = bottomAnchor - nh
        }
        latestRect = { x: nx, y: ny, w: nw, h: nh }
        if (typeof requestAnimationFrame === 'function') {
          if (rafId === null) {
            rafId = requestAnimationFrame(flushPreview)
          }
        } else {
          flushPreview()
        }
      }
      const abortCleanup = (): void => cleanup('abort')
      const onUp = (upEv: PointerEvent): void => {
        if (upEv.pointerId !== pointerId) return
        cleanup('commit')
      }
      const onCancel = (cancelEv: PointerEvent): void => {
        if (cancelEv.pointerId !== pointerId) return
        cleanup('revert')
      }
      const onEsc = (keyEv: KeyboardEvent): void => {
        const legacyCode = (keyEv as KeyboardEvent & { readonly keyCode?: number }).keyCode
        if (keyEv.isComposing || legacyCode === 229) return
        if (keyEv.key === 'Escape') {
          keyEv.preventDefault()
          keyEv.stopPropagation()
          keyEv.stopImmediatePropagation?.()
          cleanup('revert')
        }
      }
      const onBlur = (): void => {
        cleanup('revert')
      }
      setInteractingTracked(true)
      activeGestureCleanupRef.current = abortCleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('keydown', onEsc, { capture: true })
      window.addEventListener('blur', onBlur)
    },
    [cancelActiveFlipAnim, onFocus, onUpdateGeometry, setInteractingTracked],
  )

  // ── Attachment Ingestion (file picker, clipboard paste, drag-drop) ──
  const ingestFiles = useCallback(
    async (files: readonly File[]) => {
      if (files.length === 0 || !snapshot.canSend) return
      const targetSessionId = session.id
      const currentCount = attachmentsRef.current.length
      const remaining = Math.max(0, maxAttachments - currentCount)
      const slice = files.slice(0, remaining)
      if (slice.length === 0) return

      const applyForTarget = (
        updater: (prev: readonly AtlasPendingAttachment[]) => readonly AtlasPendingAttachment[],
      ): void => {
        if (onAttachmentsChange) {
          onAttachmentsChange(targetSessionId, updater)
        } else if (sessionRef.current.id === targetSessionId) {
          setLocalAttachments(updater)
        }
      }

      const placeholdersPending: AtlasPendingAttachment[] = slice.map((file, i) => ({
        id: `pending-${Date.now()}-${String(i)}-${Math.random().toString(36).slice(2, 6)}`,
        kind: (file.type || '').toLowerCase().startsWith('image/') ? 'image' : 'file',
        name: file.name || 'attachment',
        mimeType: file.type || 'application/octet-stream',
        sizeBytes: file.size,
        file,
        status: 'uploading',
      }))
      applyForTarget(prev => [...prev, ...placeholdersPending])

      await Promise.all(
        slice.map(async (file, idx) => {
          const tempId = placeholdersPending[idx]!.id
          const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null
          if (ctrl) uploadControllersRef.current.set(tempId, ctrl)
          try {
            const settled = await uploadAttachmentFile(file, {
              ...(ctrl ? { signal: ctrl.signal } : {}),
              existingCount: currentCount + idx,
            })
            uploadControllersRef.current.delete(tempId)
            if (!mountedRef.current || ctrl?.signal.aborted) {
              revokeAtlasAttachmentUrls([settled])
              return
            }
            applyForTarget(prev => {
              if (!prev.some(item => item.id === tempId)) {
                revokeAtlasAttachmentUrls([settled])
                return prev
              }
              return prev.map(item => (item.id === tempId ? settled : item))
            })
          } catch {
            uploadControllersRef.current.delete(tempId)
          }
        }),
      )
    },
    [uploadAttachmentFile, snapshot.canSend, maxAttachments, onAttachmentsChange, session.id],
  )

  const handleFileChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const files = event.target.files ? Array.from(event.target.files) : []
      event.target.value = ''
      if (files.length > 0) void ingestFiles(files)
    },
    [ingestFiles],
  )

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const files: File[] = []
      const items = event.clipboardData?.items
      if (items && items.length > 0) {
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i]
          if (item && item.kind === 'file') {
            const f = item.getAsFile()
            if (f) files.push(f)
          }
        }
      } else if (event.clipboardData?.files && event.clipboardData.files.length > 0) {
        files.push(...Array.from(event.clipboardData.files))
      }
      if (files.length > 0) {
        event.preventDefault()
        void ingestFiles(files)
      }
    },
    [ingestFiles],
  )

  const handleDragOver = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!snapshot.canSend) return
      if (Array.from(event.dataTransfer?.types ?? []).includes('Files')) {
        event.preventDefault()
        setDropActive(true)
      }
    },
    [snapshot.canSend],
  )

  const handleDragLeave = useCallback(() => {
    setDropActive(false)
  }, [])

  const handleDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      setDropActive(false)
      if (!snapshot.canSend) return
      const files = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : []
      if (files.length > 0) {
        event.preventDefault()
        void ingestFiles(files)
      }
    },
    [snapshot.canSend, ingestFiles],
  )

  const handleRemoveAttachment = useCallback(
    (id: string) => {
      const ctrl = uploadControllersRef.current.get(id)
      if (ctrl) {
        ctrl.abort()
        uploadControllersRef.current.delete(id)
      }
      updateAttachments(prev => {
        const target = prev.find(a => a.id === id)
        if (target) revokeAtlasAttachmentUrls([target])
        return prev.filter(a => a.id !== id)
      })
    },
    [updateAttachments],
  )

  const hasUploadingAttachment = attachments.some(a => a.status === 'uploading')
  const readyAttachments = useMemo(
    () => attachments.filter(a => a.status === 'ready'),
    [attachments],
  )
  const hasPayload = draft.trim().length > 0 || readyAttachments.length > 0

  const handleSubmit = useCallback(async () => {
    const submittedRaw = draft
    const trimmed = submittedRaw.trim()
    if ((!trimmed && readyAttachments.length === 0) || sending || !snapshot.canSend || hasUploadingAttachment) {
      return
    }
    // Typing `/model` directly opens the live model picker instead of sending a prompt
    if (!session.isGroup && /^\/model$/iu.test(trimmed) && snapshot.modelInfo.canSwitch) {
      updateDraft('')
      setOpenMenu('model')
      return
    }
    setSending(true)
    setOpenMenu(null)
    stickToBottomRef.current = true
    const currentAttachments = readyAttachments
    const submittedIds = new Set(currentAttachments.map(a => a.id))
    try {
      const accepted = await sendMessage(trimmed, {
        mode: 'queue',
        attachments: currentAttachments,
      })
      if (accepted) {
        // Clear ONLY the submitted draft/attachments so items added during in-flight submit are preserved!
        if (draftRef.current === submittedRaw) {
          updateDraft('')
        }
        if (submittedIds.size > 0) {
          updateAttachments(prev => {
            const removed = prev.filter(a => submittedIds.has(a.id))
            revokeAtlasAttachmentUrls(removed)
            return prev.filter(a => !submittedIds.has(a.id))
          })
        }
      }
    } finally {
      if (mountedRef.current) setSending(false)
    }
  }, [
    draft,
    readyAttachments,
    sending,
    snapshot.canSend,
    snapshot.modelInfo.canSwitch,
    hasUploadingAttachment,
    session.isGroup,
    sendMessage,
    updateDraft,
    updateAttachments,
  ])

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      const nativeEv = event.nativeEvent as KeyboardEvent & { readonly keyCode?: number }
      if (composingRef.current || nativeEv.isComposing || nativeEv.keyCode === 229) {
        return
      }
      if (event.key === 'Escape' && openMenu) {
        event.preventDefault()
        setOpenMenu(null)
        return
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault()
        void handleSubmit()
      }
    },
    [openMenu, handleSubmit],
  )

  const insertTokenIntoDraft = useCallback(
    (token: string) => {
      const next = draft.length === 0 || /\s$/.test(draft) ? `${draft}${token}` : `${draft} ${token}`
      updateDraft(next)
      setOpenMenu(null)
      textareaRef.current?.focus()
    },
    [draft, updateDraft],
  )

  const handleSelectModelOption = useCallback(
    async (provider: string, model: string) => {
      if (switchingModel) return
      setSwitchingModel(true)
      setOpenMenu(null)
      try {
        await selectModel(provider, model)
      } finally {
        if (mountedRef.current) setSwitchingModel(false)
      }
    },
    [selectModel, switchingModel],
  )

  const showStop = snapshot.running && !hasPayload

  const memoryLabel =
    snapshot.memoryMode === 'incognito'
      ? t('chat.memory.badge.incognito')
      : snapshot.memoryMode === 'readonly'
        ? t('chat.memory.badge.readonly')
        : snapshot.memoryMode === 'write'
          ? t('chat.memory.badge.write')
          : null

  const groupedModels = useMemo(() => {
    const groups = new Map<string, { readonly providerName: string; readonly items: typeof snapshot.modelInfo.options[number][] }>()
    for (const opt of snapshot.modelInfo.options) {
      const existing = groups.get(opt.provider)
      if (existing) {
        existing.items.push(opt)
      } else {
        groups.set(opt.provider, { providerName: opt.providerName, items: [opt] })
      }
    }
    return [...groups.entries()]
  }, [snapshot.modelInfo.options])

  const winStyle: CSSProperties = {
    left: `${win.x}px`,
    top: `${win.y}px`,
    width: `${win.w}px`,
    height: `${win.h}px`,
    zIndex: win.z,
  }

  return (
    <section
      ref={sectionRef}
      className={cx(
        css.floatWin,
        focused && css.focused,
        interacting && css.interacting,
        mergeDropActive && css.mergeTargetWin,
        win.animateLayout && css.animatingLayout,
        win.justSpawned && css.spawning,
      )}
      style={winStyle}
      data-apsis-atlas-window={session.id}
      data-apsis-drop-scope={session.isGroup ? 'lounge' : 'atlas-window'}
      data-atlas-window-id={windowId}
      data-atlas-tab-count={effectiveTabs.length}
      data-focused={focused ? 'true' : 'false'}
      aria-label={session.title}
      onPointerDown={() => onFocus(windowId)}
    >
      <header
        ref={headRef}
        className={cx(
          css.head,
          isMultiTab && css.headTabbed,
          mergeDropActive && css.headMergeTarget,
        )}
        data-atlas-window-head={windowId}
        data-atlas-merge-target={mergeDropActive ? 'true' : 'false'}
        onPointerDown={handleHeaderPointerDown}
      >
        <div className={css.tabArea}>
          <div
            ref={tabStripRef}
            className={cx(css.tabStrip, isMultiTab && css.tabStripMulti)}
            role="tablist"
            aria-label={t('atlas.window.tabList')}
            data-atlas-tab-strip="true"
            data-scroll-left={tabScrollOverflow.left ? 'true' : 'false'}
            data-scroll-right={tabScrollOverflow.right ? 'true' : 'false'}
          >
            {effectiveTabs.map((tab, idx) => {
              const isActive = tab.id === session.id
              const isTabRunning = isActive ? activeRunning : tab.streaming
              const isDraggingThis = draggingTabId === tab.id
              const showInsertBefore = mergeDropActive && mergeInsertIndex === idx
              const showInsertAfter =
                mergeDropActive &&
                idx === effectiveTabs.length - 1 &&
                (mergeInsertIndex === null ||
                  mergeInsertIndex === undefined ||
                  mergeInsertIndex >= effectiveTabs.length)
              return (
                <div
                  key={tab.id}
                  role="tab"
                  tabIndex={isActive ? 0 : -1}
                  aria-selected={isActive}
                  className={cx(
                    css.tabItem,
                    isActive && css.tabItemActive,
                    !isMultiTab && css.tabItemSingle,
                    isDraggingThis && css.tabItemDragging,
                    showInsertBefore && css.tabInsertBefore,
                    showInsertAfter && css.tabInsertAfter,
                  )}
                  data-atlas-tab={tab.id}
                  data-active={isActive ? 'true' : 'false'}
                  title={`${tab.title} · ${tab.partnerName}`}
                  onPointerDown={ev => handleTabPointerDown(ev, tab)}
                  onAuxClick={ev => {
                    if (ev.button === 1) {
                      ev.preventDefault()
                      ev.stopPropagation()
                      if (onCloseTab) {
                        onCloseTab(windowId, tab.id)
                      } else {
                        onClose(windowId)
                      }
                    }
                  }}
                  onKeyDown={ev => {
                    if (ev.key === 'Enter' || ev.key === ' ') {
                      ev.preventDefault()
                      onFocus(windowId)
                      onSelectTab?.(windowId, tab.id)
                      return
                    }
                    if (
                      ev.key === 'ArrowLeft' ||
                      ev.key === 'ArrowRight' ||
                      ev.key === 'Home' ||
                      ev.key === 'End'
                    ) {
                      if (effectiveTabs.length <= 1) return
                      ev.preventDefault()
                      const nextIdx =
                        ev.key === 'Home'
                          ? 0
                          : ev.key === 'End'
                            ? effectiveTabs.length - 1
                            : ev.key === 'ArrowRight'
                              ? (idx + 1) % effectiveTabs.length
                              : (idx - 1 + effectiveTabs.length) % effectiveTabs.length
                      const nextTab = effectiveTabs[nextIdx]
                      if (!nextTab) return
                      onFocus(windowId)
                      onSelectTab?.(windowId, nextTab.id)
                      const nodes = tabStripRef.current?.querySelectorAll?.('[data-atlas-tab]')
                      ;(nodes?.[nextIdx] as HTMLElement | undefined)?.focus?.()
                    }
                  }}
                >
                  {isTabRunning ? (
                    <span className={css.liveDot} aria-hidden="true" />
                  ) : (
                    <span
                      className={css.tabDot}
                      style={{ backgroundColor: tab.partnerColor }}
                      aria-hidden="true"
                    />
                  )}
                  <span className={css.tabTitle}>{tab.title}</span>
                  {!isMultiTab && (
                    <span className={css.partnerBadge}>{tab.partnerName}</span>
                  )}
                  {!isMultiTab && activeRunning && (
                    <span className={css.livePill} role="status">
                      {t('atlas.window.streaming')}
                    </span>
                  )}
                  {isMultiTab && (
                    <button
                      type="button"
                      className={css.tabCloseBtn}
                      data-atlas-tab-close="true"
                      aria-label={t('atlas.window.closeTab', { title: tab.title })}
                      title={t('atlas.window.closeTab', { title: tab.title })}
                      onPointerDown={ev => ev.stopPropagation()}
                      onClick={ev => {
                        ev.stopPropagation()
                        onCloseTab?.(windowId, tab.id)
                      }}
                    >
                      {TAB_CLOSE_ICON}
                    </button>
                  )}
                </div>
              )
            })}
          </div>
          <div
            className={cx(css.dragSpacer, isMultiTab && css.dragSpacerCompact)}
            data-atlas-drag-spacer="true"
            aria-hidden="true"
          />
        </div>

        <div className={css.actions}>
          {useEmbeddedLounge && (
            <button
              type="button"
              className={cx(css.iconBtn, activeLoungeSettingsOpen && css.iconBtnActive)}
              data-atlas-win-act="lounge-settings"
              aria-expanded={activeLoungeSettingsOpen}
              title={t('lounge.header.settingsTooltip')}
              aria-label={t('lounge.header.settingsTooltip')}
              onClick={event => {
                event.stopPropagation()
                const sid = session.id
                setLoungeSettingsOpenByTab(prev => ({
                  ...prev,
                  [sid]: !prev[sid],
                }))
              }}
            >
              {SETTINGS_ICON}
            </button>
          )}
          <button
            type="button"
            className={css.iconBtn}
            data-atlas-win-act="locate"
            title={t('atlas.window.locatePlanet')}
            aria-label={t('atlas.window.locatePlanet')}
            onClick={event => {
              event.stopPropagation()
              onLocatePlanet(session.id)
            }}
          >
            {LOCATE_ICON}
          </button>
          <button
            type="button"
            className={cx(css.iconBtn, css.focusBtn)}
            data-atlas-win-act="focus"
            title={t('atlas.window.maximizeFocus')}
            aria-label={t('atlas.window.maximizeFocus')}
            onClick={event => {
              event.stopPropagation()
              const r = sectionRef.current?.getBoundingClientRect()
              const domRect: AtlasZoomRect | undefined =
                r && r.width > 10 && r.height > 10
                  ? {
                      left: Math.round(r.left),
                      top: Math.round(r.top),
                      width: Math.round(r.width),
                      height: Math.round(r.height),
                    }
                  : undefined
              onMaximizeFocus(session.id, session.isGroup, domRect)
            }}
          >
            {FOCUS_ICON}
          </button>
          <button
            type="button"
            className={css.iconBtn}
            data-atlas-win-act="minimize"
            title={t('atlas.window.minimize')}
            aria-label={t('atlas.window.minimize')}
            onClick={event => {
              event.stopPropagation()
              onMinimize(windowId)
            }}
          >
            {MIN_ICON}
          </button>
          <button
            type="button"
            className={css.iconBtn}
            data-atlas-win-act="close"
            title={t('atlas.window.close')}
            aria-label={t('atlas.window.close')}
            onClick={event => {
              event.stopPropagation()
              onClose(windowId)
            }}
          >
            {CLOSE_ICON}
          </button>
        </div>
      </header>

      {embeddedTabPanes.length > 0 && (
        <div
          className={cx(css.embeddedStack, !activeUsesEmbedded && css.tabPaneHidden)}
          hidden={!activeUsesEmbedded}
          aria-hidden={!activeUsesEmbedded || undefined}
          data-atlas-embedded-stack="true"
        >
          <ApsisEmbeddedArtifactOpenContext.Provider value={handleEmbeddedArtifactOpen}>
            <ApsisEmbeddedSessionRefContext.Provider value={handleEmbeddedSessionRef}>
              {embeddedTabPanes.map(({ tab, kind }) => {
                const isActivePane = tab.id === session.id && activeUsesEmbedded
                return (
                  <AtlasEmbeddedTabPane
                    key={tab.id}
                    tab={tab}
                    kind={kind}
                    active={isActivePane}
                    settingsOpen={kind === 'lounge' && Boolean(loungeSettingsOpenByTab[tab.id])}
                    onCloseTabSettings={handleCloseTabSettings}
                    renderTabCodeBlock={renderMarkdownCodeBlockForSession}
                    renderEmbeddedConversation={renderEmbeddedConversation}
                    renderEmbeddedLounge={renderEmbeddedLounge}
                  />
                )
              })}
            </ApsisEmbeddedSessionRefContext.Provider>
          </ApsisEmbeddedArtifactOpenContext.Provider>
        </div>
      )}

      {activeUsesEmbedded ? (
        activeMoons.length > 0 && (
          <div ref={moonsStripRef} className={css.moonsStrip} data-atlas-win-moons="true">
            {activeMoons.slice(0, 8).map(moon => {
              const dotColor = rgb01ToHex(MOON_KIND_RGB[moon.type] ?? MOON_KIND_RGB.code)
              return (
                <button
                  key={moon.id}
                  type="button"
                  className={css.moonChip}
                  title={moon.detail || moon.name}
                  onClick={() => onSelectMoon(moon, session)}
                >
                  <span
                    className={css.moonDot}
                    style={{ backgroundColor: dotColor }}
                    aria-hidden="true"
                  />
                  <span className={css.moonName}>{moon.name}</span>
                </button>
              )
            })}
          </div>
        )
      ) : (
        <>
      <div
        ref={bodyRef}
        className={css.body}
        data-atlas-win-body="true"
        onScroll={handleBodyScroll}
      >
        {snapshot.hasMore && !session.isGroup && (
          <div className={css.loadOlderRow}>
            <button
              type="button"
              className={css.loadOlderBtn}
              disabled={snapshot.loadingOlder}
              onClick={() => void loadOlder()}
            >
              {snapshot.loadingOlder
                ? t('drawer.archived.loadingOlder')
                : t('drawer.archived.loadOlder')}
            </button>
          </div>
        )}

        {snapshot.error && (
          <div className={css.errorBanner} role="alert">
            {snapshot.error}
          </div>
        )}

        {snapshot.loading && snapshot.messages.length === 0 ? (
          <p className={css.emptyState} aria-busy="true">
            {t('chat.loading.session')}
          </p>
        ) : groupedMessages.length === 0 ? (
          <p className={css.emptyState}>{t('atlas.window.emptyMessages')}</p>
        ) : (
          groupedMessages.map(entry => (
            <AtlasFloatingMessageRow
              key={entry.id}
              entry={entry}
              defaultPartnerName={session.partnerName}
              defaultPartnerColor={session.partnerColor}
              mentionTargets={session.isGroup ? mentionTargets : undefined}
              renderCodeBlock={renderMarkdownCodeBlock}
              t={t}
            />
          ))
        )}
      </div>

      {activeMoons.length > 0 && (
        <div ref={moonsStripRef} className={css.moonsStrip} data-atlas-win-moons="true">
          {activeMoons.slice(0, 8).map(moon => {
            const dotColor = rgb01ToHex(MOON_KIND_RGB[moon.type] ?? MOON_KIND_RGB.code)
            return (
              <button
                key={moon.id}
                type="button"
                className={css.moonChip}
                title={moon.detail || moon.name}
                onClick={() => onSelectMoon(moon, session)}
              >
                <span
                  className={css.moonDot}
                  style={{ backgroundColor: dotColor }}
                  aria-hidden="true"
                />
                <span className={css.moonName}>{moon.name}</span>
              </button>
            )
          })}
        </div>
      )}

      {/* Two-tier Compact Glass Composer */}
      <div
        ref={footerRef}
        className={css.foot}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {/* Quick / Slash / @Mention Popover */}
        {openMenu === 'quick' && (
          <div
            className={cx(css.composerPopover, css.popoverLeft)}
            role="menu"
            data-atlas-composer-menu="quick"
          >
            {session.isGroup ? (
              <>
                <div className={css.popHead}>{t('atlas.composer.mentionHeader')}</div>
                <button
                  type="button"
                  role="menuitem"
                  className={css.popItem}
                  onClick={() => insertTokenIntoDraft(`${t('lounge.composer.mentionAllLabel')} `)}
                >
                  <span>{t('lounge.composer.mentionAllLabel')}</span>
                  <span className={css.popSub}>{t('lounge.composer.mentionAllDesc')}</span>
                </button>
                {(mentionTargets ?? []).map(target => (
                  <button
                    key={target.agentId}
                    type="button"
                    role="menuitem"
                    className={css.popItem}
                    onClick={() => insertTokenIntoDraft(`@${target.displayName} `)}
                  >
                    <span className={css.popItemRow}>
                      {target.accentColor && (
                        <span
                          className={css.dotSm}
                          style={{ backgroundColor: target.accentColor }}
                          aria-hidden="true"
                        />
                      )}
                      <span>@{target.displayName}</span>
                    </span>
                  </button>
                ))}
              </>
            ) : (
              <>
                <div className={css.popHead}>{t('atlas.composer.slashHeader')}</div>
                {SLASH_QUICK_COMMANDS.map(cmd => (
                  <button
                    key={cmd.token}
                    type="button"
                    role="menuitem"
                    className={css.popItem}
                    onClick={() => {
                      if (cmd.token === '/model' && snapshot.modelInfo.canSwitch) {
                        setOpenMenu('model')
                        return
                      }
                      insertTokenIntoDraft(cmd.token)
                    }}
                  >
                    <code className={css.popCode}>{cmd.token.trim()}</code>
                    <span className={css.popSub}>{t(cmd.labelKey)}</span>
                  </button>
                ))}
              </>
            )}
          </div>
        )}

        {/* Live Model Switcher Popover */}
        {openMenu === 'model' && snapshot.modelInfo.canSwitch && (
          <div
            className={cx(css.composerPopover, css.popoverRight)}
            role="menu"
            data-atlas-composer-menu="model"
          >
            <div className={css.popHead}>{t('atlas.composer.modelMenuHeader')}</div>
            {groupedModels.map(([providerId, grp]) => (
              <div key={providerId} className={css.popGroup}>
                <div className={css.popGroupLabel}>{grp.providerName}</div>
                {grp.items.map(opt => {
                  const selected =
                    snapshot.modelInfo.current?.provider === opt.provider &&
                    snapshot.modelInfo.current?.model === opt.model
                  return (
                    <button
                      key={`${opt.provider}:${opt.model}`}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      data-selected={selected ? 'true' : 'false'}
                      className={cx(css.popItem, selected && css.popItemSelected)}
                      disabled={switchingModel}
                      onClick={() => void handleSelectModelOption(opt.provider, opt.model)}
                    >
                      <span className={css.popItemTitle}>{opt.label}</span>
                    </button>
                  )
                })}
              </div>
            ))}
          </div>
        )}

        {/* Context Occupancy Breakdown Popover */}
        {openMenu === 'context' && snapshot.contextUsage && (
          <div
            className={cx(css.composerPopover, css.popoverRight)}
            role="dialog"
            aria-label={t('atlas.composer.contextHeader')}
            data-atlas-composer-menu="context"
          >
            <div className={css.ctxPopHead}>
              <span>{t('atlas.composer.contextUsed', { percent: snapshot.contextUsage.percent })}</span>
              <span className={css.ctxFigures}>
                {formatCompactTokens(snapshot.contextUsage.usedTokens)} /{' '}
                {formatCompactTokens(snapshot.contextUsage.contextWindow)}
              </span>
            </div>
            <div className={css.ctxBarTrack}>
              <div
                className={cx(
                  css.ctxBarFill,
                  snapshot.contextUsage.percent >= 80 && css.ctxBarWarn,
                )}
                style={{ width: `${snapshot.contextUsage.percent}%` }}
              />
            </div>
            {(snapshot.contextUsage.systemTokens !== undefined ||
              snapshot.contextUsage.toolsTokens !== undefined ||
              snapshot.contextUsage.messageTokens !== undefined) && (
              <dl className={css.ctxBreakdown}>
                {snapshot.contextUsage.systemTokens !== undefined && (
                  <div className={css.ctxRow}>
                    <dt>{t('atlas.composer.ctxSystem')}</dt>
                    <dd>{formatCompactTokens(snapshot.contextUsage.systemTokens)}</dd>
                  </div>
                )}
                {snapshot.contextUsage.toolsTokens !== undefined && (
                  <div className={css.ctxRow}>
                    <dt>{t('atlas.composer.ctxTools')}</dt>
                    <dd>{formatCompactTokens(snapshot.contextUsage.toolsTokens)}</dd>
                  </div>
                )}
                {snapshot.contextUsage.messageTokens !== undefined && (
                  <div className={css.ctxRow}>
                    <dt>{t('atlas.composer.ctxMessages')}</dt>
                    <dd>{formatCompactTokens(snapshot.contextUsage.messageTokens)}</dd>
                  </div>
                )}
              </dl>
            )}
          </div>
        )}

        <div
          className={cx(css.compose, dropActive && css.composeDropActive)}
          data-atlas-composer="true"
        >
          {/* Pending Attachments Strip */}
          {attachments.length > 0 && (
            <div className={css.attachStrip} data-atlas-composer-attachments="true">
              {attachments.map(att => (
                <div
                  key={att.id}
                  className={cx(
                    css.attachItem,
                    att.status === 'error' && css.attachItemError,
                  )}
                  title={att.error || att.name}
                >
                  {att.kind === 'image' && att.previewUrl ? (
                    <img src={att.previewUrl} alt={att.name} className={css.attachThumb} />
                  ) : (
                    <span className={css.attachName}>{att.name}</span>
                  )}
                  {att.status === 'uploading' && (
                    <span className={css.attachStatus} aria-hidden="true">
                      …
                    </span>
                  )}
                  <button
                    type="button"
                    className={css.attachRemove}
                    aria-label={t('atlas.composer.removeAttachment', { name: att.name })}
                    onClick={() => handleRemoveAttachment(att.id)}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Tier 1: Auto-growing 1-5 line textarea */}
          <textarea
            ref={textareaRef}
            rows={1}
            className={css.textarea}
            value={draft}
            disabled={!snapshot.canSend || sending}
            placeholder={
              snapshot.canSend
                ? t('atlas.window.inputPlaceholder')
                : t('atlas.window.readonlyPlaceholder')
            }
            aria-label={t('atlas.window.inputPlaceholder')}
            data-atlas-composer-input="true"
            onCompositionStart={() => {
              composingRef.current = true
            }}
            onCompositionEnd={() => {
              composingRef.current = false
            }}
            onChange={event => updateDraft(event.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
          />

          {/* Tier 2: Compact Bottom Toolbar */}
          <div className={css.composeBar}>
            <div className={css.composeLeft}>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className={css.hiddenFileInput}
                aria-hidden="true"
                tabIndex={-1}
                onChange={handleFileChange}
              />
              <button
                type="button"
                className={css.toolIconBtn}
                disabled={!snapshot.canSend || attachments.length >= maxAttachments}
                title={t('atlas.composer.attach')}
                aria-label={t('atlas.composer.attach')}
                data-atlas-composer-attach="true"
                onClick={() => fileInputRef.current?.click()}
              >
                {ATTACH_ICON}
              </button>

              <button
                type="button"
                className={cx(css.toolTextBtn, openMenu === 'quick' && css.toolBtnActive)}
                disabled={!snapshot.canSend}
                title={
                  session.isGroup
                    ? t('atlas.composer.mentionTrigger')
                    : t('atlas.composer.slashTrigger')
                }
                aria-label={
                  session.isGroup
                    ? t('atlas.composer.mentionTrigger')
                    : t('atlas.composer.slashTrigger')
                }
                aria-expanded={openMenu === 'quick'}
                data-atlas-composer-quick="true"
                onClick={() => setOpenMenu(prev => (prev === 'quick' ? null : 'quick'))}
              >
                {session.isGroup ? '@' : '/'}
              </button>

              {(memoryLabel || session.workspaceName) && (
                <span
                  className={css.metaBadge}
                  title={
                    memoryLabel
                      ? `${session.workspaceName} · ${memoryLabel}`
                      : session.workspaceName
                  }
                >
                  {memoryLabel ?? session.workspaceName}
                </span>
              )}
            </div>

            <div className={css.composeRight}>
              {snapshot.modelInfo.current && (
                <button
                  type="button"
                  className={cx(
                    css.modelPill,
                    openMenu === 'model' && css.toolBtnActive,
                    !snapshot.modelInfo.canSwitch && css.modelPillReadonly,
                  )}
                  disabled={!snapshot.modelInfo.canSwitch || switchingModel}
                  aria-haspopup={snapshot.modelInfo.canSwitch ? 'menu' : undefined}
                  aria-expanded={openMenu === 'model'}
                  title={snapshot.modelInfo.current.label}
                  data-atlas-composer-model="true"
                  onClick={() => {
                    if (!snapshot.modelInfo.canSwitch) return
                    setOpenMenu(prev => (prev === 'model' ? null : 'model'))
                  }}
                >
                  <span className={css.modelLabel}>
                    {shortenModelName(snapshot.modelInfo.current.label)}
                  </span>
                  {snapshot.modelInfo.canSwitch && CHEVRON_ICON}
                </button>
              )}

              {snapshot.contextUsage && (
                <button
                  type="button"
                  className={cx(
                    css.ctxBtn,
                    snapshot.contextUsage.percent >= 80 && css.ctxBtnWarn,
                    openMenu === 'context' && css.toolBtnActive,
                  )}
                  aria-expanded={openMenu === 'context'}
                  aria-label={t('atlas.composer.contextUsed', {
                    percent: snapshot.contextUsage.percent,
                  })}
                  title={t('atlas.composer.contextUsed', {
                    percent: snapshot.contextUsage.percent,
                  })}
                  data-atlas-composer-context="true"
                  onClick={() => setOpenMenu(prev => (prev === 'context' ? null : 'context'))}
                >
                  <svg viewBox="0 0 14 14" className={css.ctxRingSvg} aria-hidden="true">
                    <circle className={css.ctxRingTrack} cx="7" cy="7" r={CONTEXT_RING_R} />
                    <circle
                      className={css.ctxRingFill}
                      cx="7"
                      cy="7"
                      r={CONTEXT_RING_R}
                      strokeDasharray={`${(CONTEXT_RING_C * snapshot.contextUsage.percent) / 100} ${CONTEXT_RING_C}`}
                      transform="rotate(-90 7 7)"
                    />
                  </svg>
                  <span className={css.ctxPct}>{snapshot.contextUsage.percent}%</span>
                </button>
              )}

              {showStop ? (
                <button
                  type="button"
                  className={cx(css.sendBtn, css.stopBtn)}
                  title={t('chat.composer.stop')}
                  aria-label={t('chat.composer.stop')}
                  onClick={() => void cancelRun()}
                >
                  {STOP_ICON}
                </button>
              ) : (
                <button
                  type="button"
                  className={css.sendBtn}
                  disabled={!snapshot.canSend || sending || !hasPayload || hasUploadingAttachment}
                  title={
                    snapshot.running ? t('atlas.composer.queueSend') : t('chat.composer.send')
                  }
                  aria-label={
                    snapshot.running ? t('atlas.composer.queueSend') : t('chat.composer.send')
                  }
                  onClick={() => void handleSubmit()}
                >
                  {SEND_ICON}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
        </>
      )}

      {RESIZE_DIRS.map(dir => (
        <div
          key={dir}
          className={cx(css.rz, resizeDirClass(dir))}
          data-atlas-resize={dir}
          onPointerDown={handleResizePointerDown(dir)}
        />
      ))}
    </section>
  )
})
