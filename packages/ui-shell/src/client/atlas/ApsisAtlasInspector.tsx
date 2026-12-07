import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import type {
  ArchivedSessionHistoryPage,
  ArchivedSessionMessageItem,
} from '../navigation/ApsisArchivedSessionModal.js'
import { MOON_KIND_RGB, rgb01ToHex } from './atlasMath.js'
import type {
  AtlasInspectorState,
  AtlasMoonItem,
  AtlasSessionNode,
} from './atlasTypes.js'
import css from './ApsisAtlasInspector.module.css'

export interface ApsisAtlasInspectorProps {
  readonly inspector: AtlasInspectorState
  readonly session: AtlasSessionNode | null
  readonly drawerPinned: boolean
  readonly loadArchivedHistory?: (
    sessionId: string,
    options?: { readonly beforeSeq?: number },
  ) => Promise<ArchivedSessionHistoryPage>
  readonly onSelectClusterItem: (moon: AtlasMoonItem, session: AtlasSessionNode) => void
  readonly onOpenSessionWindow: (sessionId: string) => void
  readonly onOpenArtifactInFocus?: (sessionId: string, moon: AtlasMoonItem) => void
  readonly onRestoreArchived?: (sessionId: string) => void | Promise<void>
  readonly onRestoreAndOpenArchived?: (sessionId: string) => void | Promise<void>
  readonly onRequestDeleteSession?: (session: AtlasSessionNode) => void
  readonly onClose: () => void
  readonly t?: ShellTranslate
}

const CLOSE_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <path d="M6 6l12 12M18 6 6 18" />
  </svg>
)

function moonTypeLabel(type: AtlasMoonItem['type'], t: ShellTranslate): string {
  switch (type) {
    case 'artifact':
      return t('atlas.moon.kind.artifact')
    case 'image':
      return t('atlas.moon.kind.image')
    case 'video':
      return t('atlas.moon.kind.video')
    case 'cluster':
      return t('atlas.moon.kind.cluster')
    case 'code':
    default:
      return t('atlas.moon.kind.code')
  }
}

