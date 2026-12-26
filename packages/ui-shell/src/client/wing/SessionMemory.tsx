import { useState, type ReactNode } from 'react'
import { ArrowUpLeft, BookOpen, ChevronDown, ChevronRight } from 'lucide-react'
import type { ApsisShellLocaleKey, ShellTranslate } from '../i18n.js'
import { normalizeApsisSessionId, type ApsisSessionOpeningMemoryLike } from '../chat/apsis-stores.js'
import {
  lookupForgottenMemory,
  recordForgottenMemory,
  useForgottenMemoryVersion,
} from '../chat/forgotten-memory-store.js'
import { LoungeMarkdown } from '../lounge/markdown.js'
import {
  countOpeningMemoryEntries,
  parseOpeningHandoffEntry,
  sanitizeOpeningCoreMarkdown,
  type WingHandoffAnchor,
  type WingMemorySectionData,
  type WingRecalledMemoryItem,
  type WingSavedMemoryItem,
  type WingSessionRecordLike,
} from './wing-model.js'
import { PanelList, PanelRow, usePanelCount, type ListProps, type ReportCount } from './SessionPanelRows.js'
import styles from './SessionPanel.module.css'

const SOURCES = {
  session: 'chat.recall.source.session',
  import: 'chat.recall.source.import',
  manual: 'chat.recall.source.manual',
  solo: 'chat.recall.source.solo',
  remember: 'wing.section.memorySourceRemember',
  dreaming: 'wing.section.memorySourceDreaming',
  quick_note: 'wing.section.memorySourceQuickNote',
} as const

const CATEGORIES = new Map<string, ApsisShellLocaleKey>([
  ['shared_facts', 'chat.recall.category.shared_facts'],
  ['facts_and_prefs', 'chat.recall.category.facts_and_prefs'],
  ['experiences', 'chat.recall.category.experiences'],
  ['observations', 'chat.recall.category.observations'],
  ['passersby', 'chat.recall.category.passersby'],
  ['journal', 'chat.recall.category.journal'],
])

const NOTICES = {
  incognito: 'wing.section.memoryOpeningIncognito',
  disabled: 'wing.section.memoryOpeningDisabled',
  group_ephemeral: 'wing.section.memoryOpeningGroup',
} as const

export type OpeningNotice = keyof typeof NOTICES
type MemoryItem = WingRecalledMemoryItem | WingSavedMemoryItem

interface SessionMemoryProps extends ListProps {
  readonly data: WingMemorySectionData
  readonly notice?: OpeningNotice
  readonly reportCount?: ReportCount
  readonly memoryLoading?: boolean
  readonly memoryError?: string | null
  readonly openingLoading?: boolean
  readonly openingError?: string | null
  readonly onRetryLoadMemory?: () => void
  readonly onRetryOpeningMemory?: () => void
  readonly onOpenPartnerMemory?: () => void
  readonly onForgetMemory?: (id: string, target: {
    readonly agentId?: string
    readonly scope: 'agent' | 'shared'
    readonly expectedText: string
  }) => Promise<unknown>
  readonly handoff?: WingHandoffAnchor | null
  readonly sessions?: readonly WingSessionRecordLike[]
  readonly onJumpToHandoffSource?: (id: string) => void
}

// Opening snapshots contain formatted prose. Only link an unambiguous title in the
// session catalog. Explicit task handoffs have their own authoritative source id.
function sourceForTitle(title: string | undefined, current: string, sessions: readonly WingSessionRecordLike[]) {
  if (!title) return undefined
  const matches = sessions.filter(session =>
    session.title?.trim() === title &&
    normalizeApsisSessionId(session.id ?? session.sessionId) !== normalizeApsisSessionId(current),
  )
  return matches.length === 1 ? matches[0]?.id ?? matches[0]?.sessionId : undefined
}

