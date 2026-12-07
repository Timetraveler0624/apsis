import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import type { ApsisServiceLookupLike } from '../chat/apsis-stores.js'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import { MOON_KIND_RGB, rgb01ToHex } from './atlasMath.js'
import { useAtlasLiveSession } from './atlasSessionBridge.js'
import type {
  AtlasFloatingWindowState,
  AtlasMoonItem,
  AtlasSessionNode,
} from './atlasTypes.js'
import { ATLAS_MIN_WINDOW_H, ATLAS_MIN_WINDOW_W } from './atlasWindowLayout.js'
import css from './ApsisAtlasFloatingWindow.module.css'

export interface ApsisAtlasFloatingWindowProps {
  readonly ctx: ApsisServiceLookupLike | undefined
  readonly win: AtlasFloatingWindowState
  readonly session: AtlasSessionNode
  readonly focused: boolean
  readonly enabled?: boolean
  readonly draft?: string
  readonly onDraftChange?: (sessionId: string, value: string) => void
  readonly onFocus: (sessionId: string) => void
  readonly onUpdateGeometry: (
    sessionId: string,
    next: Partial<Pick<AtlasFloatingWindowState, 'x' | 'y' | 'w' | 'h'>>,
  ) => void
  readonly onLocatePlanet: (sessionId: string) => void
  readonly onMaximizeFocus: (sessionId: string, isGroup: boolean) => void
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

export const ApsisAtlasFloatingWindow = memo(function ApsisAtlasFloatingWindow({
  ctx,
  win,
  session,
  focused,
  enabled = true,
  draft: controlledDraft,
  onDraftChange,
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
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)
  const winRef = useRef(win)
  winRef.current = win
  const activeGestureCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    return () => {
      activeGestureCleanupRef.current?.()
      activeGestureCleanupRef.current = null
    }
  }, [])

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
      activeGestureCleanupRef.current = cleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    },
    [onFocus, onUpdateGeometry, session.id],
  )

  const handleSubmit = useCallback(async () => {
    const trimmed = draft.trim()
    if (!trimmed || sending || !snapshot.canSend) return
    setSending(true)
    stickToBottomRef.current = true
    try {
      const accepted = await live.sendMessage(trimmed)
      if (accepted) {
        updateDraft('')
      }
    } finally {
      setSending(false)
    }
  }, [draft, sending, snapshot.canSend, live, updateDraft])

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
        event.preventDefault()
        void handleSubmit()
      }
    },
    [handleSubmit],
  )

  const showStop = snapshot.running && draft.trim().length === 0

  const winStyle: CSSProperties = {
    left: `${win.x}px`,
    top: `${win.y}px`,
    width: `${win.w}px`,
    height: `${win.h}px`,
    zIndex: win.z,
  }

  return (
    <section
      className={cx(
        css.floatWin,
        focused && css.focused,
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
              onMaximizeFocus(session.id, session.isGroup)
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
                <div className={css.msgText}>
                  {msg.text}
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

      <div className={css.foot}>
        <div className={css.compose}>
          <input
            type="text"
            className={css.input}
            value={draft}
            disabled={!snapshot.canSend || sending}
            placeholder={
              snapshot.canSend
                ? t('atlas.window.inputPlaceholder')
                : t('atlas.window.readonlyPlaceholder')
            }
            aria-label={t('atlas.window.inputPlaceholder')}
            onChange={event => updateDraft(event.target.value)}
            onKeyDown={handleKeyDown}
          />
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
              disabled={!snapshot.canSend || sending || draft.trim().length === 0}
              title={t('chat.composer.send')}
              aria-label={t('chat.composer.send')}
              onClick={() => void handleSubmit()}
            >
              {SEND_ICON}
            </button>
          )}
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