export function ApsisAtlasInspector({
  inspector,
  session,
  drawerPinned,
  loadArchivedHistory,
  onSelectClusterItem,
  onOpenSessionWindow,
  onOpenArtifactInFocus,
  onRestoreArchived,
  onRestoreAndOpenArchived,
  onRequestDeleteSession,
  onClose,
  t: providedT,
}: ApsisAtlasInspectorProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  const [archMsgs, setArchMsgs] = useState<readonly ArchivedSessionMessageItem[]>([])
  const [archLoading, setArchLoading] = useState(false)
  const [archError, setArchError] = useState<string | null>(null)
  const [archBusy, setArchBusy] = useState(false)
  const reqSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const currentSessionIdRef = useRef<string | null>(session?.id ?? null)
  currentSessionIdRef.current = session?.id ?? null

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const archiveSessionId = inspector?.kind === 'archive' ? inspector.sessionId : null

  useEffect(() => {
    const seq = ++reqSeqRef.current
    setArchMsgs([])
    setArchError(null)
    setArchBusy(false)
    if (!archiveSessionId || typeof loadArchivedHistory !== 'function') {
      setArchLoading(false)
      return
    }
    setArchLoading(true)
    void loadArchivedHistory(archiveSessionId).then(
      page => {
        if (reqSeqRef.current !== seq) return
        setArchMsgs(page.messages ?? [])
        setArchLoading(false)
      },
      () => {
        if (reqSeqRef.current !== seq) return
        setArchError(t('drawer.archived.loadFailed'))
        setArchLoading(false)
      },
    )
  }, [archiveSessionId, loadArchivedHistory, t])

  const handleRestore = useCallback(async () => {
    if (!session || archBusy || !onRestoreArchived) return
    const targetId = session.id
    setArchBusy(true)
    setArchError(null)
    try {
      await onRestoreArchived(targetId)
      if (mountedRef.current && currentSessionIdRef.current === targetId) {
        onClose()
      }
    } catch {
      if (mountedRef.current && currentSessionIdRef.current === targetId) {
        setArchError(t('drawer.archived.actionFailed'))
      }
    } finally {
      if (mountedRef.current && currentSessionIdRef.current === targetId) {
        setArchBusy(false)
      }
    }
  }, [session, archBusy, onRestoreArchived, onClose, t])

  const handleRestoreAndOpen = useCallback(async () => {
    if (!session || archBusy) return
    const fn = onRestoreAndOpenArchived ?? onRestoreArchived
    if (!fn) return
    const targetId = session.id
    setArchBusy(true)
    setArchError(null)
    try {
      await fn(targetId)
      if (mountedRef.current && currentSessionIdRef.current === targetId) {
        onClose()
      }
    } catch {
      if (mountedRef.current && currentSessionIdRef.current === targetId) {
        setArchError(t('drawer.archived.actionFailed'))
      }
    } finally {
      if (mountedRef.current && currentSessionIdRef.current === targetId) {
        setArchBusy(false)
      }
    }
  }, [session, archBusy, onRestoreAndOpenArchived, onRestoreArchived, onClose, t])

  if (!inspector || !session) return null

  const isCluster = inspector.kind === 'cluster'
  const isMoon = inspector.kind === 'moon'
  const isArchive = inspector.kind === 'archive'

  const titleText = isArchive ? session.title : inspector.moon.name
  const subtitleText = isArchive
    ? `${t('atlas.blackhole.archivedBadge')} · ${session.partnerName} · ${session.workspaceName}`
    : `${moonTypeLabel(inspector.moon.type, t)} · ${t('atlas.inspector.belongsTo', { title: session.title })}`

  return (
    <aside
      className={drawerPinned ? `${css.card} ${css.drawerPinned}` : css.card}
      data-apsis-atlas-inspector={inspector.kind}
      aria-label={titleText}
    >
      <header className={css.head}>
        <div className={css.titleWrap}>
          <div className={css.title} title={titleText}>
            {titleText}
          </div>
          <div className={css.sub} title={subtitleText}>
            {subtitleText}
          </div>
        </div>
        <button
          type="button"
          className={css.closeBtn}
          aria-label={t('drawer.archived.close')}
          title={t('drawer.archived.close')}
          onClick={onClose}
        >
          {CLOSE_ICON}
        </button>
      </header>

      <div className={css.body}>
        {isCluster && inspector.moon.items && (
          <div className={css.list}>
            {inspector.moon.items.map(item => {
              const dotColor = rgb01ToHex(MOON_KIND_RGB[item.type] ?? MOON_KIND_RGB.code)
              return (
                <button
                  key={item.id}
                  type="button"
                  className={css.listItem}
                  onClick={() => onSelectClusterItem(item, session)}
                >
                  <span
                    className={css.itemDot}
                    style={{ backgroundColor: dotColor }}
                    aria-hidden="true"
                  />
                  <div className={css.itemMain}>
                    <div className={css.itemName}>{item.name}</div>
                    <div className={css.itemMeta}>
                      {moonTypeLabel(item.type, t)}
                      {item.detail ? ` · ${item.detail}` : ''}
                    </div>
                  </div>
                </button>
              )
            })}
          </div>
        )}

        {isMoon && (
          <>
            {inspector.moon.thumbnailUrl && inspector.moon.type === 'image' && (
              <div className={css.visual}>
                <img
                  src={inspector.moon.thumbnailUrl}
                  alt={inspector.moon.name}
                  className={css.thumbImg}
                />
              </div>
            )}

            {inspector.moon.filePath && (
              <div className={css.metaRow}>
                <code className={css.pathText}>{inspector.moon.filePath}</code>
                {(inspector.moon.addedLines || inspector.moon.deletedLines) ? (
                  <span className={css.diffStat}>
                    <span className={css.diffAdd}>+{inspector.moon.addedLines ?? 0}</span>
                    <span> / </span>
                    <span className={css.diffDel}>-{inspector.moon.deletedLines ?? 0}</span>
                  </span>
                ) : null}
              </div>
            )}

            {inspector.moon.snippet ? (
              <pre className={css.code}>{inspector.moon.snippet}</pre>
            ) : (
              <p className={css.desc}>
                {inspector.moon.detail || t('atlas.inspector.defaultMoonDesc')}
              </p>
            )}
          </>
        )}

        {isArchive && (
          <>
            {archError && (
              <p className={css.errorText} role="alert">
                {archError}
              </p>
            )}
            {archLoading ? (
              <p className={css.desc} aria-busy="true">
                {t('drawer.archived.loading')}
              </p>
            ) : archMsgs.length === 0 ? (
              <p className={css.desc}>
                {session.preview || t('drawer.archived.empty')}
              </p>
            ) : (
              <div className={css.archiveMsgs}>
                {archMsgs.slice(-6).map(msg => (
                  <div key={msg.id} className={css.archiveMsg}>
                    <span className={css.archiveRole}>
                      {msg.role === 'user'
                        ? t('drawer.archived.roleUser')
                        : t('drawer.archived.roleAssistant')}
                    </span>
                    <p className={css.archiveText}>{msg.text}</p>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      {!isCluster && !(isMoon && session.archived) && (
        <footer className={css.foot}>
          {isMoon && !session.archived && (
            <>
              {onOpenArtifactInFocus && inspector.moon.artifactEntry && (
                <button
                  type="button"
                  className={css.btnWarm}
                  onClick={() => onOpenArtifactInFocus(session.id, inspector.moon)}
                >
                  {t('atlas.inspector.openInCanvas')}
                </button>
              )}
              <button
                type="button"
                className={css.btnGhost}
                onClick={() => onOpenSessionWindow(session.id)}
              >
                {t('atlas.inspector.openWindow')}
              </button>
            </>
          )}

          {isArchive && (
            <>
              {onRequestDeleteSession && !session.isGroup && (
                <button
                  type="button"
                  className={css.btnDanger}
                  disabled={archBusy}
                  onClick={() => onRequestDeleteSession(session)}
                >
                  {t('drawer.action.deletePermanent')}
                </button>
              )}
              {onRestoreArchived && (
                <button
                  type="button"
                  className={css.btnGhost}
                  disabled={archBusy}
                  onClick={() => void handleRestore()}
                >
                  {t('atlas.blackhole.restoreSystem')}
                </button>
              )}
              {(onRestoreAndOpenArchived || onRestoreArchived) && (
                <button
                  type="button"
                  className={css.btnWarm}
                  disabled={archBusy}
                  onClick={() => void handleRestoreAndOpen()}
                >
                  {t('drawer.action.restoreAndOpen')}
                </button>
              )}
            </>
          )}
        </footer>
      )}
    </aside>
  )
}