function OpeningMemory({ opening, sessions = [], onJumpToHandoffSource, t }: {
  opening: ApsisSessionOpeningMemoryLike
  sessions?: readonly WingSessionRecordLike[]
  onJumpToHandoffSource?: (id: string) => void
  t: ShellTranslate
}): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const [full, setFull] = useState(false)
  const core = sanitizeOpeningCoreMarkdown(opening.coreMarkdown)
  const note = opening.recentJournal
  const away = sanitizeOpeningCoreMarkdown(opening.soloAwaySummary)
  const shared = opening.sharedFacts.map(sanitizeOpeningCoreMarkdown).filter(Boolean)
  const handoffs = opening.handoffEntries.map(parseOpeningHandoffEntry).filter(item => item.summary)
  const long = core.length > 360 || core.split('\n').length > 9
  const coreSize = core
    ? t('wing.section.memoryOpeningChars', { count: core.length })
    : t('wing.section.memoryOpeningItems', { count: opening.coreLineCount })
  const summary = [
    (core || opening.coreLineCount > 0) && `${t('wing.section.memoryOpeningCore')} ${coreSize}`,
    shared.length > 0 && `${t('wing.section.memoryOpeningShared')} ${t('wing.section.memoryOpeningItems', { count: shared.length })}`,
    handoffs.length > 0 && t('wing.section.memoryOpeningSessions', { count: handoffs.length }),
    note?.text.trim() && t('wing.section.memoryOpeningJournal'),
    away && t('wing.section.memoryOpeningAway'),
  ].filter(Boolean).join(' · ')
  const label = t(opening.status === 'preview' ? 'wing.section.memoryOpeningPreview' : 'wing.section.memoryOpening')
  return (
    <div data-wing-memory-group="opening" data-wing-opening-status={opening.status}>
      <div data-session-panel-row="">
        <button type="button" data-row-part="body" data-wing-opening-toggle="true"
          aria-expanded={expanded} title={summary} onClick={() => setExpanded(!expanded)}>
          <span data-row-part="icon" aria-hidden="true">{expanded ? <ChevronDown /> : <ChevronRight />}</span>
          <span data-row-part="lines">
            <span data-row-part="content">{label}</span>
            <span data-row-part="detail">{summary}</span>
          </span>
        </button>
      </div>
      {expanded && (
        <div className={styles.opening} data-wing-opening-body="true">
          {core && (
            <>
              <h5>{t('wing.section.memoryOpeningCore')}</h5>
              <div className={long && !full ? styles.clampedCore : undefined} data-wing-opening-core="true">
                <LoungeMarkdown text={core} t={t} />
              </div>
              {long && (
                <button type="button" className={styles.action} data-wing-opening-core-toggle="true"
                  aria-expanded={full} onClick={() => setFull(!full)}>
                  {t(full ? 'wing.section.memoryOpeningCollapse' : 'wing.section.memoryOpeningExpand')}
                </button>
              )}
            </>
          )}
          {shared.length > 0 && (
            <>
              <h5>{t('wing.section.memoryOpeningShared')}</h5>
              <ul>{shared.map((text, index) => <li key={index}>{text}</li>)}</ul>
            </>
          )}
          {handoffs.length > 0 && <h5>{t('wing.section.memoryOpeningHandoff')}</h5>}
          {handoffs.map((item, index) => {
            const id = sourceForTitle(item.title, opening.sessionId, sessions)
            return (
              <div key={index}>
                <div className={styles.quiet}>{[item.title, item.timestamp].filter(Boolean).join(' · ')}</div>
                <p>{item.summary}</p>
                {id && onJumpToHandoffSource && (
                  <button type="button" className={styles.action} data-wing-handoff-from={id}
                    onClick={() => onJumpToHandoffSource(id)}>{t('wing.section.handoffJump')}</button>
                )}
              </div>
            )
          })}
          {note?.text.trim() && (
            <div data-wing-opening-journal="true">
              <h5>{t('wing.section.memoryOpeningJournal')}</h5>
              <time className={styles.quiet} dateTime={note.date}>{note.date}</time>
              <p>{note.text}</p>
            </div>
          )}
          {away && (
            <>
              <h5>{t('wing.section.memoryOpeningAway')}</h5>
              <LoungeMarkdown text={away} t={t} />
            </>
          )}
        </div>
      )}
    </div>
  )
}

