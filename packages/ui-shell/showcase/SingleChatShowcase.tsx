import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import {
  APSIS_ATTACH_MENU_DEFAULTS,
  APSIS_BORDER_BEAM_DEFAULTS,
  ApsisAttachMenu,
  ApsisBorderBeam,
  ApsisMetalReflectScope,
  ApsisMetalSend,
  resolveChatFxStage,
  useMetalReflectTarget,
  type ApsisAttachMenuItem,
} from '../src/client/fx/index.ts'
import {
  ApsisHeaderAgentPill,
  ApsisHeaderMemoryControl,
  ApsisHeaderStatusUtilities,
  ApsisHeroBrandMark,
  ApsisHeroMemoryQuickRow,
  ApsisMemoryRecallCard,
  ApsisTurnProcessView,
  extractRecallPreviewsFromContent,
  parseMemoryRecallSource,
  resolveBackgroundActivityView,
  resolveSessionAgentView,
  resolveSessionMemoryView,
  resolveWebStatusView,
  toggleExpandedStepId,
  type ApsisAgentProfileSummaryLike,
  type ApsisSessionMemoryMode,
} from '../src/client/chat/index.ts'
import type { ShellTranslate } from '../src/client/i18n.ts'
import styles from './SingleChatShowcase.module.css'

export type ChatScenarioMode =
  | 'settled'
  | 'expanded'
  | 'running'
  | 'streaming'
  | 'empty'
  | 'error'
  | 'overlays'

export interface SingleChatShowcaseProps {
  readonly scenario: ChatScenarioMode
  readonly leadingClearance: boolean
  readonly rightbarCornerButton?: ReactNode
  readonly reducedMotion: boolean
  readonly draft: string
  readonly onDraftChange: (value: string) => void
  readonly memoryMode: ApsisSessionMemoryMode
  readonly onMemoryModeChange: (mode: ApsisSessionMemoryMode) => void
  readonly attachMenuOpen: boolean
  readonly onAttachMenuOpenChange: (open: boolean) => void
  readonly contextPopoverOpen: boolean
  readonly onContextPopoverOpenChange: (open: boolean) => void
  readonly metalSendMounted: boolean
  readonly t: ShellTranslate
}

const DEMO_PROFILES: readonly ApsisAgentProfileSummaryLike[] = [
  {
    agentId: 'apsis-default',
    displayName: '工程协作者',
    accentColor: 'var(--apsis-warm)',
    bio: '默认代码与文档协作角色',
    defaultMode: 'task',
  },
  {
    agentId: 'apsis-research',
    displayName: '架构评审',
    accentColor: 'var(--apsis-link)',
    bio: '侧重边界核查与性能权衡',
    defaultMode: 'chat',
  },
]

const DEMO_RECALL_SOURCE = {
  kind: 'apsis:memory-recall',
  form: 'recall',
  agentId: 'apsis-default',
  items: [
    {
      itemId: 'mem_tokens_01',
      sinceDate: '2026-11-25',
      sourceKind: 'session',
      category: 'facts_and_prefs',
    },
    {
      itemId: 'mem_dpr_02',
      sinceDate: '2026-11-27',
      sourceKind: 'manual',
      category: 'shared_facts',
    },
  ],
  references: [
    {
      label: 'Long-Term Memory',
      retainedMessages: 2,
      omittedMessages: 1,
      truncated: false,
    },
  ],
}

const DEMO_RECALL_CONTENT = [
  {
    type: 'text',
    text: [
      '- [mem_tokens_01 · since:2026-11-25] UI-Shell 样式统一引用 tokens.css 语义变量并保持 @layer apsis-base',
      '- [mem_dpr_02 · since:2026-11-27] 主屏为 2560×1440 dpr 1，最细描边固定 1px，避免 0.5px 模糊发虚',
    ].join('\n'),
  },
]

interface DemoStep {
  readonly id: string
  readonly kind: 'thinking' | 'tool' | 'search'
  readonly labelKey:
    | 'chat.process.step.thinkingDone'
    | 'chat.process.step.readFile'
    | 'chat.process.step.search'
  readonly target: string
  readonly duration: string
  readonly detail: string
}

