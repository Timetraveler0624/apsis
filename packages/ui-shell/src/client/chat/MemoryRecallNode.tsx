import { memo, type ReactNode, type TransitionEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../i18n.js'
import { useEffectiveMotionLevel } from '../motion/index.js'
import {
  resolveSessionMemoryView,
  type ApsisMemoryClientLike,
  type ApsisStoreHooks,
} from './apsis-stores.js'
import {
  clearForgottenMemoryStoreForTest,
  lookupForgottenMemory,
  recordForgottenMemory,
  useForgottenMemoryVersion,
  type ForgottenMemoryStatus,
} from './forgotten-memory-store.js'
import {
  extractRecallPreviewsFromContent,
  parseMemoryRecallSource,
  type ParsedMemoryCategory,
  type ParsedMemoryRecall,
  type ParsedMemoryRecallItem,
  type ParsedMemorySourceKind,
} from './process-model.js'
import {
  ApsisTriggerWakeDivider,
  isStatelessTriggerAnchorSource,
  parseApsisTriggerWakeSource,
} from './TriggerWakeNode.js'
import styles from './MemoryRecallNode.module.css'

const MAX_FALLBACK_TEXT_CHARS = 20_000
const MAX_CATALOG_ENTRIES = 200
const DISCLOSURE_UNMOUNT_MS = 280

function inertProp(active: boolean): { readonly inert?: boolean } {
  return active ? { inert: true } : {}
}

function isMotionReducedNow(motionOff: boolean): boolean {
  if (motionOff) return true
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

function useSmoothDisclosure(open: boolean): {
  readonly mounted: boolean
  readonly expanded: boolean
  readonly handleTransitionEnd: (event: TransitionEvent<HTMLDivElement>) => void
} {
  const motionLevel = useEffectiveMotionLevel()
  const motionOff = motionLevel === 'off'
  const [mounted, setMounted] = useState(open)
  const [expanded, setExpanded] = useState(open)

  useEffect(() => {
    const reduced = isMotionReducedNow(motionOff)
    if (open) {
      setMounted(true)
      if (reduced || typeof requestAnimationFrame !== 'function') {
        setExpanded(true)
        return
      }
      let raf2 = 0
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          setExpanded(true)
        })
      })
      return () => {
        cancelAnimationFrame(raf1)
        if (raf2) cancelAnimationFrame(raf2)
      }
    }

    setExpanded(false)
    if (reduced) {
      setMounted(false)
      return
    }
    const timer = setTimeout(() => {
      setMounted(false)
    }, DISCLOSURE_UNMOUNT_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [open, motionOff])

  const handleTransitionEnd = useCallback(
    (event: TransitionEvent<HTMLDivElement>) => {
      if (event.target === event.currentTarget && event.propertyName === 'grid-template-rows' && !open) {
        setMounted(false)
      }
    },
    [open],
  )

  return { mounted, expanded, handleTransitionEnd }
}

const KNOWN_CONTEXT_LABELS: Readonly<Record<string, { readonly zh: string; readonly en: string }>> = {
  'runtime-context': { zh: '运行环境', en: 'Runtime context' },
  'working-directory:current': { zh: '当前工作目录', en: 'Working directory' },
  'working-directory': { zh: '工作目录', en: 'Working directory' },
  'sandbox:policy': { zh: '沙箱策略', en: 'Sandbox policy' },
  'approval:policy': { zh: '审批策略', en: 'Approval policy' },
  'harness:source': { zh: '运行核心来源', en: 'Harness source' },
  'app:web-surface': { zh: '界面宿主', en: 'Web surface' },
  'time-context': { zh: '时间上下文', en: 'Time context' },
  'agent-instructions': { zh: '指令配置', en: 'Agent instructions' },
  'workspace-instructions': { zh: '工作区说明', en: 'Workspace instructions' },
  'session-instructions': { zh: '会话规则', en: 'Session instructions' },
  'file-reference': { zh: '引用文件', en: 'File reference' },
  'session-reference': { zh: '引用会话', en: 'Session reference' },
  'tmux-context': { zh: '终端会话上下文', en: 'Terminal session context' },
  'harness-dev-context': { zh: '开发环境上下文', en: 'Dev environment context' },
  'environment-snapshot': { zh: '环境快照', en: 'Environment snapshot' },
  'skill-catalog': { zh: '技能目录', en: 'Skill catalog' },
  'skills-catalog': { zh: '技能目录', en: 'Skill catalog' },
  'mcp-catalog': { zh: 'MCP 工具目录', en: 'MCP catalog' },
  'memory-context': { zh: '记忆上下文', en: 'Memory context' },
  'tool-catalog': { zh: '工具目录', en: 'Tool catalog' },
  'tool-registry': { zh: '工具列表更新', en: 'Tool registry update' },
  'subagent-settled': { zh: '子任务已完成', en: 'Subagent finished' },
  'tool-jobs': { zh: '后台任务通知', en: 'Background job notice' },
  'apsis:task-handoff': { zh: '交接至任务模式', en: 'Task mode handoff' },
  'apsis:memory-recall': { zh: '长期记忆召回', en: 'Memory recall' },
  'model-selection': { zh: '模型切换', en: 'Model selection' },
  'plan-mode': { zh: '规划模式', en: 'Plan mode' },
  'user-approval': { zh: '用户审批结果', en: 'User approval' },
  'repeat-tool-reminder': { zh: '重复调用提醒', en: 'Repeated tool reminder' },
  'ptc-mode': { zh: '代码执行环境', en: 'Code execution mode' },
  'tool-goal': { zh: '目标进度', en: 'Goal status' },
  goal: { zh: '目标状态', en: 'Goal status' },
  'cordis-host-runner': { zh: '宿主运行器', en: 'Host runner' },
  'team-message': { zh: '团队消息', en: 'Team message' },
  'agent-message': { zh: '伙伴消息', en: 'Agent message' },
  schedule: { zh: '定时日程', en: 'Schedule' },
  webhook: { zh: '外部事件通知', en: 'Webhook event' },
  'dsh-session-title-llm': { zh: '会话标题生成', en: 'Session title' },
  'action-cards': { zh: '交互卡片状态', en: 'Action cards' },
  'timeline-priority': { zh: '时间线优先级', en: 'Timeline priority' },
  'hooks-codex': { zh: '工作流钩子', en: 'Workflow hook' },
  'hooks-claude-code': { zh: '工作流钩子', en: 'Workflow hook' },
  'subagent:identity': { zh: '子智能体身份', en: 'Subagent identity' },
  'subagent:delegation': { zh: '子任务委派规则', en: 'Subagent delegation' },
  'timeline:maintenance': { zh: '时间线维护', en: 'Timeline maintenance' },
  'timeline:state': { zh: '时间线状态', en: 'Timeline state' },
  'system-context': { zh: '系统上下文', en: 'System context' },
  'git-context': { zh: '仓库上下文', en: 'Repository context' },
  'project-context': { zh: '项目上下文', en: 'Project context' },
  'workspace-context': { zh: '工作区上下文', en: 'Workspace context' },
}

