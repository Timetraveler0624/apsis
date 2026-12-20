import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../i18n.js'
import { formatBackgroundTaskLabel } from '../chat/background-task-policy.js'
import {
  lookupForgottenMemory,
  recordForgottenMemory,
  useForgottenMemoryVersion,
} from '../chat/forgotten-memory-store.js'
import type {
  ParsedMemoryCategory,
  ParsedMemorySourceKind,
} from '../chat/process-model.js'
import { LoungeMarkdown } from '../lounge/markdown.js'
import {
  buildVisibleWingSections,
  formatByteSize,
  formatWingArtifactBadge,
  getSessionWingExpandedSections,
  hasOpeningMemorySignal,
  parseOpeningHandoffEntry,
  sanitizeOpeningCoreMarkdown,
  saveSessionWingExpandedSections,
  toggleWingSectionExpanded,
  type WingArtifactItem,
  type WingCardMode,
  type WingChangedFileItem,
  type WingConversationData,
  type WingExpandedSectionsMap,
  type WingMediaAttachmentItem,
  type WingRecalledMemoryItem,
  type WingSavedMemoryItem,
  type WingSavedMemorySource,
  type WingSectionId,
  type WingSubagentSectionItem,
  type WingVisibleSection,
} from './wing-model.js'
import styles from './ApsisConversationWing.module.css'

const LONG_MEMORY_CHAR_THRESHOLD = 96

const RECALL_SOURCE_KEYS: Readonly<Record<ParsedMemorySourceKind, ApsisShellLocaleKey>> = {
  session: 'chat.recall.source.session',
  import: 'chat.recall.source.import',
  manual: 'chat.recall.source.manual',
  solo: 'chat.recall.source.solo',
}

const RECALL_CATEGORY_KEYS: Readonly<Record<ParsedMemoryCategory, ApsisShellLocaleKey>> = {
  shared_facts: 'chat.recall.category.shared_facts',
  facts_and_prefs: 'chat.recall.category.facts_and_prefs',
  experiences: 'chat.recall.category.experiences',
  observations: 'chat.recall.category.observations',
  passersby: 'chat.recall.category.passersby',
}

const SAVED_SOURCE_KEYS: Readonly<Record<WingSavedMemorySource, ApsisShellLocaleKey>> = {
  remember: 'wing.section.memorySourceRemember',
  dreaming: 'wing.section.memorySourceDreaming',
  quick_note: 'wing.section.memorySourceQuickNote',
}

// ---------------------------------------------------------------------------
// Crisp vector icons (strictly currentColor, zero hardcoded visual values)
// ---------------------------------------------------------------------------

const CHEVRON_RIGHT_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.chevron}
    aria-hidden="true"
  >
    <path d="m6 4 4 4-4 4" />
  </svg>
)

const PLUS_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.icon}
    aria-hidden="true"
  >
    <path d="M8 3.25v9.5M3.25 8h9.5" />
  </svg>
)

const EXPAND_DOCK_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.icon}
    aria-hidden="true"
  >
    <path d="M9.5 2.75h3.75V6.5M6.5 13.25H2.75V9.5M13.25 2.75 9 7M2.75 13.25 7 9" />
  </svg>
)

const COLLAPSE_FLOAT_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.icon}
    aria-hidden="true"
  >
    <path d="M6.25 2.75V6.25H2.75M9.75 13.25V9.75H13.25M6.25 6.25 2.75 2.75M9.75 9.75l3.5 3.5" />
  </svg>
)

const CLOSE_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.icon}
    aria-hidden="true"
  >
    <path d="m4 4 8 8M12 4l-8 8" />
  </svg>
)

const IMAGE_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.icon}
    aria-hidden="true"
  >
    <rect x="2.25" y="3" width="11.5" height="10" rx="1.5" />
    <circle cx="5.75" cy="6.25" r="1" fill="currentColor" stroke="none" />
    <path d="m3.5 11.25 3.25-3 2.25 2 1.75-1.5 2 2.5" />
  </svg>
)

const CODE_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.icon}
    aria-hidden="true"
  >
    <path d="m5.5 4.75-3 3.25 3 3.25M10.5 4.75l3 3.25-3 3.25M8.75 3.75l-1.5 8.5" />
  </svg>
)

const FILE_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.icon}
    aria-hidden="true"
  >
    <path d="M4 2.5h5.25L12.5 5.75v7.75H4V2.5Z" />
    <path d="M9.25 2.5v3.25h3.25" />
  </svg>
)

const SKILL_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={`${styles.icon} ${styles.skillGlyph}`}
    aria-hidden="true"
  >
    <path d="M8 2.25 9.4 6.1l3.85 1.4-3.85 1.4L8 12.75 6.6 8.9 2.75 7.5 6.6 6.1 8 2.25Z" />
  </svg>
)

const ARROW_UP_LEFT_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.icon}
    aria-hidden="true"
  >
    <path d="M11.5 11.5 4.75 4.75M4.75 9.75v-5h5" />
  </svg>
)

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isLongMemoryText(text: string): boolean {
  if (text.length > LONG_MEMORY_CHAR_THRESHOLD) return true
  let lineBreaks = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lineBreaks += 1
      if (lineBreaks >= 2) return true
    }
  }
  return false
}

function resolveCategoryLabel(category: string, t: ShellTranslate): string | null {
  if (Object.prototype.hasOwnProperty.call(RECALL_CATEGORY_KEYS, category)) {
    return t(RECALL_CATEGORY_KEYS[category as ParsedMemoryCategory])
  }
  return null
}

function formatQueuedLabel(t: ShellTranslate): string {
  return t('chat.background.queuedCount', { count: '' }).trim()
}

// ---------------------------------------------------------------------------
// Component Props
// ---------------------------------------------------------------------------

export interface WingForgetMemoryMeta {
  readonly source: 'recalled' | 'saved'
  readonly agentId?: string
  readonly category?: string
  readonly scope: 'agent' | 'shared'
  readonly expectedText?: string
}

