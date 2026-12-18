import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { ShellTranslate } from '../../i18n.js'
import { formatSessionFullTimestamp } from '../../navigation/session-model.js'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsEmptyState,
  SettingsSectionHeader,
} from '../../settings/components/SettingsControls.js'
import { DEFAULT_AGENT_ACCENT_HEX } from '../avatar-utils.js'
import type { ApsisMemoryPageAdapter, ApsisOrphanAgentMemorySummaryLike } from '../types.js'
import { AgentAvatarBadge, formatErrorMessage, useMemoryPageState } from './MemoryPageShared.js'
import css from './IdleMemoriesView.module.css'

export interface IdleMemoriesViewProps {
  readonly adapter: ApsisMemoryPageAdapter
  readonly t: ShellTranslate
  readonly onRestored?: (agentId: string, displayName: string) => void
  readonly onAllCleared?: () => void
  readonly onRestorePendingChange?: (pending: boolean) => void
}

function formatByteSizeCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${String(Math.round(bytes))} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

/**
 * On-demand "Idle Memories" (`闲置记忆`) management view inside「伙伴与记忆」:
 * lists retained or legacy orphan partner memory folders on disk that have no active profile,
 * offering one-click partner restoration (preserving SOUL.md + long-term memory) or permanent purge.
 */