const DEMO_SETTLED_STEPS: readonly DemoStep[] = [
  {
    id: 'step-think',
    kind: 'thinking',
    labelKey: 'chat.process.step.thinkingDone',
    target: '核对级联层顺序与宿主 --dsw-* 变量覆盖关系',
    duration: '1.1 秒',
    detail:
      '确认 tokens.css 在 @layer apsis-base 中定义语义令牌，宿主无层覆盖则严格限定在 [data-apsis-root-shell] 内，卸载时由 virtual:apsis-styles 整块回收。',
  },
  {
    id: 'step-read',
    kind: 'tool',
    labelKey: 'chat.process.step.readFile',
    target: 'packages/ui-shell/src/styles/tokens.css',
    duration: '0.8 秒',
    detail: '已读取第 1–330 行：确认 --apsis-read-w: 704px、--apsis-line-width: 1px 与 Batch 1 微效令牌均已就位。',
  },
  {
    id: 'step-search',
    kind: 'search',
    labelKey: 'chat.process.step.search',
    target: 'CSS cascade layers @layer unlayered specificity',
    duration: '2.3 秒',
    detail: 'MDN CSS Cascade 5：未进 layer 的规则优先级高于任意 @layer 规则；宿主覆盖采用作用域前缀保证切换原生界面零残留。',
  },
]

const REASONING_LEVELS = ['低', '中', '高'] as const

const COPY_ICON = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" className={styles.actionIcon} aria-hidden="true">
    <rect x="5.5" y="5.5" width="7.75" height="7.75" rx="1.5" />
    <path d="M10.5 5.5V3.75a1.5 1.5 0 0 0-1.5-1.5H3.75a1.5 1.5 0 0 0-1.5 1.5V9a1.5 1.5 0 0 0 1.5 1.5H5.5" />
  </svg>
)

const FORK_ICON = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" className={styles.actionIcon} aria-hidden="true">
    <circle cx="5" cy="3.5" r="1.5" />
    <circle cx="11" cy="3.5" r="1.5" />
    <circle cx="8" cy="12.5" r="1.5" />
    <path d="M5 5v1.5A2.5 2.5 0 0 0 7.5 9h1A2.5 2.5 0 0 0 11 6.5V5M8 9v2" />
  </svg>
)

const FILE_CHANGE_ICON = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={styles.changeIcon} aria-hidden="true">
    <path d="M9.5 2.25H4.75a1.5 1.5 0 0 0-1.5 1.5v8.5a1.5 1.5 0 0 0 1.5 1.5h6.5a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2.25Z" />
    <path d="M9.25 2.5v3.25h3.25" />
  </svg>
)

const FILE_MENU_ICON = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={styles.actionIcon} aria-hidden="true">
    <path d="M9.5 2.25H4.75a1.5 1.5 0 0 0-1.5 1.5v8.5a1.5 1.5 0 0 0 1.5 1.5h6.5a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2.25Z" />
    <path d="M9.25 2.5v3.25h3.25" />
  </svg>
)

const IMAGE_MENU_ICON = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={styles.actionIcon} aria-hidden="true">
    <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.75" />
    <circle cx="5.75" cy="6.25" r="1.1" fill="currentColor" stroke="none" />
    <path d="m13.5 10.75-3.1-3.1a.9.9 0 0 0-1.28 0L4 12.75" />
  </svg>
)

const SLASH_MENU_ICON = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" className={styles.actionIcon} aria-hidden="true">
    <path d="M10.25 3 5.75 13" />
  </svg>
)

function ReasoningPill({
  level,
  onCycle,
  t,
}: {
  readonly level: string
  readonly onCycle: () => void
  readonly t: ShellTranslate
}): ReactNode {
  const reflectRef = useMetalReflectTarget()
  return (
    <button
      ref={reflectRef}
      type="button"
      className={styles.reasoningPill}
      aria-label={t('chat.composer.reasoningMenuLabel')}
      data-apsis-reasoning-pill="true"
      onClick={onCycle}
    >
      {t('chat.composer.reasoningPrefix')} · {level}
    </button>
  )
}