export interface ApsisConversationWingProps {
  readonly data: WingConversationData
  readonly sessionId?: string
  readonly presentationMode?: WingCardMode
  readonly onTogglePresentationMode?: () => void
  readonly onOpenTools?: () => void
  readonly onClose?: () => void
  /** Render the wing's standalone header bar (disabled inside ui-dockkit panes where TabStrip owns title/controls). */
  readonly showStandaloneHeader?: boolean
  readonly onForgetMemory?: (itemId: string, meta?: WingForgetMemoryMeta) => Promise<unknown> | void
  readonly forgettingIds?: ReadonlySet<string>
  readonly forgetErrors?: Readonly<Record<string, string>>
  readonly memoryLoading?: boolean
  readonly memoryError?: string | null
  readonly onRetryLoadMemory?: () => void
  readonly openingLoading?: boolean
  readonly openingError?: string | null
  readonly onRetryOpeningMemory?: () => void
  readonly onOpenFileDiff?: (file: WingChangedFileItem) => void
  readonly onOpenArtifact?: (artifactId: string, item?: WingArtifactItem) => void
  readonly onOpenSubagent?: (sessionId: string, mode?: string) => void
  readonly onOpenMedia?: (item: WingMediaAttachmentItem) => void
  readonly canOpenMedia?: (item: WingMediaAttachmentItem) => boolean
  readonly onJumpToHandoffSource?: (fromSessionId: string) => void
  readonly onOpenPartnerMemory?: () => void
  readonly expandedSections?: Partial<Readonly<Record<WingSectionId, boolean>>>
  readonly onToggleSection?: (sectionId: WingSectionId, expanded: boolean) => void
  /** Reserved Phase 5 `/btw` side-question extension mount point. */
  readonly sideQuestionSlot?: ReactNode
  readonly t?: ShellTranslate
  readonly className?: string
}

// ---------------------------------------------------------------------------
// Sub-renderers
// ---------------------------------------------------------------------------

interface MemoryTextProps {
  readonly text: string
  readonly expanded: boolean
  readonly onToggle: () => void
}

function ExpandableMemoryText({ text, expanded, onToggle }: MemoryTextProps): ReactNode {
  const longText = isLongMemoryText(text)
  if (!longText) {
    return <p className={styles.memoText}>{text}</p>
  }
  return (
    <button
      type="button"
      className={styles.memoExpandBtn}
      aria-expanded={expanded}
      onClick={onToggle}
      data-wing-memory-expand="true"
    >
      <p className={expanded ? styles.memoText : `${styles.memoText} ${styles.memoTextClamped}`}>
        {text}
      </p>
    </button>
  )
}

// ---------------------------------------------------------------------------
// Main Component: ApsisConversationWing
// ---------------------------------------------------------------------------