export function IdleMemoriesView({
  adapter,
  t,
  onRestored,
  onAllCleared,
  onRestorePendingChange,
}: IdleMemoriesViewProps): ReactNode {
  const state = useMemoryPageState(adapter)
  const [liveList, setLiveList] = useState<readonly ApsisOrphanAgentMemorySummaryLike[] | null>(
    null,
  )
  const [refreshing, setRefreshing] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [busyKind, setBusyKind] = useState<'restore' | 'purge' | null>(null)
  const [confirmPurgeId, setConfirmPurgeId] = useState<string | null>(null)
  const [notice, setNotice] = useState<{
    readonly tone: 'success' | 'danger'
    readonly message: string
  } | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Keep synced with live SSE snapshot updates (whenever snapshot changes, clear stale override).
  useEffect(() => {
    setLiveList(null)
  }, [state.orphanAgents])

  const orphans = liveList ?? state.orphanAgents

  const handleRefresh = useCallback(async () => {
    if (refreshing) return
    setRefreshing(true)
    setNotice(null)
    try {
      const fresh = await adapter.profiles.listOrphanAgents()
      if (!mountedRef.current) return
      setLiveList(fresh)
      await adapter.refresh()
    } catch (err) {
      if (mountedRef.current) {
        setNotice({ tone: 'danger', message: formatErrorMessage(err) })
      }
    } finally {
      if (mountedRef.current) {
        setRefreshing(false)
      }
    }
  }, [adapter, refreshing])

  // Refresh once from disk on mount so externally deleted folders never linger.
  useEffect(() => {
    let active = true
    void adapter.profiles
      .listOrphanAgents()
      .then(fresh => {
        if (active && mountedRef.current) {
          setLiveList(fresh)
        }
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [adapter])

  const handleRestore = useCallback(
    async (entry: ApsisOrphanAgentMemorySummaryLike) => {
      if (busyId !== null) return
      setBusyId(entry.agentId)
      setBusyKind('restore')
      setConfirmPurgeId(null)
      setNotice(null)
      onRestorePendingChange?.(true)
      try {
        const res = await adapter.profiles.restoreOrphanAgent(entry.agentId)
        const restoredName = res.profile.displayName || entry.displayName || entry.agentId
        onRestored?.(res.profile.agentId, restoredName)
        void adapter.refresh().catch(() => {})
      } catch (err) {
        if (mountedRef.current) {
          setNotice({ tone: 'danger', message: formatErrorMessage(err) })
        }
      } finally {
        onRestorePendingChange?.(false)
        if (mountedRef.current) {
          setBusyId(null)
          setBusyKind(null)
        }
      }
    },
    [adapter, busyId, onRestored, onRestorePendingChange],
  )

  const handlePurge = useCallback(
    async (entry: ApsisOrphanAgentMemorySummaryLike) => {
      if (busyId !== null) return
      setBusyId(entry.agentId)
      setBusyKind('purge')
      setNotice(null)
      try {
        await adapter.profiles.purgeOrphanAgent(entry.agentId)
        const remaining = await adapter.profiles.listOrphanAgents().catch(() => null)
        await adapter.refresh()
        if (!mountedRef.current) return
        setConfirmPurgeId(null)
        if (remaining !== null) {
          setLiveList(remaining)
          if (remaining.length === 0) {
            onAllCleared?.()
            return
          }
        }
        setNotice({
          tone: 'success',
          message: t('memoryPage.idle.purgedNotice', {
            name: entry.displayName || entry.agentId,
          }),
        })
      } catch (err) {
        if (mountedRef.current) {
          setNotice({ tone: 'danger', message: formatErrorMessage(err) })
        }
      } finally {
        if (mountedRef.current) {
          setBusyId(null)
          setBusyKind(null)
        }
      }
    },
    [adapter, busyId, onAllCleared, t],
  )

  return (
    <div className={css.viewRoot} data-testid="memory-idle-view">
      <SettingsSectionHeader
        title={t('memoryPage.idle.title')}
        subtitle={t('memoryPage.idle.subtitle')}
        actions={
          <SettingsButton
            size="sm"
            variant="ghost"
            disabled={refreshing || busyId !== null}
            data-testid="memory-idle-refresh"
            onClick={() => void handleRefresh()}
          >
            {t('memoryPage.idle.refresh')}
          </SettingsButton>
        }
      />

      {notice && (
        <SettingsBanner tone={notice.tone} data-testid="memory-idle-notice">
          {notice.message}
        </SettingsBanner>
      )}

      {orphans.length === 0 ? (
        <SettingsEmptyState message={t('memoryPage.idle.emptyDesc')} />
      ) : (
        <div className={css.cardList} data-testid="memory-idle-list">
          {orphans.map(entry => {
            const isBusy = busyId === entry.agentId
            const isConfirming = confirmPurgeId === entry.agentId
            const archivedTs = entry.archivedAt ? Date.parse(entry.archivedAt) : Number.NaN
            const timeLabel =
              Number.isFinite(archivedTs) && archivedTs > 0
                ? t('memoryPage.idle.archivedAt', {
                    time: formatSessionFullTimestamp(archivedTs),
                  })
                : entry.lastUpdatedAt
                  ? t('memoryPage.idle.updatedAt', {
                      time: formatSessionFullTimestamp(entry.lastUpdatedAt),
                    })
                  : null

            return (
              <SettingsCard
                key={entry.agentId}
                data-testid={`memory-idle-card-${entry.agentId}`}
              >
                <div className={css.orphanCardBody}>
                  <div className={css.orphanTopRow}>
                    <div className={css.orphanIdentity}>
                      <AgentAvatarBadge
                        displayName={entry.displayName || entry.agentId}
                        accentColor={entry.accentColor ?? DEFAULT_AGENT_ACCENT_HEX}
                        size="md"
                      />
                      <div className={css.orphanTextMeta}>
                        <div className={css.orphanTitleRow}>
                          <h3 className={css.orphanName}>
                            {entry.displayName || entry.agentId}
                          </h3>
                          <code className={css.orphanSlug}>@{entry.agentId}</code>
                          <SettingsBadge tone={entry.hasArchivedProfile ? 'neutral' : 'warn'}>
                            {entry.hasArchivedProfile
                              ? t('memoryPage.idle.snapshotBadge')
                              : entry.restorable === false
                                ? t('memoryPage.idle.indexOnlyBadge')
                                : t('memoryPage.idle.legacyBadge')}
                          </SettingsBadge>
                          {entry.hasManagedSoul && (
                            <SettingsBadge tone="neutral">
                              {t('memoryPage.idle.soulPreserved')}
                            </SettingsBadge>
                          )}
                        </div>
                        {entry.bio?.trim() && <p className={css.orphanBio}>{entry.bio.trim()}</p>}
                      </div>
                    </div>

                    <div className={css.orphanActions}>
                      {entry.restorable !== false && (
                        <SettingsButton
                          size="sm"
                          variant="primary"
                          disabled={busyId !== null}
                          data-testid={`memory-idle-restore-${entry.agentId}`}
                          onClick={() => void handleRestore(entry)}
                        >
                          {isBusy && busyKind === 'restore'
                            ? t('memoryPage.idle.restoring')
                            : t('memoryPage.idle.restoreAction')}
                        </SettingsButton>
                      )}
                      <SettingsButton
                        size="sm"
                        variant="danger"
                        disabled={busyId !== null}
                        data-testid={`memory-idle-purge-trigger-${entry.agentId}`}
                        onClick={() =>
                          setConfirmPurgeId(prev =>
                            prev === entry.agentId ? null : entry.agentId,
                          )
                        }
                      >
                        {isBusy && busyKind === 'purge'
                          ? t('memoryPage.idle.purging')
                          : t('memoryPage.idle.purgeAction')}
                      </SettingsButton>
                    </div>
                  </div>

                  <div className={css.orphanStatsRow}>
                    <span className={css.orphanStatPill}>
                      {t('memoryPage.idle.itemsCount', { count: entry.activeItemCount })}
                    </span>
                    {entry.invalidatedItemCount > 0 && (
                      <span className={css.orphanStatPill}>
                        {t('memoryPage.idle.invalidatedCount', {
                          count: entry.invalidatedItemCount,
                        })}
                      </span>
                    )}
                    <span className={css.orphanStatPill}>
                      {t('memoryPage.idle.journalsCount', { count: entry.journalCount })}
                    </span>
                    {entry.totalBytes > 0 && (
                      <span className={css.orphanStatPill}>
                        {formatByteSizeCompact(entry.totalBytes)}
                      </span>
                    )}
                    {entry.hasSqliteIndex && (
                      <span className={css.orphanStatPill}>
                        {t('memoryPage.idle.sqliteBadge')}
                      </span>
                    )}
                    {timeLabel && <span className={css.orphanTimeText}>{timeLabel}</span>}
                  </div>

                  {isConfirming && (
                    <div
                      className={css.purgeConfirmBox}
                      role="alert"
                      data-testid={`memory-idle-purge-confirm-${entry.agentId}`}
                    >
                      <p className={css.purgeConfirmTitle}>
                        {t('memoryPage.idle.purgeConfirmTitle', {
                          name: entry.displayName || entry.agentId,
                        })}
                      </p>
                      <p className={css.purgeConfirmDesc}>
                        {t('memoryPage.idle.purgeConfirmDesc', { agentId: entry.agentId })}
                      </p>
                      <div className={css.purgeConfirmActions}>
                        <SettingsButton
                          size="sm"
                          variant="ghost"
                          disabled={isBusy}
                          onClick={() => setConfirmPurgeId(null)}
                        >
                          {t('memoryPage.common.cancel')}
                        </SettingsButton>
                        <SettingsButton
                          size="sm"
                          variant="danger"
                          disabled={isBusy}
                          data-testid={`memory-idle-purge-confirm-btn-${entry.agentId}`}
                          onClick={() => void handlePurge(entry)}
                        >
                          {isBusy && busyKind === 'purge'
                            ? t('memoryPage.idle.purging')
                            : t('memoryPage.idle.purgeConfirmSubmit')}
                        </SettingsButton>
                      </div>
                    </div>
                  )}
                </div>
              </SettingsCard>
            )
          })}
        </div>
      )}
    </div>
  )
}
