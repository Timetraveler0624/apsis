import {
  memo,
  useCallback,
  useEffect,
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
import type { ApsisServiceLookupLike } from '../chat/apsis-stores.js'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import {
  LoungeMarkdown,
  type LoungeMarkdownClassNames,
  type LoungeMentionTarget,
} from '../lounge/markdown.js'
import { LOUNGE_MAX_ATTACHMENTS } from '../lounge/types.js'
import { MOON_KIND_RGB, rgb01ToHex } from './atlasMath.js'
import { useAtlasLiveSession } from './atlasSessionBridge.js'
import type {
  AtlasFloatingWindowState,
  AtlasMoonItem,
  AtlasPendingAttachment,
  AtlasSessionNode,
} from './atlasTypes.js'
import { ATLAS_MIN_WINDOW_H, ATLAS_MIN_WINDOW_W } from './atlasWindowLayout.js'
import type { AtlasZoomRect } from './atlasZoomTransition.js'
import css from './ApsisAtlasFloatingWindow.module.css'

export interface ApsisAtlasFloatingWindowProps {
  readonly ctx: ApsisServiceLookupLike | undefined
  readonly win: AtlasFloatingWindowState
  readonly session: AtlasSessionNode
  readonly focused: boolean
  readonly enabled?: boolean
  readonly draft?: string
  readonly attachments?: readonly AtlasPendingAttachment[]
  readonly mentionTargets?: readonly LoungeMentionTarget[]
  readonly onDraftChange?: (sessionId: string, value: string) => void
  readonly onAttachmentsChange?: (
    sessionId: string,
    updater: (prev: readonly AtlasPendingAttachment[]) => readonly AtlasPendingAttachment[],
  ) => void
  readonly onFocus: (sessionId: string) => void
  readonly onUpdateGeometry: (
    sessionId: string,
    next: Partial<Pick<AtlasFloatingWindowState, 'x' | 'y' | 'w' | 'h'>>,
  ) => void
  readonly onLocatePlanet: (sessionId: string) => void
  readonly onMaximizeFocus: (
    sessionId: string,
    isGroup: boolean,
    sourceRect?: AtlasZoomRect,
  ) => void
  readonly onMinimize: (sessionId: string) => void
  readonly onClose: (sessionId: string) => void
  readonly onSelectMoon: (moon: AtlasMoonItem, session: AtlasSessionNode) => void
  readonly onMoonsHydrated: (
    sessionId: string,
    moons: readonly AtlasMoonItem[] | null,
    preview: string,
  ) => void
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

export const ApsisAtlasFloatingWindow = memo(function ApsisAtlasFloatingWindow({
  ctx,
  win,
  session,
  focused,
  enabled = true,
  draft: controlledDraft,
  attachments: controlledAttachments,
  mentionTargets,
  onDraftChange,
  onAttachmentsChange,
  onFocus,
  onUpdateGeometry,
  onLocatePlanet,
  onMaximizeFocus,
  onMinimize,
  onClose,
  onSelectMoon,
  onMoonsHydrated,
  t: providedT,
}: ApsisAtlasFloatingWindowProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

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
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const footerRef = useRef<HTMLDivElement | null>(null)
  const composingRef = useRef(false)
  const stickToBottomRef = useRef(true)
  const winRef = useRef(win)
  winRef.current = win
  const attachmentsRef = useRef(attachments)
  attachmentsRef.current = attachments
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map())
  const activeGestureCleanupRef = useRef<(() => void) | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      activeGestureCleanupRef.current?.()
      activeGestureCleanupRef.current = null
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

  // Close open composer popover when clicking outside footer
  useEffect(() => {
    if (!openMenu || typeof document === 'undefined') return
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (target && footerRef.current?.contains(target)) return
      setOpenMenu(null)
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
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

  const live = useAtlasLiveSession({
    ctx,
    sessionId: session.id,
    isGroup: session.isGroup,
    isArchived: session.archived,
    enabled,
    hostRunning: session.streaming,
    placeholders,
    onMoonsHydrated,
  })

  const { snapshot } = live
  const activeMoons = snapshot.moons.length > 0 ? snapshot.moons : session.moons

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
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      if ((event.target as HTMLElement | null)?.closest('button')) return
      event.preventDefault()
      onFocus(session.id)

      activeGestureCleanupRef.current?.()
      const pointerId = event.pointerId
      const startX = event.clientX
      const startY = event.clientY
      const originX = winRef.current.x
      const originY = winRef.current.y

      const onMove = (moveEv: PointerEvent): void => {
        if (moveEv.pointerId !== pointerId) return
        onUpdateGeometry(session.id, {
          x: originX + (moveEv.clientX - startX),
          y: originY + (moveEv.clientY - startY),
        })
      }
      const cleanup = (): void => {
        setInteracting(false)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        if (activeGestureCleanupRef.current === cleanup) {
          activeGestureCleanupRef.current = null
        }
      }
      const onUp = (upEv: PointerEvent): void => {
        if (upEv.pointerId !== pointerId) return
        cleanup()
      }
      setInteracting(true)
      activeGestureCleanupRef.current = cleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    },
    [onFocus, onUpdateGeometry, session.id],
  )

  const handleResizePointerDown = useCallback(
    (dir: ResizeDir) => (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      event.stopPropagation()
      event.preventDefault()
      onFocus(session.id)

      activeGestureCleanupRef.current?.()
      const pointerId = event.pointerId
      const startX = event.clientX
      const startY = event.clientY
      const ox = winRef.current.x
      const oy = winRef.current.y
      const ow = winRef.current.w
      const oh = winRef.current.h

      const onMove = (moveEv: PointerEvent): void => {
        if (moveEv.pointerId !== pointerId) return
        const dx = moveEv.clientX - startX
        const dy = moveEv.clientY - startY
        let nx = ox
        let ny = oy
        let nw = ow
        let nh = oh
        if (dir.includes('e')) nw = Math.max(ATLAS_MIN_WINDOW_W, ow + dx)
        if (dir.includes('s')) nh = Math.max(ATLAS_MIN_WINDOW_H, oh + dy)
        if (dir.includes('w')) {
          nw = Math.max(ATLAS_MIN_WINDOW_W, ow - dx)
          nx = ox + (ow - nw)
        }
        if (dir.includes('n')) {
          nh = Math.max(ATLAS_MIN_WINDOW_H, oh - dy)
          ny = oy + (oh - nh)
        }
        onUpdateGeometry(session.id, { x: nx, y: ny, w: nw, h: nh })
      }
      const cleanup = (): void => {
        setInteracting(false)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        if (activeGestureCleanupRef.current === cleanup) {
          activeGestureCleanupRef.current = null
        }
      }
      const onUp = (upEv: PointerEvent): void => {
        if (upEv.pointerId !== pointerId) return
        cleanup()
      }
      setInteracting(true)
      activeGestureCleanupRef.current = cleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    },
    [onFocus, onUpdateGeometry, session.id],
  )

  // ── Attachment Ingestion (file picker, clipboard paste, drag-drop) ──
  const ingestFiles = useCallback(
    async (files: readonly File[]) => {
      if (files.length === 0 || !snapshot.canSend) return
      const currentCount = attachmentsRef.current.length
      const remaining = Math.max(0, maxAttachments - currentCount)
      const slice = files.slice(0, remaining)
      if (slice.length === 0) return

      const placeholdersPending: AtlasPendingAttachment[] = slice.map((file, i) => ({
        id: `pending-${Date.now()}-${String(i)}-${Math.random().toString(36).slice(2, 6)}`,
        kind: (file.type || '').toLowerCase().startsWith('image/') ? 'image' : 'file',
        name: file.name || 'attachment',
        mimeType: file.type || 'application/octet-stream',
        sizeBytes: file.size,
        file,
        status: 'uploading',
      }))
      updateAttachments(prev => [...prev, ...placeholdersPending])

      await Promise.all(
        slice.map(async (file, idx) => {
          const tempId = placeholdersPending[idx]!.id
          const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null
          if (ctrl) uploadControllersRef.current.set(tempId, ctrl)
          try {
            const settled = await live.uploadAttachmentFile(file, {
              ...(ctrl ? { signal: ctrl.signal } : {}),
              existingCount: currentCount + idx,
            })
            uploadControllersRef.current.delete(tempId)
            const stillPresent = attachmentsRef.current.some(item => item.id === tempId)
            if (!mountedRef.current || ctrl?.signal.aborted || !stillPresent) {
              revokeAtlasAttachmentUrls([settled])
              return
            }
            updateAttachments(prev => {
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
    [live, snapshot.canSend, maxAttachments, updateAttachments],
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
      const accepted = await live.sendMessage(trimmed, {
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
    live,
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
        await live.selectModel(provider, model)
      } finally {
        if (mountedRef.current) setSwitchingModel(false)
      }
    },
    [live, switchingModel],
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
        win.animateLayout && css.animatingLayout,
        win.justSpawned && css.spawning,
      )}
      style={winStyle}
      data-apsis-atlas-window={session.id}
      data-focused={focused ? 'true' : 'false'}
      aria-label={session.title}
      onPointerDown={() => onFocus(session.id)}
    >
      <header className={css.head} onPointerDown={handleHeaderPointerDown}>
        <div className={css.titleWrap}>
          <span
            className={css.dot}
            style={{ backgroundColor: session.partnerColor }}
            aria-hidden="true"
          />
          <span className={css.title} title={session.title}>
            {session.title}
          </span>
          <span className={css.partnerBadge}>{session.partnerName}</span>
          {snapshot.running && (
            <span className={css.livePill} role="status">
              <span className={css.liveDot} aria-hidden="true" />
              {t('atlas.window.streaming')}
            </span>
          )}
        </div>

        <div className={css.actions}>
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
              onMinimize(session.id)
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
              onClose(session.id)
            }}
          >
            {CLOSE_ICON}
          </button>
        </div>
      </header>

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
              onClick={() => void live.loadOlder()}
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
        ) : snapshot.messages.length === 0 ? (
          <p className={css.emptyState}>{t('atlas.window.emptyMessages')}</p>
        ) : (
          snapshot.messages.map(msg => {
            if (msg.role === 'user') {
              return (
                <div key={msg.id} className={cx(css.msg, css.msgUser)}>
                  <div className={css.msgText}>{msg.text}</div>
                </div>
              )
            }
            const senderName = msg.senderName ?? session.partnerName
            const senderColor = msg.senderColor ?? session.partnerColor
            return (
              <div key={msg.id} className={cx(css.msg, css.msgAssistant)}>
                <div className={css.msgSender}>
                  <span
                    className={css.senderDot}
                    style={{ backgroundColor: senderColor }}
                    aria-hidden="true"
                  />
                  <span>{senderName}</span>
                </div>
                {msg.tools && msg.tools.length > 0 && (
                  <div className={css.toolStrip}>
                    {msg.tools.map(tool => (
                      <span
                        key={tool.id}
                        className={cx(
                          css.toolChip,
                          tool.status === 'error' && css.toolChipError,
                        )}
                      >
                        {tool.status === 'running' && (
                          <span className={css.liveDot} aria-hidden="true" />
                        )}
                        <span>{tool.name}</span>
                      </span>
                    ))}
                  </div>
                )}
                {msg.reasoning && (
                  <div className={css.reasoningBox}>{msg.reasoning}</div>
                )}
                <div className={css.msgMarkdownWrap} data-atlas-md="true">
                  {msg.text && (
                    <LoungeMarkdown
                      text={msg.text}
                      mentions={session.isGroup ? mentionTargets : undefined}
                      streaming={Boolean(msg.streaming)}
                      classNames={MARKDOWN_CLASSNAMES}
                      t={t}
                    />
                  )}
                  {msg.streaming && <span className={css.caret} aria-hidden="true" />}
                </div>
              </div>
            )
          })
        )}
      </div>

      {activeMoons.length > 0 && (
        <div className={css.moonsStrip} data-atlas-win-moons="true">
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
                  onClick={() => void live.cancelRun()}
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
