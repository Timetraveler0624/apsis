import { MessagesSquare, Pause, Play, Trash2, X, Zap } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { SettingsBadge, SettingsButton } from '../settings/components/SettingsControls.js'
import { AutomationMenu, type AutomationOverlay } from './AutomationMenu.js'
import { AutomationRuleFields, type AutomationRuleFieldsProps } from './AutomationRuleFields.js'
import { validateRuleForm } from './rule-form.js'
import { formatAutomationTime } from './time.js'
import css from './ApsisAutomationPage.module.css'

interface DrawerProps extends AutomationRuleFieldsProps {
  readonly dirty: boolean
  readonly busy: boolean
  readonly saving: boolean
  readonly saved: boolean
  readonly error: string | null
  readonly overlay: AutomationOverlay
  readonly setOverlay: (layer: AutomationOverlay) => void
  readonly onClose: () => void
  readonly onReset: () => void
  readonly onSave: () => void
  readonly onDeleted: () => void
  readonly openSession?: (sessionId: string) => void
}

function RunHistory({ rule, state, t, openSession }: DrawerProps) {
  const runs = state.snapshot?.recentRuns
    .filter(run => run.ruleId === rule?.id)
    .map(run => ({ run, time: formatAutomationTime(run.startedAt) }))
    .sort((a, b) => b.time.timestamp - a.time.timestamp) ?? []
  if (!runs.length) return <div className={css.empty}>{t('automation.drawer.noRuns')}</div>
  return (
    <ol className={css.history}>
      {runs.map(({ run, time }) => (
        <li key={run.runId} data-run-id={run.runId}>
          <div className={css.between}>
            <SettingsBadge tone={run.outcome === 'failed' ? 'danger' : run.outcome === 'running' ? 'warm' : 'neutral'}>
              {t(`triggers.outcome.${run.outcome}`)}
            </SettingsBadge>
            <time dateTime={time.dateTime}>{time.text}</time>
          </div>
          {(run.error || run.summary) && <p className={run.error ? css.failure : undefined}>{run.error || run.summary}</p>}
          {run.sessionId && openSession && (
            <SettingsButton variant="default" size="sm" onClick={() => openSession(run.sessionId!)}>
              {t('triggers.rules.openSession')}
            </SettingsButton>
          )}
        </li>
      ))}
    </ol>
  )
}