function MemoryRow({ item, t, onForgetMemory, confirming, onConfirm }: {
  item: MemoryItem
  t: ShellTranslate
  onForgetMemory: SessionMemoryProps['onForgetMemory']
  confirming: boolean
  onConfirm: (value: boolean) => void
}): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<ApsisShellLocaleKey | null>(null)
  const { itemId, text, category } = item
  const recalled = 'sourceKind' in item
  const source = recalled ? item.sourceKind : item.source
  const categoryKey = CATEGORIES.get(category)
  const meta = [t(SOURCES[source]), categoryKey && t(categoryKey), item.sinceDate].filter(Boolean).join(' · ')
  const long = text.length > 96 || /\n[^\n]*\n/.test(text)
  const scope = category === 'shared_facts' ? 'shared' : 'agent'
  const agentId = scope === 'shared' ? undefined : item.agentId
  const canForget = category !== 'journal' && !itemId.startsWith('j_') &&
    onForgetMemory && (scope === 'shared' || agentId) && text.trim() &&
    (!recalled || (item.categoryExplicit !== false && item.hasPreviewText !== false))

  async function forget() {
    if (!onForgetMemory || !canForget || pending || !confirming) return
    onConfirm(false)
    setPending(true)
    try {
      const result = await onForgetMemory(itemId, {
        scope, ...(agentId ? { agentId } : {}), expectedText: text,
      }) as { found?: boolean; agentId?: string } | undefined
      recordForgottenMemory({
        itemId, text, category, scope,
        agentId: scope === 'shared' ? undefined : result?.agentId?.trim() || agentId,
        status: result?.found === false ? 'not_found' : 'forgotten',
      })
    } catch (err) {
      const mismatch = (err as { code?: string } | null)?.code === 'APSIS_MEMORY_FORGET_TEXT_MISMATCH' ||
        (err instanceof Error && err.message.includes('APSIS_MEMORY_FORGET_TEXT_MISMATCH'))
      setError(mismatch ? 'chat.recall.forgetTextMismatch' : 'wing.section.memoryForgetFailed')
    } finally {
      setPending(false)
    }
  }

  return (
    <div className={styles.memoryRow}
      data-wing-recalled-id={recalled ? itemId : undefined}
      data-wing-saved-id={recalled ? undefined : itemId}
      data-wing-saved-source={recalled ? undefined : source}>
      {long ? (
        <button type="button" className={styles.expand} data-wing-memory-expand="true"
          aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <span className={expanded ? undefined : styles.clampedText}>{text}</span>
        </button>
      ) : <p>{text}</p>}
      <div className={styles.footer}>
        <span className={styles.byline} title={meta}>{meta}</span>
        {canForget && (confirming ? (
          <>
            <button type="button" className={styles.confirm} data-wing-forget-confirm={itemId}
              onClick={() => void forget()}>{t('wing.section.memoryForgetConfirmShort')}</button>
            <button type="button" className={styles.action} data-wing-forget-cancel={itemId}
              onClick={() => onConfirm(false)}>{t('chat.recall.forgetCancel')}</button>
          </>
        ) : (
          <button type="button" className={styles.action} data-wing-forget-btn={itemId}
            disabled={pending} aria-busy={pending} onClick={() => { setError(null); onConfirm(true) }}>
            {t(pending ? 'wing.section.memoryForgetting' : 'wing.section.memoryForget')}
          </button>
        ))}
      </div>
      {error && <p role="alert" data-wing-forget-error={itemId}>{t(error)}</p>}
    </div>
  )
}