export function SingleChatShowcase({
  scenario,
  leadingClearance,
  rightbarCornerButton,
  reducedMotion,
  draft,
  onDraftChange,
  memoryMode,
  onMemoryModeChange,
  attachMenuOpen,
  onAttachMenuOpenChange,
  contextPopoverOpen,
  onContextPopoverOpenChange,
  metalSendMounted,
  t,
}: SingleChatShowcaseProps): ReactNode {
  const [selectedAgentId, setSelectedAgentId] = useState<string>('apsis-default')
  const [selectedAgentMode, setSelectedAgentMode] = useState<'chat' | 'task' | 'creator'>('task')
  const [processOpen, setProcessOpen] = useState<boolean>(scenario === 'expanded')
  const [expandedStepIds, setExpandedStepIds] = useState<Set<string>>(() =>
    scenario === 'expanded' ? new Set(['step-think', 'step-read']) : new Set(),
  )
  const [reasoningIndex, setReasoningIndex] = useState<number>(2)
  const [copiedTurn, setCopiedTurn] = useState<boolean>(false)
  const [copiedCode, setCopiedCode] = useState<boolean>(false)
  const [errorDismissed, setErrorDismissed] = useState<boolean>(false)
  const contextAnchorRef = useRef<HTMLDivElement | null>(null)
  const contextPopoverRef = useRef<HTMLDivElement | null>(null)
  const [contextCoords, setContextCoords] = useState<{
    readonly bottom: number
    readonly right: number
    readonly theme?: string
  } | null>(null)

  useEffect(() => {
    setProcessOpen(scenario === 'expanded')
    setExpandedStepIds(scenario === 'expanded' ? new Set(['step-think', 'step-read']) : new Set())
    setErrorDismissed(false)
  }, [scenario])

  useLayoutEffect(() => {
    if (!contextPopoverOpen) return
    const sync = (): void => {
      const anchor = contextAnchorRef.current
      if (!anchor) return
      const rect = anchor.getBoundingClientRect()
      const bottom = Math.max(8, window.innerHeight - rect.top + 10)
      const right = Math.max(8, window.innerWidth - rect.right)
      const theme =
        anchor.closest<HTMLElement>('[data-apsis-theme]')?.getAttribute('data-apsis-theme') ??
        undefined
      setContextCoords({ bottom, right, theme })
    }
    sync()
    window.addEventListener('resize', sync)
    window.addEventListener('scroll', sync, true)
    return () => {
      window.removeEventListener('resize', sync)
      window.removeEventListener('scroll', sync, true)
    }
  }, [contextPopoverOpen, scenario])

  useEffect(() => {
    if (!contextPopoverOpen) return
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (!target) return
      if (contextAnchorRef.current?.contains(target)) return
      if (contextPopoverRef.current?.contains(target)) return
      onContextPopoverOpenChange(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        onContextPopoverOpenChange(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [contextPopoverOpen, onContextPopoverOpenChange])

  const isEmpty = scenario === 'empty'
  const isRunning = scenario === 'running'
  const isStreaming = scenario === 'streaming'
  const isError = scenario === 'error'
  const turnActive = isRunning || isStreaming

  const agentView = useMemo(
    () =>
      resolveSessionAgentView({
        sessionId: 'showcase-session',
        sessionBlank: isEmpty,
        agentsSnapshot: {
          activeAgentId: selectedAgentId,
          profiles: DEMO_PROFILES,
          sessions: {
            'showcase-session': {
              sessionId: 'showcase-session',
              agentId: selectedAgentId,
              presetId: `apsis-${selectedAgentMode}`,
              modeKind: selectedAgentMode,
              locked: !isEmpty,
            },
          },
        },
      }),
    [isEmpty, selectedAgentId, selectedAgentMode],
  )

  const memoryView = useMemo(
    () =>
      resolveSessionMemoryView({
        sessionId: 'showcase-session',
        sessionBlank: !isError,
        agentLocked: isError,
        memorySnapshot: {
          sessionModes: {
            'showcase-session': isError ? 'readonly' : memoryMode,
          },
          sessionModeReasons: isError ? { 'showcase-session': 'fork_readonly' } : undefined,
        },
      }),
    [isError, memoryMode],
  )

  const webView = useMemo(
    () =>
      resolveWebStatusView(
        isError
          ? {
              enableWebSearch: true,
              fetchHealthy: false,
              currentRoute: {
                resolvedProviderId: 'tavily',
                kind: 'third-party',
                reason: 'fetch degraded',
              },
              providers: [{ id: 'tavily', enabled: true, configured: true, ready: true }],
            }
          : {
              enableWebSearch: true,
              fetchHealthy: true,
              currentRoute: {
                resolvedProviderId: 'tavily',
                kind: 'third-party',
                reason: 'ready',
              },
              providers: [{ id: 'tavily', enabled: true, configured: true, ready: true }],
            },
      ),
    [isError],
  )

  const backgroundView = useMemo(
    () =>
      resolveBackgroundActivityView(
        isRunning
          ? {
              scheduler: {
                foregroundBusy: true,
                yieldCooldownActive: false,
                runningTasks: [{ id: 'bg-1', kind: 'memory:consolidate', label: '索引增量记忆' }],
                queuedTasks: [],
              },
            }
          : {
              scheduler: {
                foregroundBusy: false,
                yieldCooldownActive: false,
                runningTasks: [],
                queuedTasks: [],
              },
            },
        isRunning
          ? {
              defaultAgentId: 'apsis-default',
              agents: {
                'apsis-default': { dreaming: { state: 'running' } },
              },
            }
          : null,
        'apsis-default',
      ),
    [isRunning],
  )

  const recallData = useMemo(() => parseMemoryRecallSource(DEMO_RECALL_SOURCE), [])
  const recallPreviews = useMemo(() => extractRecallPreviewsFromContent(DEMO_RECALL_CONTENT), [])

  const fxStage = useMemo(
    () =>
      resolveChatFxStage({
        running: turnActive,
        hasSendableText: draft.trim().length > 0,
        phase: isStreaming ? 'streaming' : isRunning ? 'thinking' : null,
        reducedMotion,
      }),
    [turnActive, draft, isStreaming, isRunning, reducedMotion],
  )

  const attachItems = useMemo<readonly ApsisAttachMenuItem[]>(
    () => [
      {
        id: 'upload-file',
        label: t('chat.composer.attach.uploadFile'),
        icon: FILE_MENU_ICON,
        onSelect: () => {
          onDraftChange(draft ? `${draft} [tokens.css]` : '请检查 tokens.css 的层叠定义')
        },
      },
      {
        id: 'upload-image',
        label: t('chat.composer.attach.uploadImage'),
        icon: IMAGE_MENU_ICON,
        onSelect: () => {
          onDraftChange(draft ? `${draft} [screenshot.png]` : '对照截图核查对比度')
        },
      },
      {
        id: 'command',
        label: t('chat.composer.attach.command'),
        icon: SLASH_MENU_ICON,
        onSelect: () => {
          onDraftChange('/review ')
        },
      },
    ],
    [t, draft, onDraftChange],
  )

  const handleCopyTurn = useCallback(() => {
    setCopiedTurn(true)
    setTimeout(() => setCopiedTurn(false), 1600)
  }, [])

  const handleCopyCode = useCallback(() => {
    setCopiedCode(true)
    setTimeout(() => setCopiedCode(false), 1600)
  }, [])

  const sessionTitle = isEmpty
    ? t('chat.empty.title')
    : isError
      ? '单聊视觉与样式层叠校验（分支）'
      : '单聊视觉与样式层叠校验'

  return (
    <div
      className={styles.root}
      data-apsis-single-chat-showcase="true"
      data-chat-scenario={scenario}
      data-chat-fx-hero={fxStage.hero}
    >
      {/* ── Transparent Header ── */}
      <header
        className={leadingClearance ? `${styles.header} ${styles.headerWithLeading}` : styles.header}
      >
        <div className={styles.headerLeft}>
          <h1 className={styles.title}>{sessionTitle}</h1>
          <ApsisHeaderAgentPill
            agent={agentView}
            profiles={DEMO_PROFILES}
            canSwitch={isEmpty}
            onSelectAgent={setSelectedAgentId}
            onSelectMode={setSelectedAgentMode}
            t={t}
          />
          <ApsisHeaderMemoryControl
            memory={memoryView}
            onSelectMode={isError ? undefined : onMemoryModeChange}
            t={t}
          />
        </div>

        <div className={styles.headerRight}>
          <ApsisHeaderStatusUtilities web={webView} background={backgroundView} t={t} />
          {rightbarCornerButton}
        </div>
      </header>

      {/* ── Scrollable Reading Column (704px centered) ── */}
      <div className={styles.scrollWrap}>
        <div className={styles.scroll}>
          <div className={isEmpty ? `${styles.column} ${styles.columnEmpty}` : styles.column}>
            {isEmpty ? (
              <div className={styles.heroBox}>
                <ApsisHeroBrandMark size={38} accentColor={agentView.accentColor} />
                <h2 className={styles.heroTitle}>{t('chat.empty.title')}</h2>
                <p className={styles.heroHint}>{t('chat.empty.hint')}</p>
                <ApsisHeroMemoryQuickRow
                  memory={memoryView}
                  onSelectMode={onMemoryModeChange}
                  t={t}
                />
              </div>
            ) : (
              <>
                {isError && !errorDismissed && (
                  <div className={styles.errorBanner} role="alert" data-apsis-error-banner="true">
                    <span className={styles.errorText}>
                      {t('chat.error.sendFailed')} · {t('chat.error.disconnected')}
                    </span>
                    <button
                      type="button"
                      className={styles.errorActionBtn}
                      onClick={() => setErrorDismissed(true)}
                    >
                      {t('chat.error.retry')}
                    </button>
                    <button
                      type="button"
                      className={styles.errorActionBtn}
                      onClick={() => setErrorDismissed(true)}
                    >
                      {t('chat.error.dismiss')}
                    </button>
                  </div>
                )}

                {/* Memory recall provenance row */}
                {recallData ? (
                  <ApsisMemoryRecallCard
                    key={`recall-${scenario}`}
                    recall={recallData}
                    previews={recallPreviews}
                    defaultOpen={scenario === 'expanded'}
                    t={t}
                  />
                ) : null}

                {/* User turn 1 (right-aligned, plain text, no bubble) */}
                <div className={styles.userTurn}>
                  <p className={styles.userText}>
                    把单聊消息区收成无外框排版，同时确认展开的执行步骤只保留左侧 1px 引导细线，不要出现卡片套卡片。
                  </p>
                </div>

                {/* Settled AI turn 1 (frameless prose + collapsible 2-stage timeline + code block + diff summary) */}
                <article className={styles.aiTurn}>
                  <div className={styles.processBlock}>
                    <ApsisTurnProcessView
                      status="settled"
                      turn={1}
                      toolCallCount={2}
                      inlineReasoning
                      durationMs={4_000}
                      open={processOpen}
                      canToggle
                      onToggle={setProcessOpen}
                      reducedMotion={reducedMotion}
                      lang="zh"
                      t={t}
                    />

                    {processOpen && (
                      <div className={styles.timeline} data-apsis-process-timeline="true">
                        {DEMO_SETTLED_STEPS.map(step => {
                          const stepOpen = expandedStepIds.has(step.id)
                          return (
                            <div key={step.id} className={styles.stepItem}>
                              <button
                                type="button"
                                className={styles.stepHeaderBtn}
                                aria-expanded={stepOpen}
                                onClick={() =>
                                  setExpandedStepIds(prev => toggleExpandedStepId(prev, step.id))
                                }
                              >
                                <span className={`${styles.stepDot} ${styles.stepDotDone}`} aria-hidden="true" />
                                <span className={styles.stepKindLabel}>{t(step.labelKey)}</span>
                                <span className={styles.stepTarget}>{step.target}</span>
                                <span className={styles.stepDuration}>{step.duration}</span>
                              </button>
                              {stepOpen && (
                                <div className={styles.stepDetail}>
                                  <pre className={styles.stepDetailPre}>{step.detail}</pre>
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>

                  <div className={styles.prose}>
                    <p>
                      已将正文与用户消息都收为无外框排版：AI 回复直接铺在 Nord 远景与阅读栏 scrim 之上，用户消息右对齐并保持 78% 最大宽度；只有代码块、文件变更摘要和二层步骤详情保留独立深底与 1px 内描边。
                    </p>
                    <p>
                      过程时间线按两阶段收敛：运行期逐行展示紧凑步骤与 <code>22px</code> 暖白思考球，正文开始流式输出后立即退场并自动折叠为单行摘要。
                    </p>
                  </div>

                  <div className={styles.codeBlock} data-apsis-code-block="true">
                    <div className={styles.codeHeader}>
                      <span className={styles.codeLang}>css · host-overrides.css</span>
                      <button
                        type="button"
                        className={
                          copiedCode
                            ? `${styles.codeCopyBtn} ${styles.codeCopyBtnDone}`
                            : styles.codeCopyBtn
                        }
                        onClick={handleCopyCode}
                      >
                        {copiedCode ? t('chat.message.copied') : t('chat.message.copy')}
                      </button>
                    </div>
                    <pre className={styles.codePre}>
                      <code>
                        <span className={styles.tokComment}>{'/* 保留 ConversationWidthControls 拖拽宽度优先级 */'}</span>
                        {'\n'}
                        <span className={styles.tokKeyword}>{'[data-apsis-root-shell]'}</span>
                        {' [data-conversation-content] {\n  --dsh-chat-content-width: var(--dsh-chat-user-width, '}
                        <span className={styles.tokString}>{'var(--apsis-read-w)'}</span>
                        {');\n}'}
                      </code>
                    </pre>
                  </div>

                  <div className={styles.changeCard}>
                    {FILE_CHANGE_ICON}
                    <span className={styles.changePath}>
                      packages/ui-shell/src/client/theme/host-overrides.css
                    </span>
                    <span className={styles.changeDiff}>
                      <span className={styles.diffAdd}>+24</span>
                      <span className={styles.diffDel}>-6</span>
                    </span>
                  </div>

                  <div className={styles.turnActions}>
                    <button
                      type="button"
                      className={
                        copiedTurn ? `${styles.actionBtn} ${styles.actionBtnDone}` : styles.actionBtn
                      }
                      onClick={handleCopyTurn}
                    >
                      {COPY_ICON}
                      <span>{copiedTurn ? t('chat.message.copied') : t('chat.message.copy')}</span>
                    </button>
                    <button type="button" className={styles.actionBtn} title={t('chat.message.fork')}>
                      {FORK_ICON}
                      <span>{t('chat.message.forkShort')}</span>
                    </button>
                  </div>
                </article>

                {/* Scenario-specific second turn: Stage 1 running OR Stage 2 streaming */}
                {(isRunning || isStreaming) && (
                  <>
                    <div className={styles.userTurn}>
                      <p className={styles.userText}>
                        再核查一次边缘流光与思考小球的互斥条件，确保同一时间屏幕里只有一个主角动效。
                      </p>
                    </div>

                    <article className={styles.aiTurn}>
                      {isRunning ? (
                        <div className={styles.processBlock}>
                          <ApsisTurnProcessView
                            status="running"
                            isStreamingProse={false}
                            orbState="solving"
                            activeStepLabel={t('chat.process.step.thinkingRunning')}
                            turn={2}
                            reducedMotion={reducedMotion}
                            t={t}
                          />
                          <div className={styles.timeline}>
                            <div className={styles.stepItem}>
                              <div className={styles.stepHeaderBtn}>
                                <span className={`${styles.stepDot} ${styles.stepDotDone}`} aria-hidden="true" />
                                <span className={styles.stepKindLabel}>{t('chat.process.step.readFile')}</span>
                                <span className={styles.stepTarget}>
                                  packages/ui-shell/src/client/fx/stage.ts
                                </span>
                                <span className={styles.stepDuration}>0.6 秒</span>
                              </div>
                            </div>
                            <div className={styles.stepItem}>
                              <div className={styles.stepHeaderBtn}>
                                <span className={`${styles.stepDot} ${styles.stepDotRunning}`} aria-hidden="true" />
                                <span className={styles.stepKindLabel}>{t('chat.process.step.search')}</span>
                                <span className={styles.stepTarget}>
                                  deriveLiveTurnPhase · streaming prose mutex
                                </span>
                                <span className={styles.stepDuration}>
                                  {t('chat.process.status.running')}
                                </span>
                              </div>
                            </div>
                          </div>
                        </div>
                      ) : (
                        <>
                          <ApsisTurnProcessView
                            status="settled"
                            turn={2}
                            toolCallCount={2}
                            durationMs={3_000}
                            open={false}
                            canToggle
                            reducedMotion={reducedMotion}
                            lang="zh"
                            t={t}
                          />
                          <div className={styles.prose}>
                            <p>
                              已确认互斥闭环：思考或调用工具期间仅点亮 22px 暖白思考球，边缘流光与液态金属发送键全部退场；当首段正文开始流式输出时，思考球立刻卸下，只保留输入框外沿柔和漫射的边缘流光作为唯一主角。
                              <span className={styles.streamCaret} aria-hidden="true" />
                            </p>
                          </div>
                        </>
                      )}
                    </article>
                  </>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {/* ── Crystal-Glass Composer Dock + Warm Champagne Pool + Micro-FX ── */}
      <div className={styles.dock}>
        <div
          className={fxStage.beamActive ? `${styles.warmPool} ${styles.warmPoolDim}` : styles.warmPool}
          aria-hidden="true"
        />

        <div className={styles.composerWrap}>
          <ApsisMetalReflectScope>
            <ApsisBorderBeam
              active={fxStage.beamActive}
              spreadPx={APSIS_BORDER_BEAM_DEFAULTS.spreadPx}
              durationSec={APSIS_BORDER_BEAM_DEFAULTS.durationSec}
              opacity={APSIS_BORDER_BEAM_DEFAULTS.opacity}
              reducedMotion={reducedMotion}
            >
              <div className={styles.composerCard} data-apsis-showcase-composer="true">
                <textarea
                  className={styles.textarea}
                  rows={2}
                  value={draft}
                  placeholder={t('chat.composer.placeholder')}
                  aria-label={t('chat.composer.placeholder')}
                  onChange={event => onDraftChange(event.target.value)}
                />

                <div className={styles.toolbar}>
                  <div className={styles.toolbarLeft}>
                    <ApsisAttachMenu
                      mode={APSIS_ATTACH_MENU_DEFAULTS.mode}
                      gooeyBlurPx={APSIS_ATTACH_MENU_DEFAULTS.gooeyBlurPx}
                      items={attachItems}
                      open={attachMenuOpen}
                      onOpenChange={onAttachMenuOpenChange}
                      reducedMotion={reducedMotion}
                      triggerLabel={t('chat.composer.attach.trigger')}
                    />
                  </div>

                  <div className={styles.toolbarRight}>
                    <div ref={contextAnchorRef} className={styles.contextAnchor}>
                      <button
                        type="button"
                        className={styles.contextBtn}
                        aria-haspopup="dialog"
                        aria-expanded={contextPopoverOpen}
                        data-apsis-context-meter="true"
                        onClick={() => onContextPopoverOpenChange(!contextPopoverOpen)}
                      >
                        {t('chat.context.percent', { percent: 34 })}
                      </button>

                      {contextPopoverOpen &&
                        typeof document !== 'undefined' &&
                        document.body &&
                        createPortal(
                          <div
                            ref={contextPopoverRef}
                            className={styles.contextPopover}
                            role="dialog"
                            aria-label={t('chat.context.label')}
                            data-apsis-context-popover="true"
                            data-apsis-theme={contextCoords?.theme}
                            style={
                              contextCoords
                                ? ({
                                    bottom: `${contextCoords.bottom}px`,
                                    right: `${contextCoords.right}px`,
                                  } satisfies CSSProperties)
                                : ({ visibility: 'hidden', bottom: '0px', right: '0px' } satisfies CSSProperties)
                            }
                          >
                            <div className={styles.contextTitle}>
                              <span>{t('chat.context.label')}</span>
                              <span className={styles.contextVal}>43.5k / 128k</span>
                            </div>
                            <div className={styles.contextMeterBar} aria-hidden="true">
                              <div className={styles.contextMeterFill} />
                            </div>
                            <div className={styles.contextRows}>
                              <div className={styles.contextRow}>
                                <span>{t('chat.context.system')}</span>
                                <span className={styles.contextVal}>6.2k</span>
                              </div>
                              <div className={styles.contextRow}>
                                <span>{t('chat.context.tools')}</span>
                                <span className={styles.contextVal}>11.4k</span>
                              </div>
                              <div className={styles.contextRow}>
                                <span>{t('chat.context.messages')}</span>
                                <span className={styles.contextVal}>25.9k</span>
                              </div>
                              <div className={styles.contextRow}>
                                <span>{t('chat.context.window')}</span>
                                <span className={styles.contextVal}>128k</span>
                              </div>
                            </div>
                          </div>,
                          document.body,
                        )}
                    </div>

                    <ReasoningPill
                      level={REASONING_LEVELS[reasoningIndex] ?? '高'}
                      onCycle={() => setReasoningIndex(idx => (idx + 1) % REASONING_LEVELS.length)}
                      t={t}
                    />

                    {metalSendMounted ? (
                      <ApsisMetalSend
                        canSend={isError ? true : draft.trim().length > 0}
                        running={turnActive}
                        mode={isError ? 'retry' : turnActive ? 'stop' : 'send'}
                        reducedMotion={reducedMotion}
                        sendLabel={t('chat.composer.send')}
                        stopLabel={t('chat.composer.stop')}
                        retryLabel={t('chat.composer.retryFailed')}
                        onSend={() => {
                          if (!isError) onDraftChange('')
                        }}
                      />
                    ) : (
                      <span className={styles.sendSlotPlaceholder} aria-hidden="true" />
                    )}
                  </div>
                </div>
              </div>
            </ApsisBorderBeam>
          </ApsisMetalReflectScope>
        </div>
      </div>
    </div>
  )
}