export function AutomationRuleDrawer(props: DrawerProps) {
  const {
    adapter, rule, form, dirty, busy, saving, saved, error, t, overlay, setOverlay,
    onReset, onSave, onClose, onDeleted, openSession, perform,
  } = props
  const [tab, setTab] = useState<'rule' | 'runs'>('rule')
  const drawer = useRef<HTMLElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const tabId = useId()
  const deleting = overlay === 'delete'
  const discard = typeof overlay === 'object' && overlay?.discard
  const confirming = Boolean(deleting || discard)
  const invalid = validateRuleForm(form, t)
  const pausedLabel = t(rule?.enabled ? 'automation.drawer.pause' : 'automation.drawer.resume')
  const blocked = busy || rule?.running || confirming
  const creating = !rule

  useEffect(() => {
    if (confirming) cancel.current?.focus()
    else drawer.current?.focus({ preventScroll: true })
  }, [confirming])

  const confirm = () => {
    if (discard) {
      setOverlay(null)
      discard()
    } else if (deleting && rule) {
      void perform(async () => {
        await adapter.deleteRule(rule.id)
        onDeleted()
      })
    }
  }

  return (
    <aside className={css.drawer} ref={drawer} tabIndex={-1} data-testid="automation-drawer"
      aria-label={rule?.name ?? t('automation.action.createManual')}>
      <header className={css.drawerHeader}>
        {rule ? (
          <div role="tablist" className={css.tabs} aria-label={rule.name}
            onKeyDown={event => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
              event.preventDefault()
              const next = event.key === 'Home' || (event.key !== 'End' && tab === 'runs') ? 'rule' : 'runs'
              setTab(next)
              document.getElementById?.(`${tabId}-${next}`)?.focus()
            }}>
            {(['rule', 'runs'] as const).map(id => (
              <button key={id} type="button" role="tab" id={`${tabId}-${id}`}
                data-testid={`automation-tab-${id}`} aria-selected={id === tab} tabIndex={id === tab ? 0 : -1}
                aria-controls={`${tabId}-panel`} onClick={() => setTab(id)}>
                {t(id === 'rule' ? 'automation.drawer.tabRule' : 'automation.drawer.tabRuns')}
              </button>
            ))}
          </div>
        ) : <h2>{t('automation.action.createManual')}</h2>}
        <div className={css.actions}>
          {rule && (
            <>
              <SettingsButton variant="default" className={css.iconButton} ariaLabel={pausedLabel}
                title={dirty ? t('automation.drawer.unsaved') : pausedLabel}
                disabled={blocked || dirty} data-testid="automation-toggle"
                onClick={() => void perform(() => adapter.toggleRule(rule.id, !rule.enabled))}>
                {rule.enabled ? <Pause size={15} /> : <Play size={15} />}
              </SettingsButton>
              <AutomationMenu id="ruleMenu" label={t('automation.action.more')} overlay={overlay}
                setOverlay={setOverlay} disabled={confirming || busy}>
                <button type="button" role="menuitem" data-testid="automation-run" disabled={blocked || dirty}
                  onClick={() => { setOverlay(null); void perform(() => adapter.runNow(rule.id)) }}>
                  <Zap size={14} />{t('automation.drawer.runNow')}
                </button>
                {rule.sessionId && openSession && (
                  <button type="button" role="menuitem" data-testid="automation-linked-session"
                    onClick={() => { setOverlay(null); openSession(rule.sessionId!) }}>
                    <MessagesSquare size={14} />{t('automation.drawer.openSession')}
                  </button>
                )}
                <button type="button" role="menuitem" data-testid="automation-delete"
                  className={css.failure} disabled={blocked} onClick={() => setOverlay('delete')}>
                  <Trash2 size={14} />{t('automation.drawer.delete')}
                </button>
              </AutomationMenu>
            </>
          )}
          <SettingsButton variant="ghost" className={css.iconButton} data-testid="automation-close"
            ariaLabel={t('automation.drawer.close')} title={t('automation.drawer.close')} disabled={busy} onClick={onClose}>
            <X size={17} />
          </SettingsButton>
        </div>
      </header>
      {confirming && (
        <div className={css.confirm} role="alertdialog" aria-labelledby={`${tabId}-confirm`}>
          <span id={`${tabId}-confirm`}>{deleting
            ? t('automation.drawer.deleteConfirmText', { name: rule?.name })
            : t('automation.drawer.discardPrompt')}</span>
          <div className={css.actions}>
            <SettingsButton variant="ghost" size="sm" buttonRef={cancel} disabled={busy} onClick={() => setOverlay(null)}>
              {t('automation.drawer.cancel')}
            </SettingsButton>
            <SettingsButton variant="default" className={css.failure} size="sm" disabled={busy || (deleting && rule?.running)}
              data-testid="automation-confirm" onClick={confirm}>
              {t(deleting ? 'triggers.rules.deleteConfirm' : 'automation.drawer.reset')}
            </SettingsButton>
          </div>
        </div>
      )}
      {error && <div className={css.error} role="alert">{error}</div>}
      <div className={css.scroll} id={`${tabId}-panel`} role={rule ? 'tabpanel' : undefined}
        aria-labelledby={rule ? `${tabId}-${tab}` : undefined}>
        {tab === 'runs' ? <RunHistory {...props} /> : (
          <fieldset disabled={busy || confirming} className={css.fields}>
            <AutomationRuleFields {...props} />
          </fieldset>
        )}
      </div>
      {tab === 'rule' && (
        <footer className={css.footer}>
          <span role="status" className={saved ? css.notice : css.hint}>
            {saved ? t('settings.common.saved') : dirty ? invalid || t('automation.drawer.unsaved') : ''}
          </span>
          <div className={css.actions}>
            <SettingsButton variant="ghost" disabled={busy || confirming} onClick={onReset} data-testid="automation-cancel">
              {t(!creating && dirty ? 'automation.drawer.reset' : 'automation.drawer.cancel')}
            </SettingsButton>
            <SettingsButton variant="primary" disabled={!dirty || !!invalid || busy || confirming} data-testid="automation-save"
              onClick={onSave}>{t(saving ? 'automation.drawer.saving' : creating ? 'automation.drawer.create' : 'automation.drawer.save')}</SettingsButton>
          </div>
        </footer>
      )}
    </aside>
  )
}
