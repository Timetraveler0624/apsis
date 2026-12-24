import {
  Clock, FolderSearch, HeartPulse, Minus, Pause, Play, Plus, RefreshCw,
  Search, Sparkles, Terminal, Webhook, X,
} from 'lucide-react'
import {
  useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode,
} from 'react'
import type { ApsisTriggerRuleViewLike as Rule, HostObservable } from '../chat/apsis-stores.js'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import type { AutomationDeepLinkTarget, PanelDeepLink } from '../navigation/panel-deep-link.js'
import {
  SettingsButton, SettingsDisclosure, SettingsInput, useSettingsObservable, useTransientSavedNotice,
} from '../settings/components/SettingsControls.js'
import type { SettingsTriggersSectionAdapter } from '../settings/types.js'
import { AiCreateSplitButton } from '../shared/AiCreateSplitButton.js'
import { AutomationMenu, type AutomationOverlay } from './AutomationMenu.js'
import { AutomationRuleDrawer } from './AutomationRuleDrawer.js'
import {
  buildRuleDraftFromForm, buildRulePatchFromForm, createDefaultFormState, formStateFromRule, type RuleFormState,
} from './rule-form.js'
import { summarizeSchedule } from './schedule-preset.js'
import { displayMinutes, formatAutomationTime, SCRIPT_MIN_MS } from './time.js'
import css from './ApsisAutomationPage.module.css'

export interface ApsisAutomationPageProps {
  readonly adapter: SettingsTriggersSectionAdapter
  readonly t?: ShellTranslate
  readonly openSession?: (sessionId: string) => void
  readonly deepLink?: HostObservable<PanelDeepLink<AutomationDeepLinkTarget> | null>
  readonly onConsumeDeepLink?: (seq: number) => void
  readonly onStartSessionInHome?: (options: { readonly prompt: string; readonly agentPreset: 'apsis-task' }) => boolean
}

const FILTERS = ['all', 'active', 'paused', 'issues'] as const
const ICONS = {
  schedule: Clock, heartbeat: HeartPulse, script_probe: Terminal,
  file_watch: FolderSearch, webhook: Webhook, presence_return: Sparkles,
}
const noSubscription = () => () => {}
const noTarget = () => null
const hasIssue = (rule: Rule) => rule.lastOutcome === 'failed' || Boolean(rule.lastError)

function summary(rule: Rule, t: ShellTranslate): string {
  if (rule.kind === 'schedule' && rule.schedule) return summarizeSchedule(rule.schedule, t)
  if (rule.kind === 'heartbeat' && rule.heartbeat) return t('automation.summary.heartbeat', {
    min: displayMinutes(rule.heartbeat.minIntervalMs), max: displayMinutes(rule.heartbeat.maxIntervalMs),
  })
  if (rule.kind === 'script_probe' && rule.scriptProbe) return [
    t('triggers.kind.script_probe'), summarizeSchedule({ intervalMs: rule.scriptProbe.intervalMs }, t, SCRIPT_MIN_MS),
  ].join(' · ')
  if (rule.kind === 'file_watch' && rule.fileWatch) {
    const count = rule.fileWatch.watchPaths.length
    return count === 1 ? t('automation.summary.onePath') : t('automation.summary.paths', { count })
  }
  if (rule.kind === 'presence_return' && rule.presenceReturn) {
    return t('automation.summary.return', { count: displayMinutes(rule.presenceReturn.minAwayMs) })
  }
  return t(`triggers.kind.${rule.kind}`)
}

interface Editor {
  readonly ruleId?: string
  readonly initialAgent: string
  // Freeze a baseline only while dirty. Otherwise follow live updates to the selected rule.
  readonly draft?: { readonly original?: Rule; readonly form: RuleFormState }
}