export function SessionMemory({
  data, notice, reportCount, memoryLoading, memoryError, openingLoading, openingError,
  onRetryLoadMemory, onRetryOpeningMemory, onOpenPartnerMemory, onForgetMemory,
  handoff, sessions, onJumpToHandoffSource, t, renderFactorySlot,
}: SessionMemoryProps): ReactNode {
  const [confirming, setConfirming] = useState<string | null>(null)
  useForgottenMemoryVersion()
  const opening = data.opening
  const status = notice ?? (opening && Object.hasOwn(NOTICES, opening.status) ? opening.status as OpeningNotice : undefined)
  const visible = (item: MemoryItem) => !(status && item.category === 'journal') && !lookupForgottenMemory(item)
  const recalled = data.recalled.filter(visible)
  const saved = data.saved.filter(visible)
  const openingCount = status ? 0 : countOpeningMemoryEntries(opening)
  const count = recalled.length + saved.length || openingCount
  usePanelCount(reportCount, count)
  if (!count && !status && !handoff && !memoryLoading && !openingLoading && !memoryError && !openingError) return null

  function group(kind: 'saved' | 'recalled', items: readonly MemoryItem[]) {
    const label = t(kind === 'saved' ? 'wing.section.memorySaved' : 'wing.section.memoryRecalled')
    const loading = kind === 'saved' && memoryLoading
    const error = kind === 'saved' && memoryError
    if (!items.length && !loading && !error) return null
    return (
      <div data-wing-memory-group={kind}>
        <h4>{label}</h4>
        {loading && !items.length && <div role="status" data-wing-memory-loading="true">{t('wing.section.memoryLoading')}</div>}
        {error && (
          <div role="alert" data-wing-memory-error="true">
            <span title={error}>{t('wing.section.memoryLoadError')}</span>
            {onRetryLoadMemory && <button className={styles.action} type="button" onClick={onRetryLoadMemory}>{t('chat.error.retry')}</button>}
          </div>
        )}
        <PanelList items={items} t={t} renderFactorySlot={renderFactorySlot} label={label}>
          {item => {
            // Identity includes the exact version the user saw at the first click.
            const key = JSON.stringify([kind, item.category, item.agentId, item.itemId, item.text])
            return (
              <MemoryRow key={key} item={item} t={t} onForgetMemory={onForgetMemory}
                confirming={confirming === key} onConfirm={value => setConfirming(value ? key : null)} />
            )
          }}
        </PanelList>
      </div>
    )
  }

  return (
    <div className={styles.memory}>
      {status ? (
        <div className={styles.quiet} data-wing-opening-status={status}>{t(NOTICES[status])}</div>
      ) : openingError ? (
        <div role="alert" data-wing-opening-error="true">
          <span title={openingError}>{t('wing.section.memoryOpeningError')}</span>
          {onRetryOpeningMemory && <button type="button" className={styles.action} onClick={onRetryOpeningMemory}>{t('wing.section.memoryOpeningRetry')}</button>}
        </div>
      ) : opening && openingCount > 0 ? (
        <OpeningMemory opening={opening} sessions={sessions} onJumpToHandoffSource={onJumpToHandoffSource} t={t} />
      ) : openingLoading && <div role="status" data-wing-opening-loading="true">{t('wing.section.memoryOpeningLoading')}</div>}
      {handoff && (
        <div data-wing-handoff-from={handoff.fromSessionId} data-wing-handoff-source={handoff.source}>
          <PanelRow icon={<ArrowUpLeft />} buttonData={{ 'data-wing-handoff-jump': 'true' }} text={t('wing.section.handoffSource')}
            title={t('wing.section.handoffJump')} detail={handoff.note ?? handoff.summary}
            onOpen={onJumpToHandoffSource && (() => onJumpToHandoffSource(handoff.fromSessionId))} />
        </div>
      )}
      {group('recalled', recalled)}
      {group('saved', saved)}
      {onOpenPartnerMemory && (
        <div data-wing-memory-manage="true">
          <PanelRow icon={<BookOpen />} buttonData={{ 'data-wing-action': 'manage-memory' }} title={t('wing.section.memoryManageTitle')}
            text={t('wing.section.memoryManage')} onOpen={onOpenPartnerMemory} />
        </div>
      )}
    </div>
  )
}