function humanizeContextLabel(raw: string, isEn: boolean): string {
  const normalized = raw.trim().toLowerCase()
  const known = KNOWN_CONTEXT_LABELS[normalized]
  if (known) return isEn ? known.en : known.zh
  if (/^tool:[^:]+:depth$/i.test(normalized)) {
    return isEn ? 'Tool call depth' : '工具调用深度'
  }
  return raw
}

function humanizeContextNoticeSummary(raw: string | null, isEn: boolean): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed || isEn) return trimmed || null
  const subagentMatch = /^Background subagent\s+(.+?)\s+finished\.?/i.exec(trimmed)
  if (subagentMatch) {
    return `后台子任务 ${subagentMatch[1]!.trim()} 已完成`
  }
  const handoffMatch = /^Task handoff from\s+(.+)$/i.exec(trimmed)
  if (handoffMatch) {
    return `来自 ${handoffMatch[1]!.trim()} 的任务交接`
  }
  if (/switched this session to plan mode/i.test(trimmed)) {
    return '已切换至规划模式'
  }
  if (/exited plan mode/i.test(trimmed)) {
    return '已退出规划模式'
  }
  return trimmed
}

function computeToolRegistrySummary(
  sourceRec: Record<string, unknown> | null,
  catalogCount: number | null,
  isEn: boolean,
): string | null {
  if (!sourceRec) return null
  const addedRaw = sourceRec.added
  const removedRaw = sourceRec.removed
  const added = Array.isArray(addedRaw)
    ? addedRaw.length
    : typeof addedRaw === 'number' && Number.isFinite(addedRaw)
      ? addedRaw
      : 0
  const removed = Array.isArray(removedRaw)
    ? removedRaw.length
    : typeof removedRaw === 'number' && Number.isFinite(removedRaw)
      ? removedRaw
      : 0
  if (added > 0 || removed > 0) {
    const parts: string[] = []
    if (added > 0) parts.push(`+${added}`)
    if (removed > 0) parts.push(`-${removed}`)
    return parts.join(' / ')
  }
  if (typeof catalogCount === 'number' && catalogCount > 0) {
    return isEn ? `${catalogCount} tools` : `${catalogCount} 项工具`
  }
  return null
}

type RecallForgetOutcomeStatus = ForgottenMemoryStatus

function buildRecallItemStateKey(
  agentId: string,
  category: ParsedMemoryCategory,
  itemId: string,
  preview?: string,
): string {
  const scope = category === 'shared_facts' ? 'shared' : 'agent'
  return `${agentId}::${scope}::${category}::${itemId}::${(preview ?? '').trim()}`
}

export function clearForgottenRecallUiCacheForTest(): void {
  clearForgottenMemoryStoreForTest()
}

function isForgetTextMismatchError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const rec = err as { readonly code?: unknown; readonly message?: unknown }
  if (rec.code === 'APSIS_MEMORY_FORGET_TEXT_MISMATCH') return true
  if (typeof rec.message === 'string' && rec.message.includes('APSIS_MEMORY_FORGET_TEXT_MISMATCH')) {
    return true
  }
  return false
}

const SOURCE_KIND_KEYS: Readonly<Record<ParsedMemorySourceKind, ApsisShellLocaleKey>> = {
  session: 'chat.recall.source.session',
  import: 'chat.recall.source.import',
  manual: 'chat.recall.source.manual',
  solo: 'chat.recall.source.solo',
}

const CATEGORY_KEYS: Readonly<Record<ParsedMemoryCategory, ApsisShellLocaleKey>> = {
  shared_facts: 'chat.recall.category.shared_facts',
  facts_and_prefs: 'chat.recall.category.facts_and_prefs',
  experiences: 'chat.recall.category.experiences',
  observations: 'chat.recall.category.observations',
  passersby: 'chat.recall.category.passersby',
  journal: 'chat.recall.category.journal',
}

const MEMORY_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.leadIcon}
    aria-hidden="true"
  >
    <circle cx="8" cy="8" r="5.25" />
    <circle cx="8" cy="8" r="1.5" fill="currentColor" stroke="none" />
  </svg>
)

const CONTEXT_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.leadIcon}
    aria-hidden="true"
  >
    <rect x="2.75" y="3.25" width="10.5" height="9.5" rx="1.75" />
    <path d="M5.5 6.5h5M5.5 9.25h3.5" />
  </svg>
)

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

// ---------------------------------------------------------------------------
// 1. Pure Presentational Component: ApsisMemoryRecallCard (Showcase-reusable)
// ---------------------------------------------------------------------------