export const ApsisConversationWing = memo(function ApsisConversationWing({
  data,
  sessionId,
  presentationMode = 'docked-wing',
  onTogglePresentationMode,
  onOpenTools,
  onClose,
  showStandaloneHeader = false,
  onForgetMemory,
  forgettingIds,
  forgetErrors,
  memoryLoading = false,
  memoryError = null,
  onRetryLoadMemory,
  openingLoading = false,
  openingError = null,
  onRetryOpeningMemory,
  onOpenFileDiff,
  onOpenArtifact,
  onOpenSubagent,
  onOpenMedia,
  canOpenMedia,
  onJumpToHandoffSource,
  onOpenPartnerMemory,
  expandedSections,
  onToggleSection,
  sideQuestionSlot,
  t: providedT,
  className,
}: ApsisConversationWingProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const idPrefix = useId()

  const [localExpanded, setLocalExpanded] = useState<WingExpandedSectionsMap>(() =>
    getSessionWingExpandedSections(sessionId, expandedSections),
  )
  const prevSessionRef = useRef<string | undefined>(sessionId)

  useEffect(() => {
    if (prevSessionRef.current === sessionId) return
    prevSessionRef.current = sessionId
    setLocalExpanded(getSessionWingExpandedSections(sessionId, expandedSections))
  }, [sessionId, expandedSections])

  const [expandedTextIds, setExpandedTextIds] = useState<ReadonlySet<string>>(() => new Set())
  const [openingExpanded, setOpeningExpanded] = useState(false)
  const [openingCoreFull, setOpeningCoreFull] = useState(false)
  const [confirmingTarget, setConfirmingTarget] = useState<{
    readonly key: string
    readonly itemId: string
    readonly meta: WingForgetMemoryMeta
  } | null>(null)
  const [localForgettingIds, setLocalForgettingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [localForgetErrors, setLocalForgetErrors] = useState<Readonly<Record<string, string>>>({})
  const forgottenStoreVersion = useForgottenMemoryVersion()
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Reset transient item text, opening disclosure & forget state when switching sessions.
  useEffect(() => {
    setExpandedTextIds(new Set())
    setOpeningExpanded(false)
    setOpeningCoreFull(false)
    setConfirmingTarget(null)
    setLocalForgettingIds(new Set())
    setLocalForgetErrors({})
  }, [sessionId])

  // Filter out memories forgotten from either the chat-stream recall card or this right wing.
  const effectiveData = useMemo<WingConversationData>(() => {
    void forgottenStoreVersion
    const activeRecalled = data.memory.recalled.filter(
      item =>
        lookupForgottenMemory({
          agentId: item.agentId,
          category: item.category,
          itemId: item.itemId,
          text: item.text,
        }) === undefined,
    )
    const activeSaved = data.memory.saved.filter(
      item =>
        lookupForgottenMemory({
          agentId: item.agentId,
          category: item.category,
          itemId: item.itemId,
          text: item.text,
        }) === undefined,
    )
    if (
      activeRecalled.length === data.memory.recalled.length &&
      activeSaved.length === data.memory.saved.length
    ) {
      return data
    }
    return {
      ...data,
      memory: {
        ...data.memory,
        recalled: activeRecalled,
        saved: activeSaved,
      },
    }
  }, [data, forgottenStoreVersion])

  const visibleSections = useMemo(() => buildVisibleWingSections(effectiveData), [effectiveData])
  const hasMemorySection = visibleSections.some(section => section.id === 'memory')

  const isSectionExpanded = useCallback(
    (sectionId: WingSectionId): boolean => {
      if (
        onToggleSection &&
        expandedSections &&
        typeof expandedSections[sectionId] === 'boolean'
      ) {
        return expandedSections[sectionId]!
      }
      return localExpanded[sectionId]
    },
    [expandedSections, localExpanded, onToggleSection],
  )

  const handleToggleSection = useCallback(
    (sectionId: WingSectionId) => {
      const current = isSectionExpanded(sectionId)
      const nextExpanded = !current
      if (!onToggleSection || expandedSections?.[sectionId] === undefined) {
        setLocalExpanded(prev => {
          const updated = toggleWingSectionExpanded(prev, sectionId)
          saveSessionWingExpandedSections(sessionId, updated)
          return updated
        })
      }
      onToggleSection?.(sectionId, nextExpanded)
    },
    [expandedSections, isSectionExpanded, onToggleSection, sessionId],
  )

  const handleToggleMemoryText = useCallback((key: string) => {
    setExpandedTextIds(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const handleConfirmForgetItem = useCallback(
    async (itemId: string, confirmKey: string, meta: WingForgetMemoryMeta) => {
      if (!onForgetMemory) return
      if (localForgettingIds.has(itemId) || forgettingIds?.has(itemId)) return

      setConfirmingTarget(prev => (prev?.key === confirmKey ? null : prev))
      setLocalForgettingIds(prev => {
        const next = new Set(prev)
        next.add(itemId)
        return next
      })
      setLocalForgetErrors(prev => {
        if (!(itemId in prev)) return prev
        const next = { ...prev }
        delete next[itemId]
        return next
      })

      try {
        const result = await onForgetMemory(itemId, meta)
        const resultObj =
          result && typeof result === 'object'
            ? (result as { readonly found?: unknown; readonly agentId?: unknown })
            : undefined
        const outcome = resultObj && resultObj.found === false ? 'not_found' : 'forgotten'
        const confirmedAgentId =
          typeof resultObj?.agentId === 'string' && resultObj.agentId.trim().length > 0
            ? resultObj.agentId.trim()
            : meta.agentId
        recordForgottenMemory({
          agentId: meta.scope === 'shared' ? undefined : confirmedAgentId,
          scope: meta.scope,
          category: meta.category,
          itemId,
          status: outcome,
          text: meta.expectedText,
        })
      } catch (err) {
        if (mountedRef.current) {
          const isMismatch =
            Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'APSIS_MEMORY_FORGET_TEXT_MISMATCH') ||
            (err instanceof Error && err.message.includes('APSIS_MEMORY_FORGET_TEXT_MISMATCH'))
          setLocalForgetErrors(prev => ({
            ...prev,
            [itemId]: isMismatch
              ? t('chat.recall.forgetTextMismatch')
              : t('wing.section.memoryForgetFailed'),
          }))
        }
      } finally {
        if (mountedRef.current) {
          setLocalForgettingIds(prev => {
            if (!prev.has(itemId)) return prev
            const next = new Set(prev)
            next.delete(itemId)
            return next
          })
        }
      }
    },
    [forgettingIds, localForgettingIds, onForgetMemory, t],
  )

  const renderMemorySection = (): ReactNode => {
    const { opening, recalled, saved } = effectiveData.memory
    const showSavedGroup = saved.length > 0 || memoryLoading || Boolean(memoryError)

    const renderOpeningBlock = (): ReactNode => {
      if (openingLoading && (!opening || !hasOpeningMemorySignal(opening))) {
        return (
          <div className={styles.inlineNotice} role="status" data-wing-opening-loading="true">
            <span className={styles.inlineNoticeText}>{t('wing.section.memoryOpeningLoading')}</span>
          </div>
        )
      }
      if (openingError && (!opening || !hasOpeningMemorySignal(opening))) {
        return (
          <div
            className={`${styles.inlineNotice} ${styles.inlineNoticeError}`}
            role="alert"
            data-wing-opening-error="true"
          >
            <span className={styles.inlineNoticeText} title={openingError}>
              {t('wing.section.memoryOpeningError')}
            </span>
            {onRetryOpeningMemory ? (
              <button
                type="button"
                className={styles.inlineActionBtn}
                onClick={onRetryOpeningMemory}
              >
                {t('wing.section.memoryOpeningRetry')}
              </button>
            ) : null}
          </div>
        )
      }
      if (!opening || !hasOpeningMemorySignal(opening)) return null
      if (opening.status === 'incognito') {
        return (
          <div className={styles.openingNotice} data-wing-opening-status="incognito">
            {t('wing.section.memoryOpeningIncognito')}
          </div>
        )
      }
      if (opening.status === 'group_ephemeral') {
        return (
          <div className={styles.openingNotice} data-wing-opening-status="group_ephemeral">
            {t('wing.section.memoryOpeningGroup')}
          </div>
        )
      }
      if (opening.status === 'disabled') {
        return (
          <div className={styles.openingNotice} data-wing-opening-status="disabled">
            {t('wing.section.memoryOpeningDisabled')}
          </div>
        )
      }

      const cleanedCore = sanitizeOpeningCoreMarkdown(opening.coreMarkdown)
      const cleanedAway = sanitizeOpeningCoreMarkdown(opening.soloAwaySummary)
      const parsedHandoffs = opening.handoffEntries
        .map(entry => parseOpeningHandoffEntry(entry))
        .filter(item => item.summary.length > 0)
      const cleanedSharedFacts = opening.sharedFacts
        .map(fact => sanitizeOpeningCoreMarkdown(fact))
        .filter(Boolean)

      const summaryParts: string[] = []
      if (cleanedCore.length > 0) {
        summaryParts.push(
          `${t('wing.section.memoryOpeningCore')} ${t('wing.section.memoryOpeningChars', { count: cleanedCore.length })}`,
        )
      } else if (opening.coreLineCount > 0) {
        summaryParts.push(
          `${t('wing.section.memoryOpeningCore')} ${t('wing.section.memoryOpeningItems', { count: opening.coreLineCount })}`,
        )
      }
      if (cleanedSharedFacts.length > 0) {
        summaryParts.push(
          `${t('wing.section.memoryOpeningShared')} ${t('wing.section.memoryOpeningItems', { count: cleanedSharedFacts.length })}`,
        )
      }
      if (parsedHandoffs.length > 0) {
        summaryParts.push(
          `${t('wing.section.memoryOpeningHandoff')} ${t('wing.section.memoryOpeningSessions', { count: parsedHandoffs.length })}`,
        )
      }
      if (cleanedAway.length > 0) {
        summaryParts.push(t('wing.section.memoryOpeningAway'))
      }
      if (summaryParts.length === 0) return null

      const titleLabel =
        opening.status === 'preview'
          ? t('wing.section.memoryOpeningPreview')
          : t('wing.section.memoryOpening')
      const coreIsLong = cleanedCore.length > 360 || cleanedCore.split('\n').length > 9

      return (
        <div
          className={styles.openingCard}
          data-wing-memory-group="opening"
          data-wing-opening-status={opening.status}
          data-expanded={openingExpanded ? 'true' : 'false'}
        >
          <button
            type="button"
            className={styles.openingToggle}
            aria-expanded={openingExpanded}
            data-wing-opening-toggle="true"
            onClick={() => setOpeningExpanded(prev => !prev)}
          >
            <span className={styles.openingToggleLead}>
              <span className={styles.openingLabel}>{titleLabel}</span>
              <span className={styles.openingSummary}>{summaryParts.join(' · ')}</span>
            </span>
            <span className={styles.openingChevronWrap} aria-hidden="true">
              {CHEVRON_RIGHT_ICON}
            </span>
          </button>

          {openingExpanded ? (
            <div className={styles.openingBody} data-wing-opening-body="true">
              {cleanedCore.length > 0 ? (
                <div className={styles.openingGroup}>
                  <h5 className={styles.openingGroupTitle}>{t('wing.section.memoryOpeningCore')}</h5>
                  <div
                    className={
                      coreIsLong && !openingCoreFull
                        ? `${styles.openingMarkdown} ${styles.openingMarkdownClamped}`
                        : styles.openingMarkdown
                    }
                    data-wing-opening-core="true"
                  >
                    <LoungeMarkdown text={cleanedCore} t={t} />
                  </div>
                  {coreIsLong ? (
                    <button
                      type="button"
                      className={styles.openingMoreBtn}
                      onClick={() => setOpeningCoreFull(prev => !prev)}
                      data-wing-opening-core-toggle="true"
                    >
                      {openingCoreFull
                        ? t('wing.section.memoryOpeningCollapse')
                        : t('wing.section.memoryOpeningExpand')}
                    </button>
                  ) : null}
                </div>
              ) : null}
              {cleanedSharedFacts.length > 0 ? (
                <div className={styles.openingGroup}>
                  <h5 className={styles.openingGroupTitle}>{t('wing.section.memoryOpeningShared')}</h5>
                  <ul className={styles.openingList}>
                    {cleanedSharedFacts.map((fact, idx) => (
                      <li key={`sh:${idx}`} className={styles.openingListItem}>
                        {fact}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {parsedHandoffs.length > 0 ? (
                <div className={styles.openingGroup}>
                  <h5 className={styles.openingGroupTitle}>{t('wing.section.memoryOpeningHandoff')}</h5>
                  <ul className={styles.openingHandoffList}>
                    {parsedHandoffs.map((item, idx) => (
                      <li key={`ho:${idx}`} className={styles.openingHandoffCard}>
                        {(item.title || item.timestamp) ? (
                          <div className={styles.openingHandoffHead}>
                            {item.title ? (
                              <span className={styles.openingHandoffTitle}>{item.title}</span>
                            ) : null}
                            {item.timestamp ? (
                              <span className={styles.openingHandoffTime}>{item.timestamp}</span>
                            ) : null}
                          </div>
                        ) : null}
                        <p className={styles.openingHandoffSummary}>{item.summary}</p>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {cleanedAway.length > 0 ? (
                <div className={styles.openingGroup}>
                  <h5 className={styles.openingGroupTitle}>{t('wing.section.memoryOpeningAway')}</h5>
                  <div className={styles.openingMarkdown}>
                    <LoungeMarkdown text={cleanedAway} t={t} />
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      )
    }

    return (
      <>
        {renderOpeningBlock()}
        {recalled.length > 0 && (
          <div className={styles.memoryGroup} data-wing-memory-group="recalled">
            <h4 className={styles.subgroupLabel}>{t('wing.section.memoryRecalled')}</h4>
            <ul className={styles.itemList}>
              {recalled.map((item: WingRecalledMemoryItem) => {
                const scope: 'agent' | 'shared' =
                  item.category === 'shared_facts' ? 'shared' : 'agent'
                const textKey = `recalled:${scope}:${item.agentId ?? ''}:${item.itemId}`
                const isForgetting =
                  localForgettingIds.has(item.itemId) || Boolean(forgettingIds?.has(item.itemId))
                const isConfirming =
                  confirmingTarget?.key === textKey &&
                  confirmingTarget.meta.expectedText === item.text &&
                  confirmingTarget.meta.scope === scope &&
                  confirmingTarget.meta.agentId === item.agentId
                const forgetError = forgetErrors?.[item.itemId] ?? localForgetErrors[item.itemId]
                const sourceLabel = t(RECALL_SOURCE_KEYS[item.sourceKind])
                const categoryLabel = resolveCategoryLabel(item.category, t)
                const canForgetRecalled = Boolean(
                  onForgetMemory &&
                    item.categoryExplicit !== false &&
                    item.hasPreviewText !== false &&
                    item.text.trim().length > 0 &&
                    (scope === 'shared' || Boolean(item.agentId)),
                )
                const meta: WingForgetMemoryMeta = {
                  source: 'recalled',
                  ...(item.agentId ? { agentId: item.agentId } : {}),
                  category: item.category,
                  scope,
                  expectedText: item.text,
                }
                return (
                  <li
                    key={textKey}
                    className={styles.memoCard}
                    data-wing-recalled-id={item.itemId}
                  >
                    <ExpandableMemoryText
                      text={item.text}
                      expanded={expandedTextIds.has(textKey)}
                      onToggle={() => handleToggleMemoryText(textKey)}
                    />
                    <div className={styles.memoFooter}>
                      <div
                        className={styles.memoMeta}
                        title={[sourceLabel, categoryLabel, item.sinceDate].filter(Boolean).join(' · ')}
                      >
                        <span className={styles.memoMetaText}>
                          {[sourceLabel, categoryLabel, item.sinceDate].filter(Boolean).join(' · ')}
                        </span>
                      </div>
                      {canForgetRecalled ? (
                        <div className={styles.forgetActions}>
                          {isConfirming ? (
                            <>
                              <button
                                type="button"
                                className={styles.forgetConfirmBtn}
                                disabled={isForgetting}
                                data-wing-forget-confirm={item.itemId}
                                onClick={() => {
                                  if (!confirmingTarget) return
                                  void handleConfirmForgetItem(
                                    confirmingTarget.itemId,
                                    confirmingTarget.key,
                                    confirmingTarget.meta,
                                  )
                                }}
                              >
                                {t('wing.section.memoryForgetConfirmShort')}
                              </button>
                              <button
                                type="button"
                                className={styles.forgetCancelBtn}
                                disabled={isForgetting}
                                data-wing-forget-cancel={item.itemId}
                                onClick={() => setConfirmingTarget(null)}
                              >
                                {t('chat.recall.forgetCancel')}
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className={styles.forgetBtn}
                              disabled={isForgetting}
                              aria-busy={isForgetting ? 'true' : undefined}
                              data-wing-forget-btn={item.itemId}
                              onClick={() => {
                                setLocalForgetErrors(prev => {
                                  if (!(item.itemId in prev)) return prev
                                  const next = { ...prev }
                                  delete next[item.itemId]
                                  return next
                                })
                                setConfirmingTarget({ key: textKey, itemId: item.itemId, meta })
                              }}
                            >
                              {isForgetting
                                ? t('wing.section.memoryForgetting')
                                : t('wing.section.memoryForget')}
                            </button>
                          )}
                        </div>
                      ) : null}
                    </div>
                    {forgetError && (
                      <p
                        className={styles.forgetError}
                        role="alert"
                        data-wing-forget-error={item.itemId}
                      >
                        {forgetError}
                      </p>
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
        )}

        {showSavedGroup && (
          <div className={styles.memoryGroup} data-wing-memory-group="saved">
            <h4 className={styles.subgroupLabel}>{t('wing.section.memorySaved')}</h4>

            {memoryLoading && (
              <div className={styles.inlineNotice} role="status" data-wing-memory-loading="true">
                <span className={styles.inlineNoticeText}>{t('wing.section.memoryLoading')}</span>
              </div>
            )}

            {memoryError && (
              <div
                className={`${styles.inlineNotice} ${styles.inlineNoticeError}`}
                role="alert"
                data-wing-memory-error="true"
              >
                <span className={styles.inlineNoticeText} title={memoryError}>
                  {memoryError}
                </span>
                {onRetryLoadMemory && (
                  <button
                    type="button"
                    className={styles.inlineActionBtn}
                    onClick={onRetryLoadMemory}
                  >
                    {t('chat.error.retry')}
                  </button>
                )}
              </div>
            )}

            {saved.length > 0 && (
              <ul className={styles.itemList}>
                {saved.map((item: WingSavedMemoryItem) => {
                  const scope: 'agent' | 'shared' =
                    item.category === 'shared_facts' ? 'shared' : 'agent'
                  const textKey = `saved:${scope}:${item.agentId ?? ''}:${item.itemId}`
                  const isForgetting =
                    localForgettingIds.has(item.itemId) || Boolean(forgettingIds?.has(item.itemId))
                  const isConfirming =
                    confirmingTarget?.key === textKey &&
                    confirmingTarget.meta.expectedText === item.text &&
                    confirmingTarget.meta.scope === scope &&
                    confirmingTarget.meta.agentId === item.agentId
                  const forgetError = forgetErrors?.[item.itemId] ?? localForgetErrors[item.itemId]
                  const sourceLabel = t(SAVED_SOURCE_KEYS[item.source])
                  const categoryLabel = resolveCategoryLabel(item.category, t)
                  const meta: WingForgetMemoryMeta = {
                    source: 'saved',
                    ...(item.agentId ? { agentId: item.agentId } : {}),
                    category: item.category,
                    scope,
                    expectedText: item.text,
                  }

                  return (
                    <li
                      key={textKey}
                      className={`${styles.memoCard} ${styles.memoCardSaved}`}
                      data-wing-saved-id={item.itemId}
                      data-wing-saved-source={item.source}
                    >
                      <ExpandableMemoryText
                        text={item.text}
                        expanded={expandedTextIds.has(textKey)}
                        onToggle={() => handleToggleMemoryText(textKey)}
                      />
                      <div className={styles.memoFooter}>
                        <div
                          className={styles.memoMeta}
                          title={[sourceLabel, categoryLabel, item.sinceDate].filter(Boolean).join(' · ')}
                        >
                          <span className={styles.memoMetaText}>
                            {[sourceLabel, categoryLabel, item.sinceDate].filter(Boolean).join(' · ')}
                          </span>
                        </div>
                        {onForgetMemory && (
                          <div className={styles.forgetActions}>
                            {isConfirming ? (
                              <>
                                <button
                                  type="button"
                                  className={styles.forgetConfirmBtn}
                                  disabled={isForgetting}
                                  data-wing-forget-confirm={item.itemId}
                                  onClick={() => {
                                    if (!confirmingTarget) return
                                    void handleConfirmForgetItem(
                                      confirmingTarget.itemId,
                                      confirmingTarget.key,
                                      confirmingTarget.meta,
                                    )
                                  }}
                                >
                                  {t('wing.section.memoryForgetConfirmShort')}
                                </button>
                                <button
                                  type="button"
                                  className={styles.forgetCancelBtn}
                                  disabled={isForgetting}
                                  data-wing-forget-cancel={item.itemId}
                                  onClick={() => setConfirmingTarget(null)}
                                >
                                  {t('chat.recall.forgetCancel')}
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                className={styles.forgetBtn}
                                disabled={isForgetting}
                                aria-busy={isForgetting ? 'true' : undefined}
                                data-wing-forget-btn={item.itemId}
                                onClick={() => {
                                  setLocalForgetErrors(prev => {
                                    if (!(item.itemId in prev)) return prev
                                    const next = { ...prev }
                                    delete next[item.itemId]
                                    return next
                                  })
                                  setConfirmingTarget({ key: textKey, itemId: item.itemId, meta })
                                }}
                              >
                                {isForgetting
                                  ? t('wing.section.memoryForgetting')
                                  : t('wing.section.memoryForget')}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                      {forgetError && (
                        <p
                          className={styles.forgetError}
                          role="alert"
                          data-wing-forget-error={item.itemId}
                        >
                          {forgetError}
                        </p>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        )}
      </>
    )
  }

  const renderArtifactsSection = (): ReactNode => {
    const artifacts = data.artifacts ?? []
    if (artifacts.length === 0) return null
    return (
      <ul className={styles.itemList} data-wing-artifacts-list="true">
        {artifacts.map((art: WingArtifactItem) => {
          const badge = formatWingArtifactBadge(art.kind, art.lang)
          const versionTag =
            typeof art.revisionCount === 'number' && art.revisionCount > 1
              ? t('artifact.card.versionBadge', { version: art.revisionCount })
              : null
          const inner = (
            <>
              <span className={styles.rowLead}>
                <span className={styles.artifactBadge} aria-hidden="true">
                  {badge}
                </span>
                <span className={styles.rowTextCol}>
                  <span className={styles.rowPrimary} title={art.title}>
                    {art.title}
                  </span>
                </span>
              </span>
              <span className={styles.statusMeta}>
                {versionTag ? `${versionTag} · ` : ''}
                {t('wing.section.artifactsOpen')}
              </span>
            </>
          )
          return (
            <li key={art.id} className={styles.rowItem} data-wing-artifact-id={art.id}>
              {onOpenArtifact ? (
                <button
                  type="button"
                  className={styles.rowBtn}
                  title={`${art.title} · ${t('wing.section.artifactsOpen')}`}
                  onClick={() => onOpenArtifact(art.id, art)}
                >
                  {inner}
                </button>
              ) : (
                <div className={styles.rowStatic} title={art.title}>
                  {inner}
                </div>
              )}
            </li>
          )
        })}
      </ul>
    )
  }

  const renderFilesSection = (): ReactNode => (
    <ul className={styles.itemList} data-wing-files-list="true">
      {data.files.map((file: WingChangedFileItem) => {
        const statusGlyph =
          file.status === 'added' ? 'A' : file.status === 'deleted' ? 'D' : 'M'
        const statusClass =
          file.status === 'added'
            ? `${styles.fileStatusGlyph} ${styles.fileStatusAdded}`
            : file.status === 'deleted'
              ? `${styles.fileStatusGlyph} ${styles.fileStatusDeleted}`
              : styles.fileStatusGlyph
        const hasLineDelta = file.added > 0 || file.deleted > 0

        const rowInner = (
          <>
            <span className={styles.rowLead}>
              <span className={statusClass} aria-hidden="true">
                {statusGlyph}
              </span>
              <span className={styles.rowTextCol}>
                <span className={styles.rowPrimary} title={file.path}>
                  {file.basename}
                </span>
                {file.directory ? (
                  <span className={styles.rowSecondary} title={file.path}>
                    {file.directory}
                  </span>
                ) : null}
              </span>
            </span>
            {hasLineDelta ? (
              <span className={styles.diffStats}>
                {file.added > 0 ? (
                  <span className={styles.diffAdded}>+{file.added}</span>
                ) : null}
                {file.deleted > 0 ? (
                  <span className={styles.diffDeleted}>-{file.deleted}</span>
                ) : null}
              </span>
            ) : null}
          </>
        )

        return (
          <li key={file.path} className={styles.rowItem} data-wing-file-path={file.path}>
            {onOpenFileDiff ? (
              <button
                type="button"
                className={styles.rowBtn}
                title={`${file.path} · ${t('wing.section.filesOpenDiff')}`}
                aria-label={`${file.basename} · ${t('wing.section.filesOpenDiff')}`}
                onClick={() => onOpenFileDiff(file)}
              >
                {rowInner}
              </button>
            ) : (
              <div className={styles.rowStatic} title={file.path}>
                {rowInner}
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )

  const renderSubagentsSection = (): ReactNode => {
    const queuedLabel = formatQueuedLabel(t)

    return (
      <ul className={styles.itemList} data-wing-subagents-list="true">
        {data.subagents.map((item: WingSubagentSectionItem) => {
          if (item.kind === 'subagent') {
            const dotClass =
              item.status === 'running'
                ? `${styles.statusDot} ${styles.statusDotRunning}`
                : item.status === 'error'
                  ? `${styles.statusDot} ${styles.statusDotError}`
                  : `${styles.statusDot} ${styles.statusDotDone}`
            const statusText =
              item.status === 'running'
                ? t('chat.process.status.running')
                : item.status === 'error'
                  ? t('chat.process.status.error')
                  : t('chat.process.status.done')

            const inner = (
              <>
                <span className={styles.rowLead}>
                  <span className={dotClass} aria-hidden="true" />
                  <span className={styles.rowTextCol}>
                    <span className={styles.rowPrimary} title={item.title}>
                      {item.title}
                    </span>
                  </span>
                </span>
                <span
                  className={
                    item.status === 'error'
                      ? `${styles.statusMeta} ${styles.statusMetaError}`
                      : styles.statusMeta
                  }
                >
                  {statusText}
                </span>
              </>
            )

            const canOpenSubagent =
              Boolean(onOpenSubagent) && item.mode !== 'external' && item.canOpen !== false

            return (
              <li
                key={item.id}
                className={styles.rowItem}
                data-wing-subagent-id={item.sessionId}
                data-wing-subagent-status={item.status}
              >
                {canOpenSubagent && onOpenSubagent ? (
                  <button
                    type="button"
                    className={styles.rowBtn}
                    title={`${item.title} · ${t('wing.section.subagentOpen')}`}
                    aria-label={`${item.title} · ${t('wing.section.subagentOpen')}`}
                    onClick={() =>
                      item.mode
                        ? onOpenSubagent(item.sessionId, item.mode)
                        : onOpenSubagent(item.sessionId)
                    }
                  >
                    {inner}
                  </button>
                ) : (
                  <div className={styles.rowStatic} title={item.title}>
                    {inner}
                  </div>
                )}
              </li>
            )
          }

          if (item.kind === 'team_task') {
            const dotClass =
              item.status === 'in_progress'
                ? `${styles.statusDot} ${styles.statusDotRunning}`
                : item.status === 'completed'
                  ? `${styles.statusDot} ${styles.statusDotDone}`
                  : styles.statusDot
            const statusText =
              item.status === 'in_progress'
                ? t('chat.process.status.running')
                : item.status === 'completed'
                  ? t('chat.process.status.done')
                  : queuedLabel
            return (
              <li
                key={item.id}
                className={styles.rowItem}
                data-wing-team-task-id={item.id}
                data-wing-team-task-status={item.status}
              >
                <div className={styles.rowStatic}>
                  <span className={styles.rowLead}>
                    <span className={dotClass} aria-hidden="true" />
                    <span className={styles.rowTextCol}>
                      <span className={styles.rowPrimary} title={item.subject}>
                        {item.subject}
                      </span>
                      {item.ownerName ? (
                        <span className={styles.rowSecondary}>{item.ownerName}</span>
                      ) : null}
                    </span>
                  </span>
                  <span className={styles.statusMeta}>{statusText}</span>
                </div>
              </li>
            )
          }

          if (item.kind === 'dreaming') {
            const dotClass =
              item.status === 'running'
                ? `${styles.statusDot} ${styles.statusDotRunning}`
                : styles.statusDot
            const progressText =
              typeof item.done === 'number' && typeof item.total === 'number' && item.total > 0
                ? `${item.done}/${item.total}`
                : item.status === 'running'
                  ? t('chat.process.status.running')
                  : queuedLabel

            return (
              <li
                key={item.id}
                className={styles.rowItem}
                data-wing-dreaming-status={item.status}
              >
                <div className={styles.rowStatic}>
                  <span className={styles.rowLead}>
                    <span className={dotClass} aria-hidden="true" />
                    <span className={styles.rowTextCol}>
                      <span className={styles.rowPrimary}>{t('chat.background.dreaming')}</span>
                    </span>
                  </span>
                  <span className={styles.statusMeta}>{progressText}</span>
                </div>
              </li>
            )
          }

          const taskDotClass =
            item.status === 'running'
              ? `${styles.statusDot} ${styles.statusDotTaskRunning}`
              : styles.statusDot
          const taskStatusText =
            item.status === 'running' ? t('chat.process.status.running') : queuedLabel
          const displayLabel = formatBackgroundTaskLabel(
            { kind: item.taskKind, label: item.label },
            t,
          )

          return (
            <li
              key={item.id}
              className={styles.rowItem}
              data-wing-bg-task-id={item.id}
              data-wing-bg-task-status={item.status}
            >
              <div className={styles.rowStatic}>
                <span className={styles.rowLead}>
                  <span className={taskDotClass} aria-hidden="true" />
                  <span className={styles.rowTextCol}>
                    <span className={styles.rowPrimary} title={displayLabel}>
                      {displayLabel}
                    </span>
                  </span>
                </span>
                <span className={styles.statusMeta}>{taskStatusText}</span>
              </div>
            </li>
          )
        })}
      </ul>
    )
  }

  const renderMediaSection = (): ReactNode => (
    <ul className={styles.itemList} data-wing-media-list="true">
      {data.media.map((item: WingMediaAttachmentItem) => {
        const sizeLabel = formatByteSize(item.sizeBytes)
        const secondaryLabel = item.language ?? item.mimeType
        const leadVisual =
          item.mediaKind === 'image' && item.thumbnailUrl ? (
            <img
              src={item.thumbnailUrl}
              alt=""
              className={styles.mediaThumb}
              loading="lazy"
            />
          ) : (
            <span className={styles.mediaIconChip} aria-hidden="true">
              {item.mediaKind === 'image'
                ? IMAGE_ICON
                : item.mediaKind === 'code'
                  ? CODE_ICON
                  : FILE_ICON}
            </span>
          )

        const inner = (
          <>
            <span className={styles.rowLead}>
              {leadVisual}
              <span className={styles.rowTextCol}>
                <span className={styles.rowPrimary} title={item.path ?? item.name}>
                  {item.name}
                </span>
                {secondaryLabel ? (
                  <span className={styles.rowSecondary}>{secondaryLabel}</span>
                ) : null}
              </span>
            </span>
            {sizeLabel ? <span className={styles.statusMeta}>{sizeLabel}</span> : null}
          </>
        )

        return (
          <li
            key={item.id}
            className={styles.rowItem}
            data-wing-media-id={item.id}
            data-wing-media-kind={item.mediaKind}
          >
            {onOpenMedia && (canOpenMedia ? canOpenMedia(item) : true) ? (
              <button
                type="button"
                className={styles.rowBtn}
                title={`${item.path ?? item.name} · ${t('wing.section.mediaOpen')}`}
                onClick={() => onOpenMedia(item)}
              >
                {inner}
              </button>
            ) : (
              <div className={styles.rowStatic} title={item.path ?? item.name}>
                {inner}
              </div>
            )}
          </li>
        )
      })}
      {(data.collapsedMediaScreenshotCount ?? 0) > 0 ? (
        <li className={styles.mediaMutedNote} data-wing-media-screenshots-note="true">
          {t('wing.section.mediaScreenshotsHidden', {
            count: data.collapsedMediaScreenshotCount,
          })}
        </li>
      ) : null}
    </ul>
  )

  const renderSkillsSection = (): ReactNode => {
    const { handoff, skills } = data.skills
    return (
      <>
        {handoff && (
          <div
            className={styles.handoffCard}
            data-wing-handoff-from={handoff.fromSessionId}
            data-wing-handoff-source={handoff.source}
          >
            <div className={styles.handoffHeader}>
              <span className={styles.handoffLabel}>{t('wing.section.handoffSource')}</span>
            </div>
            {(handoff.note || handoff.summary) && (
              <p className={styles.handoffSummary} title={handoff.note ?? handoff.summary}>
                {handoff.note ?? handoff.summary}
              </p>
            )}
            {onJumpToHandoffSource && (
              <button
                type="button"
                className={styles.handoffJumpBtn}
                data-wing-handoff-jump="true"
                onClick={() => onJumpToHandoffSource(handoff.fromSessionId)}
              >
                {ARROW_UP_LEFT_ICON}
                <span>{t('wing.section.handoffJump')}</span>
              </button>
            )}
          </div>
        )}

        {skills.length > 0 && (
          <ul className={styles.itemList} data-wing-skills-list="true">
            {skills.map(skill => (
              <li
                key={skill.id}
                className={styles.rowItem}
                data-wing-skill-name={skill.name}
                data-wing-skill-source={skill.source}
              >
                <div className={styles.rowStatic}>
                  <span className={styles.rowLead}>
                    {SKILL_ICON}
                    <span className={styles.rowTextCol}>
                      <span
                        className={`${styles.rowPrimary} ${styles.rowMono}`}
                        title={skill.name}
                      >
                        {skill.name}
                      </span>
                      {skill.description ? (
                        <span className={styles.rowSecondary} title={skill.description}>
                          {skill.description}
                        </span>
                      ) : null}
                    </span>
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </>
    )
  }

  const renderSectionBody = (sectionId: WingSectionId): ReactNode => {
    switch (sectionId) {
      case 'memory':
        return renderMemorySection()
      case 'artifacts':
        return renderArtifactsSection()
      case 'files':
        return renderFilesSection()
      case 'subagents':
        return renderSubagentsSection()
      case 'media':
        return renderMediaSection()
      case 'skills':
        return renderSkillsSection()
    }
  }

  const modeButtonLabel =
    presentationMode === 'docked-wing' ? t('wing.collapseFloat') : t('wing.expandDock')

  const hasSideQuestion =
    sideQuestionSlot !== undefined && sideQuestionSlot !== null && sideQuestionSlot !== false

  return (
    <aside
      className={className ? `${styles.root} ${className}` : styles.root}
      aria-label={t('wing.title')}
      data-apsis-conversation-wing="true"
      data-presentation-mode={presentationMode}
      data-visible-section-count={visibleSections.length}
    >
      {showStandaloneHeader ? (
        <header className={styles.header}>
          <h3 className={styles.title}>{t('wing.title')}</h3>
          <div className={styles.headerActions}>
            {onOpenTools && (
              <button
                type="button"
                className={styles.headerBtn}
                title={t('wing.openTools')}
                aria-label={t('wing.openTools')}
                data-wing-action="open-tools"
                onClick={onOpenTools}
              >
                {PLUS_ICON}
              </button>
            )}
            {onTogglePresentationMode && (
              <button
                type="button"
                className={styles.headerBtn}
                title={modeButtonLabel}
                aria-label={modeButtonLabel}
                aria-pressed={presentationMode === 'docked-wing'}
                data-wing-action="toggle-mode"
                onClick={onTogglePresentationMode}
              >
                {presentationMode === 'docked-wing' ? COLLAPSE_FLOAT_ICON : EXPAND_DOCK_ICON}
              </button>
            )}
            {onClose && (
              <button
                type="button"
                className={styles.headerBtn}
                title={t('wing.close')}
                aria-label={t('wing.close')}
                data-wing-action="close"
                onClick={onClose}
              >
                {CLOSE_ICON}
              </button>
            )}
          </div>
        </header>
      ) : null}

      <div className={styles.body}>
        {visibleSections.length === 0 ? (
          memoryLoading || openingLoading || memoryError || openingError ? (
            <>
              {memoryLoading && (
                <div className={styles.inlineNotice} role="status" data-wing-memory-loading="true">
                  <span className={styles.inlineNoticeText}>{t('wing.section.memoryLoading')}</span>
                </div>
              )}
              {openingLoading && (
                <div className={styles.inlineNotice} role="status" data-wing-opening-loading="true">
                  <span className={styles.inlineNoticeText}>
                    {t('wing.section.memoryOpeningLoading')}
                  </span>
                </div>
              )}
              {memoryError && (
                <div
                  className={`${styles.inlineNotice} ${styles.inlineNoticeError}`}
                  role="alert"
                  data-wing-memory-error="true"
                >
                  <span className={styles.inlineNoticeText} title={memoryError}>
                    {memoryError}
                  </span>
                  {onRetryLoadMemory && (
                    <button
                      type="button"
                      className={styles.inlineActionBtn}
                      onClick={onRetryLoadMemory}
                    >
                      {t('chat.error.retry')}
                    </button>
                  )}
                </div>
              )}
              {openingError && (
                <div
                  className={`${styles.inlineNotice} ${styles.inlineNoticeError}`}
                  role="alert"
                  data-wing-opening-error="true"
                >
                  <span className={styles.inlineNoticeText} title={openingError}>
                    {t('wing.section.memoryOpeningError')}
                  </span>
                  {onRetryOpeningMemory && (
                    <button
                      type="button"
                      className={styles.inlineActionBtn}
                      onClick={onRetryOpeningMemory}
                    >
                      {t('wing.section.memoryOpeningRetry')}
                    </button>
                  )}
                </div>
              )}
            </>
          ) : (
            <p className={styles.emptyState} data-apsis-wing-empty="true">
              {t('wing.emptyAll')}
            </p>
          )
        ) : (
          <>
            {openingLoading && !hasMemorySection && (
              <div className={styles.inlineNotice} role="status" data-wing-opening-loading="true">
                <span className={styles.inlineNoticeText}>
                  {t('wing.section.memoryOpeningLoading')}
                </span>
              </div>
            )}
            {memoryError && !hasMemorySection && (
              <div
                className={`${styles.inlineNotice} ${styles.inlineNoticeError}`}
                role="alert"
                data-wing-memory-error="true"
              >
                <span className={styles.inlineNoticeText} title={memoryError}>
                  {memoryError}
                </span>
                {onRetryLoadMemory && (
                  <button
                    type="button"
                    className={styles.inlineActionBtn}
                    onClick={onRetryLoadMemory}
                  >
                    {t('chat.error.retry')}
                  </button>
                )}
              </div>
            )}
            {openingError && !hasMemorySection && (
              <div
                className={`${styles.inlineNotice} ${styles.inlineNoticeError}`}
                role="alert"
                data-wing-opening-error="true"
              >
                <span className={styles.inlineNoticeText} title={openingError}>
                  {t('wing.section.memoryOpeningError')}
                </span>
                {onRetryOpeningMemory && (
                  <button
                    type="button"
                    className={styles.inlineActionBtn}
                    onClick={onRetryOpeningMemory}
                  >
                    {t('wing.section.memoryOpeningRetry')}
                  </button>
                )}
              </div>
            )}
            {visibleSections.map((section: WingVisibleSection) => {
              const expanded = isSectionExpanded(section.id)
              const headerId = `${idPrefix}-wing-hdr-${section.id}`
              const panelId = `${idPrefix}-wing-panel-${section.id}`
              const titleText = t(section.titleKey)

              return (
                <section
                  key={section.id}
                  className={styles.section}
                  data-wing-section={section.id}
                  data-expanded={expanded ? 'true' : 'false'}
                >
                  <div className={styles.sectionHeaderRow}>
                    <button
                      type="button"
                      id={headerId}
                      className={styles.sectionHeader}
                      aria-expanded={expanded}
                      aria-controls={panelId}
                      onClick={() => handleToggleSection(section.id)}
                    >
                      <span className={styles.sectionHeaderLead}>
                        {CHEVRON_RIGHT_ICON}
                        <span className={styles.sectionTitle}>{titleText}</span>
                      </span>
                      {section.showCountBadge ? (
                        <span
                          className={styles.countBadge}
                          data-wing-badge-count={section.count}
                          aria-hidden="true"
                        >
                          {section.count}
                        </span>
                      ) : null}
                    </button>
                    {section.id === 'memory' && onOpenPartnerMemory && (
                      <button
                        type="button"
                        className={styles.sectionManageBtn}
                        title={t('wing.section.memoryManageTitle')}
                        data-wing-action="manage-memory"
                        onClick={onOpenPartnerMemory}
                      >
                        {t('wing.section.memoryManage')}
                      </button>
                    )}
                  </div>

                  {expanded && (
                    <div
                      id={panelId}
                      role="region"
                      aria-labelledby={headerId}
                      className={styles.sectionPanel}
                      data-wing-panel={section.id}
                    >
                      {renderSectionBody(section.id)}
                    </div>
                  )}
                </section>
              )
            })}
          </>
        )}

        {hasSideQuestion && (
          <div className={styles.sideQuestionSlot} data-apsis-wing-btw-slot="true">
            {sideQuestionSlot}
          </div>
        )}
      </div>
    </aside>
  )
})