export function ApsisAutomationPage({
  adapter, openSession, deepLink, onConsumeDeepLink, onStartSessionInHome, t: providedT,
}: ApsisAutomationPageProps): ReactNode {
  const t = useMemo(() => providedT ?? createShellTranslator(), [providedT])
  const state = useSettingsObservable(adapter.state)
  const { snapshot, agents, defaultAgentId } = state
  const link = useSyncExternalStore(
    deepLink?.subscribe ?? noSubscription, deepLink?.getSnapshot ?? noTarget, deepLink?.getSnapshot ?? noTarget,
  )
  const [agentFilter, setAgentFilter] = useState(link?.target.agentId)
  const [filter, setFilter] = useState<typeof FILTERS[number]>('all')
  const [search, setSearch] = useState('')
  const [editor, setEditor] = useState<Editor | null>(null)
  const [overlay, setOverlay] = useState<AutomationOverlay>(null)
  const [pending, setPending] = useState<'save' | 'action' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const notice = useTransientSavedNotice({ durationMs: 2000 })
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const pageRef = useRef<HTMLElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const consumed = useRef<number | null>(null)

  const agentNames = useMemo(() => new Map(agents.map(a => [a.agentId, a.displayName || a.agentId])), [agents])
  const getAgentName = (id: string) => agentNames.get(id) ?? id
  const initialAgent = [agentFilter, defaultAgentId, 'default'].find(id => id && agentNames.has(id))
    ?? agents[0]?.agentId ?? 'default'
  const allRules = snapshot?.rules ?? []
  const nativeSchedules = snapshot?.nativeSchedules ?? []
  const scoped = agentFilter ? allRules.filter(rule => rule.agentId === agentFilter) : allRules
  const issues = scoped.filter(hasIssue).length
  const query = search.trim().toLowerCase()
  const visible = scoped.filter(rule => {
    if (filter === 'active' && !rule.enabled) return false
    if (filter === 'paused' && rule.enabled) return false
    if (filter === 'issues' && !hasIssue(rule)) return false
    return !query || [rule.name, rule.prompt, getAgentName(rule.agentId), rule.description]
      .some(value => value?.toLowerCase().includes(query))
  })

  const selected = allRules.find(rule => rule.id === editor?.ruleId)
  const form = editor?.draft?.form ?? (selected
    ? formStateFromRule(selected)
    : createDefaultFormState(editor?.initialAgent ?? initialAgent))
  const patch = editor?.draft?.original ? buildRulePatchFromForm(editor.draft.original, form) : undefined
  const dirty = patch ? Object.keys(patch).length > 0 : Boolean(editor?.draft)
  const busy = state.busy || pending !== null
  const paused = snapshot?.globalPaused ?? false
  const limit = snapshot?.maxConcurrency ?? 3

  // A keyed drawer remounts on each selection. Only return focus when the editor actually closes.
  const rememberSelectedRow = useCallback((row: HTMLButtonElement | null) => {
    if (row) returnFocus.current = row
  }, [])
  const editorOpen = Boolean(editor)
  useEffect(() => {
    if (editorOpen || !returnFocus.current) return
    const opener = returnFocus.current
    returnFocus.current = null
    const target = pageRef.current?.contains(opener) ? opener : searchRef.current
    target?.focus({ preventScroll: true })
  }, [editorOpen])

  const clearFilters = () => {
    setFilter('all')
    setSearch('')
    if (listRef.current) listRef.current.scrollTop = 0
  }

  useEffect(() => {
    if (!link || link.seq === consumed.current) return
    consumed.current = link.seq
    setAgentFilter(link.target.agentId)
    clearFilters()
    setEditor(null)
    setOverlay(null)
    onConsumeDeepLink?.(link.seq)
  }, [link, onConsumeDeepLink])

  useEffect(() => {
    if (editor?.ruleId && snapshot && !selected) {
      setEditor(null)
      setOverlay(null)
    }
  }, [editor?.ruleId, snapshot, selected])

  const perform = useCallback(async (action: () => Promise<void>, saving = false) => {
    setPending(saving ? 'save' : 'action')
    setError(null)
    try {
      await action()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setPending(null)
    }
  }, [])

  useEffect(() => {
    if (state.status === 'idle') void perform(() => adapter.refresh())
  }, [adapter, state.status, perform])

  const switchEditor = (next: Editor | null) => {
    setError(null)
    setOverlay(null)
    notice.clear()
    setEditor(next)
  }
  const requestLeave = (action: () => void) => {
    if (busy) return
    if (dirty) setOverlay({ discard: action })
    else action()
  }
  const close = () => requestLeave(() => switchEditor(null))
  const create = (inSession: boolean) => {
    const active = document.activeElement
    const opener = active instanceof HTMLElement && pageRef.current?.contains(active) && active.getAttribute('role') !== 'menuitem'
      ? active : pageRef.current?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')
    requestLeave(() => {
      if (inSession && onStartSessionInHome?.({ prompt: t('automation.aiCreate.prompt'), agentPreset: 'apsis-task' })) return
      returnFocus.current = opener ?? searchRef.current
      switchEditor({ initialAgent })
    })
  }
  const manual = () => create(false)
  const chat = () => create(true)

  // Workshop's usePageEscapeToClose listens on window in bubble phase. Intercept
  // only the top layer here, before that listener, including focus outside the drawer.
  const hasLayer = editorOpen || Boolean(overlay)
  const escapeState = useRef({ overlay, busy, close })
  escapeState.current = { overlay, busy, close }
  useEffect(() => {
    if (typeof window === 'undefined' || !hasLayer) return
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (document.querySelector('[data-apsis-split-menu]') || document.querySelector('[data-apsis-workshop-popover="open"]')) return
      const { overlay, busy, close } = escapeState.current
      if (!overlay && event.target === searchRef.current && searchRef.current?.value) return
      event.preventDefault()
      event.stopPropagation()
      // Keep Escape from reaching the Workshop even if a disabled button has lost focus.
      if (busy) return
      if (overlay) {
        if (overlay === 'pageMenu' || overlay === 'ruleMenu') {
          pageRef.current?.querySelector<HTMLButtonElement>(`button[data-automation-menu-trigger="${overlay}"]`)?.focus()
        }
        setOverlay(null)
      } else close()
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  }, [hasLayer])

  const updateForm = (partial: Partial<RuleFormState>) => {
    if (!editor) return
    const original = editor.draft?.original ?? selected
    const next = { ...form, ...partial }
    // Keep presentation-only changes (e.g. opening Custom with an equivalent cron)
    // separate from persisted changes so typing and switching presets remain possible.
    const initial = original ? formStateFromRule(original) : createDefaultFormState(editor.initialAgent)
    const changed = JSON.stringify(next) !== JSON.stringify(initial)
    setEditor({ ...editor, draft: changed ? { original, form: next } : undefined })
    setError(null)
    notice.clear()
  }

  const save = () => void perform(async () => {
    const base = editor?.draft?.original
    if (base && patch) {
      await adapter.updateRule(base.id, patch)
      setEditor({ ruleId: base.id, initialAgent: form.agentId })
    } else {
      const previousIds = new Set(allRules.map(rule => rule.id))
      const input = buildRuleDraftFromForm(form)
      await adapter.createRule(input)
      // The adapter returns void. Select the new record only when it is unambiguous.
      const created = adapter.state.getSnapshot().snapshot?.rules.filter(rule =>
        !previousIds.has(rule.id) && rule.name === input.name && rule.agentId === input.agentId && rule.kind === input.kind,
      )
      const next = created?.length === 1 ? created[0] : undefined
      setEditor(next ? { ruleId: next.id, initialAgent: form.agentId } : null)
      clearFilters()
    }
    if (agentFilter && agentFilter !== form.agentId) setAgentFilter(undefined)
    notice.notifySaved()
  }, true)

  const pageAction = (action: () => Promise<void>) => {
    setOverlay(null)
    void perform(action)
  }
  const pauseLabel = t(paused ? 'automation.action.resumeAll' : 'automation.action.pauseAll')
  const unavailable = !state.available
  const empty = query ? t('automation.empty.search')
    : agentFilter && !scoped.length ? t('triggers.rules.emptyFiltered')
    : t(`automation.empty.${filter}`)
  const manualGuide = !query && !scoped.length && filter === 'all'

  return (
    <section ref={pageRef} className={css.page} aria-label={t('automation.title')} data-apsis-automation-page="">
      <div className={css.catalog}>
        <div className={css.toolbar}>
          <div className={css.titleGroup}>
            <h1>{t('automation.title')}</h1>
            {agentFilter && (
              <button type="button" className={css.chip} title={t('triggers.master.clearFilter')}
                data-testid="automation-agent-filter" onClick={() => setAgentFilter(undefined)}>
                <span>{getAgentName(agentFilter)}</span><X size={12} aria-hidden="true" />
              </button>
            )}
            {paused && (
              <button type="button" className={css.pausedChip} data-testid="automation-resume"
                disabled={busy} onClick={() => pageAction(() => adapter.setGlobalPaused(false))}>
                {t('automation.globalPausedBanner')}
              </button>
            )}
          </div>
          <div className={css.actions}>
            <AiCreateSplitButton
              label={t('automation.action.new')}
              variant={editor ? 'default' : 'primary'}
              pill={true}
              disabled={unavailable || !snapshot || busy}
              menuAriaLabel={t('automation.action.createMenuAria')}
              primaryTestId="automation-new"
              menuButtonTestId="automation-create-menu"
              onPrimaryClick={chat}
              items={[
                { id: 'chat', icon: 'chat', label: t('automation.action.createInSession'), onSelect: chat, testId: 'automation-create-chat' },
                { id: 'manual', icon: 'manual', label: t('automation.action.createManual'), onSelect: manual, testId: 'automation-create-manual' },
              ]}
            />
            <AutomationMenu id="pageMenu" label={t('automation.action.more')} overlay={overlay} setOverlay={setOverlay}>
              <button type="button" role="menuitem" disabled={!snapshot || busy} data-testid="automation-pause-all"
                onClick={() => pageAction(() => adapter.setGlobalPaused(!paused))}>
                {paused ? <Play size={15} /> : <Pause size={15} />}{pauseLabel}
              </button>
              <button type="button" role="menuitem" disabled={busy} data-testid="automation-refresh"
                onClick={() => pageAction(() => adapter.refresh())}>
                <RefreshCw size={15} />{t('automation.action.refresh')}
              </button>
              <div className={css.stepper} role="group" aria-label={t('automation.action.maxConcurrency')}>
                <span>{t('automation.action.maxConcurrency')}</span>
                <SettingsButton size="sm" variant="default" disabled={busy || !snapshot || limit <= 1}
                  ariaLabel={`${t('automation.action.maxConcurrency')} −`} data-testid="automation-limit-minus"
                  onClick={() => void perform(() => adapter.setMaxConcurrency(limit - 1))}><Minus size={13} /></SettingsButton>
                <output>{limit}</output>
                <SettingsButton size="sm" variant="default" disabled={busy || !snapshot || limit >= 16}
                  ariaLabel={`${t('automation.action.maxConcurrency')} +`} data-testid="automation-limit-plus"
                  onClick={() => void perform(() => adapter.setMaxConcurrency(limit + 1))}><Plus size={13} /></SettingsButton>
              </div>
            </AutomationMenu>
          </div>
        </div>
        <div className={css.filters}>
          <div className={css.pills} role="group" aria-label={t('automation.filter.aria')}>
            {FILTERS.map(id => (
              <button key={id} type="button" aria-pressed={filter === id} data-testid={`automation-filter-${id}`}
                onClick={() => setFilter(id)}>
                {t(`automation.filter.${id}`)}
                {id === 'issues' && issues > 0 && <span className={css.count}>{issues}</span>}
              </button>
            ))}
          </div>
          <div className={css.search}>
            <Search size={14} aria-hidden="true" />
            <SettingsInput
              inputRef={searchRef}
              placeholder={t('automation.search.placeholder')}
              aria-label={t('automation.search.placeholder')}
              data-testid="automation-search"
              data-apsis-page-escape="when-empty"
              value={search}
              onChange={event => setSearch(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Escape' && search && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                  event.preventDefault()
                  event.stopPropagation()
                  setSearch('')
                }
              }}
            />
            {search && <button type="button" aria-label={t('automation.search.clear')}
              onClick={() => { setSearch(''); searchRef.current?.focus() }}><X size={14} /></button>}
          </div>
        </div>
        {(state.error || (error && !editor)) && <div className={css.error} role="alert">{state.error || error}</div>}
        {!editor && notice.visible && <span className={css.notice} role="status">{t('settings.common.saved')}</span>}
        <div ref={listRef} className={css.list} aria-busy={state.status === 'loading'}>
          {unavailable ? (
            <div className={css.empty}><h2>{t('triggers.unavailable.title')}</h2>{t('triggers.unavailable.desc')}</div>
          ) : !snapshot ? (
            <div className={css.empty} role="status">
              {state.status === 'error'
                ? <SettingsButton variant="default" onClick={() => pageAction(() => adapter.refresh())}>{t('settings.common.retry')}</SettingsButton>
                : t('settings.common.loading')}
            </div>
          ) : visible.length === 0 ? (
            <div className={css.empty} role="status">
              <Clock size={30} strokeWidth={1.4} aria-hidden="true" />
              <h2>{empty}</h2>
              {manualGuide && <>
                <span>{t('automation.empty.allDesc')}</span>
                <SettingsButton variant="default" data-testid="automation-empty-manual" disabled={busy} onClick={manual}>
                  {t('automation.action.createManual')}
                </SettingsButton>
              </>}
            </div>
          ) : (
            <ul className={css.rows}>
              {visible.map(rule => {
                const Icon = ICONS[rule.kind]
                const metadata = [
                  getAgentName(rule.agentId), summary(rule, t),
                  rule.enabled && rule.nextRunAt !== undefined && t('triggers.rules.nextRun', { time: formatAutomationTime(rule.nextRunAt).text }),
                ].filter(Boolean).join(' · ')
                return (
                  <li key={rule.id}>
                    <button type="button" className={css.row} data-rule-id={rule.id}
                      ref={selected?.id === rule.id ? rememberSelectedRow : undefined}
                      data-paused={!rule.enabled} aria-expanded={selected?.id === rule.id}
                      onClick={() => {
                        if (selected?.id !== rule.id) requestLeave(() => switchEditor({ ruleId: rule.id, initialAgent: rule.agentId }))
                      }}>
                      <Icon size={19} strokeWidth={1.6} aria-hidden="true" />
                      <span className={css.rowBody}>
                        <span className={css.rowTitle}>
                          <span title={rule.name}>{rule.name}</span>
                          {rule.running && <span className={css.pulse} role="img" aria-label={t('triggers.outcome.running')} />}
                          {!rule.enabled && <small>{t('automation.filter.paused')}</small>}
                          {hasIssue(rule) && <small className={css.failure} title={rule.lastError}>{t('automation.summary.failed')}</small>}
                          {rule.unreadCount > 0 && <small className={css.count} aria-label={t('triggers.rules.unreadBadge', { count: rule.unreadCount })}>{rule.unreadCount}</small>}
                        </span>
                        <span className={css.metadata} title={metadata}>{metadata}</span>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          {nativeSchedules.length > 0 && (
            <SettingsDisclosure muted className={css.native} data-testid="automation-native"
              label={t('automation.native.disclosure', { count: nativeSchedules.length })}>
              {nativeSchedules.map(item => (
                <div key={item.id} className={css.nativeRow}>
                  <span>{item.label || item.id}</span>
                  <span className={css.metadata}>{[
                    item.cron, !item.enabled && t('triggers.native.disabled'),
                    item.enabled && item.nextRunAt !== undefined && formatAutomationTime(item.nextRunAt).text,
                  ].filter(Boolean).join(' · ')}</span>
                  {item.sessionId && openSession && (
                    <SettingsButton variant="default" size="sm" onClick={() => requestLeave(() => openSession(item.sessionId!))}>
                      {t('triggers.rules.openSession')}
                    </SettingsButton>
                  )}
                </div>
              ))}
            </SettingsDisclosure>
          )}
        </div>
      </div>
      {editor && (!editor.ruleId || selected) && (
        <AutomationRuleDrawer
          key={editor.ruleId ? `edit-${editor.ruleId}` : 'create'}
          adapter={adapter}
          state={state}
          rule={selected}
          form={form}
          update={updateForm}
          dirty={dirty}
          busy={busy}
          saving={pending === 'save'}
          saved={notice.visible}
          error={error}
          overlay={overlay}
          setOverlay={setOverlay}
          onClose={close}
          onReset={() => selected
            ? switchEditor(dirty ? { ruleId: selected.id, initialAgent: selected.agentId } : null)
            : close()}
          onSave={save}
          onDeleted={() => switchEditor(null)}
          perform={perform}
          openSession={openSession && (id => requestLeave(() => openSession(id)))}
          t={t}
        />
      )}
    </section>
  )
}