export interface ApsisMemoryRecallCardProps {
  readonly recall: ParsedMemoryRecall
  /** Optional per-itemId text previews (extracted via `extractRecallPreviewsFromContent`). */
  readonly previews?: ReadonlyMap<string, string>
  /**
   * Optional per-item forget handler (enables inline 2-click confirm forget per recalled row).
   * Receives both the parsed item provenance and the exact visible `expectedText` preview so
   * the backend rejects stale deletes if the item was edited in place (`M3 P1-02`).
   */
  readonly onForgetItem?: (
    item: ParsedMemoryRecallItem,
    expectedText: string,
  ) => Promise<unknown> | void
  readonly defaultOpen?: boolean
  readonly t?: ShellTranslate
  readonly className?: string
}

export const ApsisMemoryRecallCard = memo(function ApsisMemoryRecallCard({
  recall,
  previews,
  onForgetItem,
  defaultOpen = false,
  t: providedT,
  className,
}: ApsisMemoryRecallCardProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const forgottenStoreVersion = useForgottenMemoryVersion()
  const [open, setOpen] = useState(defaultOpen)
  const disclosure = useSmoothDisclosure(open)
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null)
  const [forgettingKeys, setForgettingKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [forgetErrors, setForgetErrors] = useState<Readonly<Record<string, string>>>({})
  const isMountedRef = useRef(true)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const panelId = useId()

  useEffect(() => {
    if (!open && typeof document !== 'undefined') {
      const active = document.activeElement
      if (active && panelRef.current?.contains(active)) {
        triggerRef.current?.focus()
      }
    }
  }, [open])

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  // Reset pending inline confirmation when card items/scope change (`P2-03`).
  const recallItemsKey = useMemo(
    () =>
      `${recall.agentId}:${recall.items
        .map(i => `${i.category}:${i.itemId}:${(previews?.get(i.itemId) ?? '').trim()}`)
        .join('|')}`,
    [recall.agentId, recall.items, previews],
  )
  useEffect(() => {
    setConfirmingKey(null)
  }, [open, recallItemsKey])

  const handleConfirmForget = useCallback(
    async (item: ParsedMemoryRecallItem, expectedText: string, itemKey: string): Promise<void> => {
      if (!onForgetItem) return
      setConfirmingKey(prev => (prev === itemKey ? null : prev))
      setForgettingKeys(prev => {
        if (prev.has(itemKey)) return prev
        const next = new Set(prev)
        next.add(itemKey)
        return next
      })
      setForgetErrors(prev => {
        if (!Object.prototype.hasOwnProperty.call(prev, itemKey)) return prev
        const next = { ...prev }
        delete next[itemKey]
        return next
      })
      try {
        const result = await onForgetItem(item, expectedText)
        const outcome: RecallForgetOutcomeStatus =
          result &&
          typeof result === 'object' &&
          'found' in result &&
          (result as { readonly found?: unknown }).found === false
            ? 'not_found'
            : 'forgotten'
        recordForgottenMemory({
          agentId: recall.agentId,
          category: item.category,
          itemId: item.itemId,
          status: outcome,
          text: expectedText,
        })
      } catch (err) {
        if (!isMountedRef.current) return
        const msg = isForgetTextMismatchError(err)
          ? t('chat.recall.forgetTextMismatch')
          : err instanceof Error && err.message.trim().length > 0
            ? err.message.trim()
            : t('chat.recall.forgetError')
        setForgetErrors(prev => ({ ...prev, [itemKey]: msg }))
      } finally {
        if (isMountedRef.current) {
          setForgettingKeys(prev => {
            if (!prev.has(itemKey)) return prev
            const next = new Set(prev)
            next.delete(itemKey)
            return next
          })
        }
      }
    },
    [onForgetItem, recall.agentId, t],
  )

  const resolveItemForgetStatus = (
    item: ParsedMemoryRecallItem,
  ): RecallForgetOutcomeStatus | undefined => {
    void forgottenStoreVersion
    return lookupForgottenMemory({
      agentId: recall.agentId,
      category: item.category,
      itemId: item.itemId,
      text: previews?.get(item.itemId),
    })
  }

  const activeItemCount =
    recall.items.length > 0
      ? recall.items.filter(item => resolveItemForgetStatus(item) === undefined).length
      : recall.totalCount
  const allItemsForgotten =
    !recall.timedOut && recall.items.length > 0 && activeItemCount === 0

  const headerText = recall.timedOut
    ? t('chat.recall.timeout')
    : allItemsForgotten
      ? t('chat.recall.allForgotten')
      : activeItemCount === 1
        ? t('chat.recall.headerSingle')
        : t('chat.recall.header', { count: activeItemCount })

  const hasDetails =
    recall.items.length > 0 || recall.itemIds.length > 0 || recall.references.length > 0

  const toggleLabel = open ? t('chat.recall.toggle.collapse') : t('chat.recall.toggle.expand')

  return (
    <div
      className={className ? `${styles.root} ${className}` : styles.root}
      data-apsis-memory-recall="true"
      data-open={open ? 'true' : 'false'}
      data-timed-out={recall.timedOut ? 'true' : 'false'}
      data-recall-count={activeItemCount}
    >
      <button
        ref={triggerRef}
        type="button"
        className={styles.headerBtn}
        disabled={!hasDetails}
        aria-expanded={hasDetails ? open : undefined}
        aria-controls={hasDetails && open ? panelId : undefined}
        aria-label={hasDetails ? `${headerText} · ${toggleLabel}` : headerText}
        onClick={() => {
          if (hasDetails) setOpen(v => !v)
        }}
      >
        {MEMORY_ICON}
        <span
          className={
            recall.timedOut ? `${styles.headerTitle} ${styles.headerTitleWarn}` : styles.headerTitle
          }
        >
          {headerText}
        </span>
        {recall.omittedMessages > 0 && (
          <span className={styles.metaHint}>
            · {t('chat.recall.omitted', { count: recall.omittedMessages })}
          </span>
        )}
        {recall.truncated && (
          <span className={`${styles.metaHint} ${styles.truncatedBadge}`}>
            · {t('chat.recall.truncated')}
          </span>
        )}
        {hasDetails ? CHEVRON_RIGHT_ICON : null}
      </button>

      {disclosure.mounted && hasDetails && (
        <div
          ref={panelRef}
          className={styles.collapseGrid}
          data-expanded={disclosure.expanded ? 'true' : 'false'}
          aria-hidden={!open || undefined}
          {...inertProp(!open)}
          onTransitionEnd={disclosure.handleTransitionEnd}
        >
          <div className={styles.collapseInner}>
            <div id={panelId} className={styles.body} data-context-injection-body="">
          {recall.items.length > 0 ? (
            <ul className={styles.itemList}>
              {recall.items.map(item => {
                const preview = previews?.get(item.itemId)
                const itemKey = buildRecallItemStateKey(
                  recall.agentId,
                  item.category,
                  item.itemId,
                  preview,
                )
                const forgetStatus = resolveItemForgetStatus(item)
                const isForgetting = forgettingKeys.has(itemKey)
                const isConfirming = confirmingKey === itemKey
                const forgetError = forgetErrors[itemKey]
                // Destructive forget requires complete provenance (`agentId`, explicit valid `category`,
                // and visible `preview` text for optimistic backend text verification: `P1-02`, `P2-02`).
                const itemCanForget = Boolean(
                  onForgetItem &&
                    !recall.timedOut &&
                    recall.agentId.length > 0 &&
                    item.categoryExplicit !== false &&
                    item.category !== 'journal' && !item.itemId.startsWith('j_') &&
                    preview &&
                    preview.trim().length > 0,
                )
                if (forgetStatus) {
                  return (
                    <li
                      key={itemKey}
                      className={`${styles.itemRow} ${styles.forgottenRow}`}
                      data-recall-item-id={item.itemId}
                      data-recall-item-forgotten={forgetStatus === 'forgotten' ? 'true' : undefined}
                      data-recall-item-not-found={forgetStatus === 'not_found' ? 'true' : undefined}
                    >
                      <p className={styles.forgottenText}>
                        {forgetStatus === 'not_found'
                          ? t('chat.recall.forgetNotFound')
                          : t('chat.recall.forgotten')}
                      </p>
                    </li>
                  )
                }
                return (
                  <li key={itemKey} className={styles.itemRow} data-recall-item-id={item.itemId}>
                    <div className={styles.itemMeta}>
                      <div className={styles.itemMetaTags}>
                        <span className={styles.badge}>{t(SOURCE_KIND_KEYS[item.sourceKind])}</span>
                        <span className={styles.categoryBadge}>{t(CATEGORY_KEYS[item.category])}</span>
                        {item.sinceDate ? (
                          <span className={styles.dateText}>
                            {t('chat.recall.sinceDate', { date: item.sinceDate })}
                          </span>
                        ) : null}
                      </div>
                      {item.category === 'journal' && (
                        <span className={styles.dateText}>{t('chat.recall.journalReadOnly')}</span>
                      )}
                      {itemCanForget ? (
                        <div className={styles.itemActions}>
                          {isConfirming ? (
                            <>
                              <button
                                type="button"
                                className={styles.forgetConfirmBtn}
                                disabled={isForgetting}
                                data-recall-forget-confirm={item.itemId}
                                onClick={() => {
                                  void handleConfirmForget(item, preview!, itemKey)
                                }}
                              >
                                {t('chat.recall.forgetConfirm')}
                              </button>
                              <button
                                type="button"
                                className={styles.forgetCancelBtn}
                                disabled={isForgetting}
                                data-recall-forget-cancel={item.itemId}
                                onClick={() => {
                                  setConfirmingKey(null)
                                }}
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
                              data-recall-forget-btn={item.itemId}
                              onClick={() => {
                                setForgetErrors(prev => {
                                  if (!Object.prototype.hasOwnProperty.call(prev, itemKey)) {
                                    return prev
                                  }
                                  const next = { ...prev }
                                  delete next[itemKey]
                                  return next
                                })
                                setConfirmingKey(itemKey)
                              }}
                            >
                              {isForgetting
                                ? t('chat.recall.forgetting')
                                : t('chat.recall.forget')}
                            </button>
                          )}
                        </div>
                      ) : null}
                    </div>
                    {preview ? <p className={styles.previewText}>{preview}</p> : null}
                    {forgetError ? (
                      <p
                        className={styles.forgetError}
                        role="alert"
                        data-recall-forget-error={item.itemId}
                      >
                        {forgetError}
                      </p>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          ) : recall.itemIds.length > 0 ? (
            <div className={styles.idChips}>
              {recall.itemIds.map(id => (
                <span key={id} className={styles.idChip}>
                  {id}
                </span>
              ))}
            </div>
          ) : null}

          {recall.items.length === 0 && recall.itemIds.length === 0 && recall.references.length > 0 && (
            <ul className={`${styles.refList} ${styles.refListSolo}`}>
              {recall.references.map((ref, idx) => (
                <li key={`${ref.label}-${String(idx)}`} className={styles.refRow}>
                  <span className={styles.refLabel}>{ref.label}</span>
                  <span>{t('chat.recall.retained', { count: ref.retainedMessages })}</span>
                  {ref.omittedMessages > 0 ? (
                    <span>{t('chat.recall.omitted', { count: ref.omittedMessages })}</span>
                  ) : null}
                  {ref.truncated ? (
                    <span className={styles.truncatedBadge}>{t('chat.recall.truncated')}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
})

// ---------------------------------------------------------------------------
// 2. Neutral Non-Recall Fallback Disclosure (preserves all DSH context forms)
// ---------------------------------------------------------------------------

export interface GenericContextReferenceLike {
  readonly label?: string
  readonly retainedMessages?: number
  readonly omittedMessages?: number
  readonly truncated?: boolean
}

export interface GenericContextContentBlockLike {
  readonly type?: string
  readonly text?: string
  readonly toolName?: string
  readonly name?: string
  readonly [key: string]: unknown
}

export interface GenericContextNodeDataLike {
  readonly time?: number
  readonly content?: readonly GenericContextContentBlockLike[]
  readonly text?: string
  readonly source?: unknown
  readonly producer?: { readonly role?: string; readonly label?: string | null }
  readonly form?: string | null
}

type FallbackContextForm = 'instructions' | 'catalog' | 'snapshot' | 'notice' | 'relay' | 'recall'

interface ParsedInstructionChange {
  readonly action: 'set' | 'replace' | 'remove'
  readonly path: string
  readonly digest?: string
}

interface ParsedCatalogEntry {
  readonly name: string
  readonly description: string
}

interface ParsedSnapshotSection {
  readonly name: string
  readonly text: string
}

type ParsedContentRun =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'tool'; readonly action: '+' | '-'; readonly toolName: string }
  | { readonly kind: 'unknown'; readonly block: unknown }

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function isEnglishTranslator(t: ShellTranslate): boolean {
  return t('chat.memory.label') === 'Memory'
}

function boundFallbackText(text: string, isEn: boolean): string {
  if (text.length <= MAX_FALLBACK_TEXT_CHARS) return text
  const suffix = isEn
    ? `… (${text.length} chars total)`
    : `…（共 ${text.length} 字符）`
  return `${text.slice(0, MAX_FALLBACK_TEXT_CHARS)}\n${suffix}`
}

function stringifyBoundedValue(value: unknown, isEn: boolean): string {
  let raw: string
  if (typeof value === 'string') {
    raw = value
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    raw = String(value)
  } else {
    try {
      raw = JSON.stringify(value) ?? String(value)
    } catch {
      raw = String(value)
    }
  }
  return boundFallbackText(raw, isEn)
}

function parseInstructionChanges(source: unknown): readonly ParsedInstructionChange[] | null {
  const rec = asPlainRecord(source)
  const list = rec?.changes
  if (!Array.isArray(list)) return null
  const changes: ParsedInstructionChange[] = []
  const seen = new Set<string>()
  for (const entry of list) {
    const item = asPlainRecord(entry)
    if (!item) return null
    const path = item.path
    const action = item.action
    if (typeof path !== 'string' || path.trim().length === 0) return null
    if (action !== 'set' && action !== 'replace' && action !== 'remove') return null
    if (seen.has(path)) continue
    seen.add(path)
    const digest = typeof item.digest === 'string' && item.digest.length > 0 ? item.digest : undefined
    changes.push({ action, path, ...(digest ? { digest } : {}) })
  }
  return changes.length > 0 ? changes : null
}

function formatInstructionAction(
  action: ParsedInstructionChange['action'],
  baseline: boolean,
  isEn: boolean,
): string {
  if (action === 'remove') return isEn ? 'removed' : '已移除'
  if (baseline) return isEn ? 'loaded' : '已加载'
  if (action === 'set') return isEn ? 'added' : '已新增'
  return isEn ? 'updated' : '已更新'
}

function parseCatalogEntries(source: unknown): readonly ParsedCatalogEntry[] | null {
  const rec = asPlainRecord(source)
  const list = rec?.entries
  if (!Array.isArray(list)) return null
  const entries: ParsedCatalogEntry[] = []
  for (const raw of list) {
    const entry = asPlainRecord(raw)
    if (!entry) return null
    const name = entry.name
    const description = entry.description
    if (typeof name !== 'string' || name.length === 0 || typeof description !== 'string') {
      return null
    }
    entries.push({ name, description })
  }
  return entries
}

function parseSnapshotSections(source: unknown): readonly ParsedSnapshotSection[] | null {
  const rec = asPlainRecord(source)
  const list = rec?.sections
  if (!Array.isArray(list)) return null
  const sections: ParsedSnapshotSection[] = []
  for (const raw of list) {
    const section = asPlainRecord(raw)
    if (!section) return null
    const name = section.name
    const text = section.text
    if (typeof name !== 'string' || name.length === 0 || typeof text !== 'string') {
      return null
    }
    sections.push({ name, text })
  }
  return sections.length > 0 ? sections : null
}

function parseRelaySender(source: unknown): string | null {
  const sender = asPlainRecord(source)?.senderSessionId
  return typeof sender === 'string' && sender.trim().length > 0 ? sender.trim() : null
}

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function extractFallbackReferences(source: unknown): readonly GenericContextReferenceLike[] {
  const rec = asPlainRecord(source)
  if (!rec || !Array.isArray(rec.references)) return []
  return rec.references
    .map(asPlainRecord)
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .map(entry => {
      const bestLabel =
        nonEmptyStr(entry.label) ??
        nonEmptyStr(entry.title) ??
        nonEmptyStr(entry.sessionId) ??
        nonEmptyStr(entry.id) ??
        nonEmptyStr(entry.path) ??
        nonEmptyStr(entry.uri)
      let fallbackLabel = bestLabel
      if (!fallbackLabel) {
        try {
          fallbackLabel = JSON.stringify(entry)
        } catch {
          fallbackLabel = String(entry)
        }
      }
      return {
        label: fallbackLabel,
        retainedMessages:
          typeof entry.retainedMessages === 'number' ? entry.retainedMessages : undefined,
        omittedMessages:
          typeof entry.omittedMessages === 'number' ? entry.omittedMessages : undefined,
        truncated: typeof entry.truncated === 'boolean' ? entry.truncated : undefined,
      }
    })
}

function extractFallbackContentRuns(
  data: GenericContextNodeDataLike | undefined,
): readonly ParsedContentRun[] {
  if (!data) return []
  const runs: ParsedContentRun[] = []
  const pushText = (chunk: string): void => {
    if (chunk.length === 0) return
    const prev = runs[runs.length - 1]
    if (prev && prev.kind === 'text') {
      runs[runs.length - 1] = { kind: 'text', text: prev.text + chunk }
    } else {
      runs.push({ kind: 'text', text: chunk })
    }
  }

  if (Array.isArray(data.content) && data.content.length > 0) {
    for (const block of data.content) {
      if (!block || typeof block !== 'object') {
        runs.push({ kind: 'unknown', block })
        continue
      }
      if (block.type === 'text' && typeof block.text === 'string') {
        pushText(block.text)
      } else if (block.type === 'tool-addition' || block.type === 'tool-removal') {
        const resolvedToolName = nonEmptyStr(block.name) ?? nonEmptyStr(block.toolName)
        if (resolvedToolName) {
          runs.push({
            kind: 'tool',
            action: block.type === 'tool-addition' ? '+' : '-',
            toolName: resolvedToolName,
          })
        } else {
          runs.push({ kind: 'unknown', block })
        }
      } else {
        runs.push({ kind: 'unknown', block })
      }
    }
  } else if (typeof data.text === 'string' && data.text.trim().length > 0) {
    pushText(data.text)
  }

  return runs.filter(run => (run.kind === 'text' ? run.text.trim().length > 0 : true))
}

function extractOpaqueSourceFields(
  source: unknown,
  hiddenKeys: readonly string[],
): readonly (readonly [string, unknown])[] {
  const rec = asPlainRecord(source)
  if (!rec) return []
  return Object.entries(rec).filter(([key]) => !hiddenKeys.includes(key))
}

function renderContentRuns(runs: readonly ParsedContentRun[], isEn: boolean): ReactNode {
  if (runs.length === 0) return null
  return runs.map((run, idx) => {
    if (run.kind === 'text') {
      return (
        <pre key={`text-${String(idx)}`} className={styles.fallbackPre} data-context-text="">
          {boundFallbackText(run.text, isEn)}
        </pre>
      )
    }
    if (run.kind === 'tool') {
      return (
        <div key={`tool-${String(idx)}`} className={styles.toolChangeRow} data-context-tool-change="">
          <code>{`${run.action} ${run.toolName}`}</code>
        </div>
      )
    }
    return (
      <pre
        key={`unknown-${String(idx)}`}
        className={styles.fallbackPre}
        data-context-unknown-block=""
      >
        {stringifyBoundedValue(run.block, isEn)}
      </pre>
    )
  })
}

export interface ApsisContextFallbackRowProps {
  readonly data: GenericContextNodeDataLike
  readonly defaultOpen?: boolean
  readonly t?: ShellTranslate
  readonly className?: string
}

export const ApsisContextFallbackRow = memo(function ApsisContextFallbackRow({
  data,
  defaultOpen = false,
  t: providedT,
  className,
}: ApsisContextFallbackRowProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const isEn = isEnglishTranslator(t)
  const [open, setOpen] = useState(defaultOpen)
  const disclosure = useSmoothDisclosure(open)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const panelId = useId()

  useEffect(() => {
    if (!open && typeof document !== 'undefined') {
      const active = document.activeElement
      if (active && panelRef.current?.contains(active)) {
        triggerRef.current?.focus()
      }
    }
  }, [open])

  const sourceRec = asPlainRecord(data.source)
  const sourceKind = typeof sourceRec?.kind === 'string' ? sourceRec.kind.trim() : ''
  const declaredFormRaw =
    (typeof data.form === 'string' && data.form.trim()) ||
    (typeof sourceRec?.form === 'string' && sourceRec.form.trim()) ||
    null

  const instructions = useMemo(() => parseInstructionChanges(data.source), [data.source])
  const catalog = useMemo(() => parseCatalogEntries(data.source), [data.source])
  const snapshot = useMemo(() => parseSnapshotSections(data.source), [data.source])
  const relaySender = useMemo(() => parseRelaySender(data.source), [data.source])
  const references = useMemo(() => extractFallbackReferences(data.source), [data.source])
  const noticeSummary = typeof sourceRec?.summary === 'string' ? sourceRec.summary.trim() : ''
  const contentRuns = useMemo(() => extractFallbackContentRuns(data), [data])

  const renderedForm: FallbackContextForm | null = useMemo(() => {
    switch (declaredFormRaw) {
      case 'instructions':
        return instructions ? 'instructions' : null
      case 'catalog':
        return catalog !== null ? 'catalog' : null
      case 'snapshot':
        return snapshot ? 'snapshot' : null
      case 'notice':
        return noticeSummary ? 'notice' : null
      case 'relay':
        return relaySender ? 'relay' : null
      case 'recall':
        return references.length > 0 ? 'recall' : null
      case null:
        // Infer structured DSH forms cleanly even when a caller omits `data.form`.
        if (instructions) return 'instructions'
        if (relaySender) return 'relay'
        if (catalog !== null) return 'catalog'
        if (snapshot) return 'snapshot'
        if (references.length > 0) return 'recall'
        if (noticeSummary) return 'notice'
        return null
      default:
        return null
    }
  }, [declaredFormRaw, instructions, catalog, snapshot, noticeSummary, relaySender, references.length])

  const extraSourceFields = useMemo(() => {
    if (renderedForm === null) {
      return extractOpaqueSourceFields(data.source, ['kind'])
    }
    if (renderedForm === 'notice') {
      // Preserve any unconsumed extra keys recorded alongside `summary` (e.g. `{ summary, ticketId }`).
      return extractOpaqueSourceFields(data.source, ['kind', 'form', 'summary'])
    }
    return []
  }, [data.source, renderedForm])

  const nonTextContentRuns = useMemo(
    () => contentRuns.filter(run => run.kind !== 'text'),
    [contentRuns],
  )

  const rawTitle =
    (typeof data.producer?.label === 'string' && data.producer.label.trim()) ||
    sourceKind ||
    (typeof data.form === 'string' && data.form.trim()) ||
    t('chat.process.step.tool')
  const title = humanizeContextLabel(rawTitle, isEn)

  const displaySummary =
    humanizeContextNoticeSummary(noticeSummary, isEn) ??
    (sourceKind === 'tool-registry'
      ? computeToolRegistrySummary(sourceRec, catalog ? catalog.length : null, isEn)
      : null)

  const catalogUpdate = sourceRec?.update === true
  const instructionsBaseline = sourceRec?.baseline === true

  const hasBody =
    (renderedForm === 'instructions' && Boolean(instructions && instructions.length > 0)) ||
    (renderedForm === 'relay' && Boolean(relaySender)) ||
    (renderedForm === 'catalog' &&
      catalog !== null &&
      (catalog.length > 0 || catalogUpdate || nonTextContentRuns.length > 0)) ||
    (renderedForm === 'snapshot' && Boolean(snapshot && snapshot.length > 0)) ||
    (renderedForm === 'recall' && references.length > 0) ||
    contentRuns.length > 0 ||
    extraSourceFields.length > 0

  return (
    <div
      className={className ? `${styles.root} ${className}` : styles.root}
      data-apsis-context-fallback="true"
      data-open={open ? 'true' : 'false'}
    >
      <button
        ref={triggerRef}
        type="button"
        className={styles.headerBtn}
        disabled={!hasBody}
        aria-expanded={hasBody ? open : undefined}
        aria-controls={hasBody && open ? panelId : undefined}
        onClick={() => {
          if (hasBody) setOpen(v => !v)
        }}
      >
        {CONTEXT_ICON}
        <span className={styles.headerTitle}>{title}</span>
        {displaySummary ? (
          <span className={styles.metaHint} data-context-summary="">
            · {displaySummary}
          </span>
        ) : null}
        {hasBody ? CHEVRON_RIGHT_ICON : null}
      </button>

      {disclosure.mounted && hasBody && (
        <div
          ref={panelRef}
          className={styles.collapseGrid}
          data-expanded={disclosure.expanded ? 'true' : 'false'}
          aria-hidden={!open || undefined}
          {...inertProp(!open)}
          onTransitionEnd={disclosure.handleTransitionEnd}
        >
          <div className={styles.collapseInner}>
            <div
              id={panelId}
              className={styles.body}
              data-context-injection-body=""
              data-context-form={renderedForm ?? undefined}
            >
          {renderedForm === 'instructions' && instructions ? (
            <>
              <ul className={styles.fileList} data-context-files="">
                {instructions.map(change => (
                  <li key={change.path} className={styles.fileRow} title={change.digest}>
                    <code className={styles.filePath}>{change.path}</code>
                    <span className={styles.fileAction}>
                      {formatInstructionAction(change.action, instructionsBaseline, isEn)}
                    </span>
                  </li>
                ))}
              </ul>
              {renderContentRuns(contentRuns, isEn)}
            </>
          ) : renderedForm === 'relay' && relaySender ? (
            <>
              <p className={styles.relaySender} data-context-relay-sender="">
                {isEn ? `From session ${relaySender}` : `来自会话 ${relaySender}`}
              </p>
              {renderContentRuns(contentRuns, isEn)}
            </>
          ) : renderedForm === 'catalog' && catalog !== null ? (
            <>
              {catalogUpdate ? (
                <p className={styles.contextCaption} data-context-catalog-update="">
                  {isEn ? 'Catalog replaced' : '已替换可用目录'}
                </p>
              ) : null}
              {catalog.length > 0 ? (
                <ul className={styles.entryList} data-context-entries="">
                  {catalog.slice(0, MAX_CATALOG_ENTRIES).map((entry, idx) => (
                    <li key={`${entry.name}-${String(idx)}`} className={styles.entryRow}>
                      <code className={styles.entryName}>{entry.name}</code>
                      <span className={styles.entryDesc}>{entry.description}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {catalog.length > MAX_CATALOG_ENTRIES ? (
                <p className={styles.contextCaption} data-context-entries-truncated="">
                  {isEn
                    ? `${catalog.length - MAX_CATALOG_ENTRIES} more omitted`
                    : `其余 ${catalog.length - MAX_CATALOG_ENTRIES} 项已省略`}
                </p>
              ) : null}
              {renderContentRuns(nonTextContentRuns, isEn)}
            </>
          ) : renderedForm === 'snapshot' && snapshot ? (
            <>
              <dl className={styles.sectionList} data-context-sections="">
                {snapshot.map((section, idx) => {
                  const displaySectionName = humanizeContextLabel(section.name, isEn)
                  const redundantSingleLabel =
                    snapshot.length === 1 &&
                    displaySectionName.trim().toLowerCase() === title.trim().toLowerCase()
                  return (
                    <div key={`${section.name}-${String(idx)}`} className={styles.sectionRow}>
                      {!redundantSingleLabel && (
                        <dt className={styles.sectionName}>{displaySectionName}</dt>
                      )}
                      <dd className={styles.sectionText}>
                        {boundFallbackText(section.text, isEn)}
                      </dd>
                    </div>
                  )
                })}
              </dl>
              {renderContentRuns(nonTextContentRuns, isEn)}
              <p className={styles.snapshotFootnote} data-context-snapshot-supersedes="">
                {isEn ? 'Supersedes earlier snapshots' : '此快照已覆盖早先状态'}
              </p>
            </>
          ) : renderedForm === 'recall' && references.length > 0 ? (
            <>
              <ul className={`${styles.refList} ${styles.refListSolo}`} data-context-recalls="">
                {references.map((ref, idx) => (
                  <li key={`${ref.label ?? 'ref'}-${String(idx)}`} className={styles.refRow}>
                    <span className={styles.refLabel}>{ref.label}</span>
                    {typeof ref.retainedMessages === 'number' ? (
                      <span>{t('chat.recall.retained', { count: ref.retainedMessages })}</span>
                    ) : null}
                    {typeof ref.omittedMessages === 'number' && ref.omittedMessages > 0 ? (
                      <span>{t('chat.recall.omitted', { count: ref.omittedMessages })}</span>
                    ) : null}
                    {ref.truncated ? (
                      <span className={styles.truncatedBadge}>{t('chat.recall.truncated')}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
              {renderContentRuns(contentRuns, isEn)}
            </>
          ) : (
            <>
              {renderContentRuns(contentRuns, isEn)}
              {extraSourceFields.length > 0 ? (
                <dl className={styles.fieldList} data-context-fields="">
                  {extraSourceFields.map(([key, value]) => (
                    <div key={key} className={styles.fieldRow}>
                      <dt className={styles.fieldKey}>{key}</dt>
                      <dd className={styles.fieldValue}>{stringifyBoundedValue(value, isEn)}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
            </>
          )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
})

// ---------------------------------------------------------------------------
// 3. DSH Slot Adapter: conversation.chat.node[key='context'] (priority: -10)
// ---------------------------------------------------------------------------

export interface ApsisContextNodeSlotProps {
  readonly node: {
    readonly kind: 'context'
    readonly data: GenericContextNodeDataLike
  }
  /** Host session ID injected by DSH `conversation.chat.node` (`scope: 'session'`). */
  readonly sessionId?: string
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface ApsisContextNodeSlotOptions {
  /** Optional lazy accessor for `@apsis-ai/memory` client, enabling per-item forget in recall cards. */
  readonly getMemoryClient?: () => ApsisMemoryClientLike | undefined
  /** Optional reactive Apsis store hooks for live session write-permission checks (`M3 P1-01`). */
  readonly hooks?: Pick<ApsisStoreHooks, 'useMemory'>
}

export function createApsisContextNodeSlot(
  resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate,
  options?: ApsisContextNodeSlotOptions,
): (props: ApsisContextNodeSlotProps) => ReactNode {
  const useMemoryHook = options?.hooks?.useMemory
  return memo(function ApsisContextNodeSlot({
    node,
    sessionId,
    t: slotT,
  }: ApsisContextNodeSlotProps): ReactNode {
    const t = resolveT(slotT)
    // Hook identity is fixed per factory instance (never conditional across renders).
    const liveMemorySnapshot = useMemoryHook ? useMemoryHook() : undefined
    const data = node?.data
    const srcKind =
      data?.source && typeof data.source === 'object'
        ? (data.source as { readonly kind?: unknown }).kind
        : undefined
    const isSilentInternalNotice =
      isStatelessTriggerAnchorSource(data?.source) ||
      srcKind === 'apsis:btw-context' ||
      srcKind === 'apsis:btw-promoted' ||
      srcKind === 'apsis:memory-recall-redacted'
    const triggerWake = useMemo(() => parseApsisTriggerWakeSource(data?.source), [data?.source])
    const triggerWakeFallbackText = useMemo(() => {
      if (!triggerWake || !Array.isArray(data?.content)) return undefined
      const parts: string[] = []
      for (const block of data.content) {
        if (block && typeof block.text === 'string' && block.text.trim().length > 0) {
          parts.push(block.text.trim())
        }
      }
      return parts.length > 0 ? parts.join('\n') : undefined
    }, [triggerWake, data?.content])
    const recall = useMemo(() => parseMemoryRecallSource(data?.source), [data?.source])
    const previews = useMemo(
      () => (recall ? extractRecallPreviewsFromContent(data?.content) : undefined),
      [recall, data?.content],
    )
    const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : ''
    const memoryClient = options?.getMemoryClient?.()
    const effectiveSnapshot =
      liveMemorySnapshot !== undefined
        ? liveMemorySnapshot
        : memoryClient?.store?.getSnapshot?.() ?? null
    const access = useMemo(() => resolveSessionMemoryView({
      sessionId: cleanSessionId,
      sessionBlank: false,
      memorySnapshot: effectiveSnapshot,
    }), [cleanSessionId, effectiveSnapshot])
    const sessionWritable = cleanSessionId && effectiveSnapshot?.enabled !== false &&
      access.availability === 'ready' && access.mode === 'write' &&
      !access.isPendingDelete && !access.isForkReadonly

    const canForget = Boolean(
      recall &&
        !recall.timedOut &&
        recall.agentId.length > 0 &&
        sessionWritable &&
        memoryClient &&
        typeof memoryClient.forgetItem === 'function',
    )
    const handleForgetRecallItem = useCallback(
      async (item: ParsedMemoryRecallItem, expectedText: string): Promise<unknown> => {
        const client = options?.getMemoryClient?.()
        if (!client || typeof client.forgetItem !== 'function') {
          throw new Error('apsisMemoryClient.forgetItem unavailable')
        }
        if (!cleanSessionId) {
          throw new Error('Cannot forget memory from recall card without sessionId')
        }
        if (!recall?.agentId) {
          throw new Error('Cannot forget memory from recall card without agentId')
        }
        return client.forgetItem(item.itemId, {
          agentId: recall.agentId,
          scope: item.category === 'shared_facts' ? 'shared' : 'agent',
          sessionId: cleanSessionId,
          expectedText,
        })
      },
      [recall?.agentId, cleanSessionId],
    )

    if (isSilentInternalNotice) {
      return null
    }

    if (triggerWake) {
      return (
        <ApsisTriggerWakeDivider
          wake={triggerWake}
          fallbackTime={data?.time}
          fallbackText={triggerWakeFallbackText}
          t={t}
        />
      )
    }

    if (recall) {
      // A previously loaded transcript can outlive the memory client or its read permission.
      const hideJournal = effectiveSnapshot?.enabled === false || access.mode === 'incognito' ||
        access.reason === 'group' || (useMemoryHook && !effectiveSnapshot)
      let visibleRecall = recall
      if (hideJournal && recall.items.some(i => i.category === 'journal')) {
        const items = recall.items.filter(i => i.category !== 'journal')
        if (!items.length) return null
        visibleRecall = {
          ...recall, items, itemIds: items.map(i => i.itemId),
          totalCount: items.length, retainedMessages: items.length, references: [],
        }
      }
      return (
        <ApsisMemoryRecallCard
          recall={visibleRecall}
          previews={previews}
          onForgetItem={canForget ? handleForgetRecallItem : undefined}
          t={t}
        />
      )
    }

    return <ApsisContextFallbackRow data={data ?? {}} t={t} />
  })
}
