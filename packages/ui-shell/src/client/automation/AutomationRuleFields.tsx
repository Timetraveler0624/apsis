import { Plus } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import type { ApsisTriggerRuleViewLike as Rule } from '../chat/apsis-stores.js'
import type { ShellTranslate } from '../i18n.js'
import {
  SettingsButton, SettingsCheckbox, SettingsDisclosure, SettingsInput, SettingsSelect,
  SettingsToggle, settingsControlsCss, useTransientSavedNotice,
} from '../settings/components/SettingsControls.js'
import type { SettingsTriggersSectionAdapter, SettingsTriggersState } from '../settings/types.js'
import {
  canPickLocalDirectory, canPickLocalFile, pickLocalDirectory, pickLocalFile,
} from '../shared/local-path-picker.js'
import { CHANNELS, orderedChannels, parsePaths, type RuleFormState } from './rule-form.js'
import { changeScheduleFrequency, FREQUENCIES, WEEKDAYS, type SchedulePreset, type Weekday } from './schedule-preset.js'
import { HEARTBEAT_MIN_MS, minimumMinutes, SCHEDULE_MIN_MS, SCRIPT_MIN_MS } from './time.js'
import css from './ApsisAutomationPage.module.css'

const KINDS = ['schedule', 'heartbeat', 'script_probe', 'file_watch', 'webhook', 'presence_return'] as const

export interface AutomationRuleFieldsProps {
  readonly adapter: SettingsTriggersSectionAdapter
  readonly state: SettingsTriggersState
  readonly rule?: Rule
  readonly form: RuleFormState
  readonly update: (partial: Partial<RuleFormState>) => void
  readonly perform: (action: () => Promise<void>) => Promise<void>
  readonly t: ShellTranslate
}

function Field({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return <label className={css.field}><span>{label}</span>{children}</label>
}

function ScheduleFields({ form: { schedule }, update, t }: AutomationRuleFieldsProps) {
  const { frequency, time, weekdays, interval, unit, cron } = schedule
  const change = (partial: Partial<SchedulePreset>) => update({ schedule: { ...schedule, ...partial } })
  const toggleWeekday = (day: Weekday) => {
    change({ weekdays: weekdays.includes(day) ? weekdays.filter(d => d !== day) : [...weekdays, day].sort() })
  }
  return (
    <>
      <div className={css.grid}>
        <Field label={t('automation.schedule.frequency')}>
          <SettingsSelect data-testid="automation-frequency" value={frequency}
            onChange={event => update({ schedule: changeScheduleFrequency(schedule, event.target.value as SchedulePreset['frequency']) })}>
            {FREQUENCIES.map(value => <option key={value} value={value}>{t(`automation.schedule.${value}`)}</option>)}
          </SettingsSelect>
        </Field>
        {frequency !== 'interval' && frequency !== 'custom' && (
          <Field label={t('automation.schedule.time')}>
            <SettingsInput required type="time" value={time} data-testid="automation-time"
              onChange={event => change({ time: event.target.value })} />
          </Field>
        )}
        {frequency === 'interval' && (
          <div className={css.field}>
            <span>{t('automation.schedule.every')}</span>
            <div className={css.inline}>
              <SettingsInput type="number" required min={unit === 'minutes' ? minimumMinutes(SCHEDULE_MIN_MS) : 0}
                step="any" aria-label={t('automation.schedule.every')}
                data-testid="automation-interval" value={interval} onChange={event => change({ interval: event.target.value })} />
              <SettingsSelect value={unit} data-testid="automation-unit" aria-label={t('automation.schedule.unit')}
                onChange={event => change({ unit: event.target.value as SchedulePreset['unit'] })}>
                <option value="minutes">{t('automation.schedule.unitMinutes')}</option>
                <option value="hours">{t('automation.schedule.unitHours')}</option>
              </SettingsSelect>
            </div>
          </div>
        )}
      </div>
      {frequency === 'weekly' && (
        <div className={css.field}>
          <span>{t('automation.schedule.weekdaysLabel')}</span>
          <div className={css.weekdays} role="group" aria-label={t('automation.schedule.weekdaysLabel')}>
            {WEEKDAYS.map(day => (
              <button type="button" key={day} aria-pressed={weekdays.includes(day)}
                data-testid={`automation-day-${day}`} onClick={() => toggleWeekday(day)}>
                {t(`automation.schedule.day.${day}`)}
              </button>
            ))}
          </div>
        </div>
      )}
      {frequency === 'custom' && (
        <Field label={t('triggers.form.cron')}>
          <SettingsInput required mono value={cron} placeholder={t('triggers.form.cronPlaceholder')}
            data-testid="automation-cron" onChange={event => change({ cron: event.target.value })} />
          <small>{t('automation.schedule.cronHint')}</small>
        </Field>
      )}
    </>
  )
}

function WebhookFields({ adapter, rule, t, perform }: AutomationRuleFieldsProps) {
  const [token, setToken] = useState<string>()
  const copied = useTransientSavedNotice()
  if (!rule?.webhook) return <span className={css.hint}>{t('automation.drawer.webhookCreateHint')}</span>
  const address = (typeof window === 'undefined' ? '' : window.location?.origin ?? '') + rule.webhook.endpointPath
  return (
    <>
      <div className={css.field}>
        <span>{t('triggers.rules.webhookEndpoint')}</span>
        <code>{address}</code>
        <code data-testid="automation-webhook-token">{token
          ? t('triggers.rules.tokenRevealed', { token })
          : t('triggers.rules.webhookToken', { preview: rule.webhook.tokenPreview })}</code>
      </div>
      <div className={css.buttonRow}>
        <SettingsButton size="sm" variant="default" data-testid="automation-webhook-copy"
          onClick={() => void perform(async () => {
            if (!navigator.clipboard?.writeText) throw new Error(t('header.session.copyClipboardFailed'))
            await navigator.clipboard.writeText(address)
            copied.notifySaved()
          })}>{t('automation.drawer.copyAddress')}</SettingsButton>
        <SettingsButton size="sm" variant="default" data-testid="automation-webhook-reveal"
          onClick={() => {
            if (token) setToken(undefined)
            else void perform(async () => setToken(await adapter.revealWebhookToken(rule.id)))
          }}>{t(token ? 'automation.drawer.hideToken' : 'triggers.rules.revealToken')}</SettingsButton>
        <SettingsButton size="sm" variant="default" data-testid="automation-webhook-rotate"
          onClick={() => void perform(async () => setToken(await adapter.rotateWebhookToken(rule.id)))}>
          {t('triggers.rules.rotateToken')}
        </SettingsButton>
        {copied.visible && <span className={css.hint} role="status">{t('triggers.rules.tokenCopied')}</span>}
      </div>
    </>
  )
}

type PathField = 'cwd' | 'scriptPath' | 'watchPathsText' | 'outputDirExcludeText'

function PathPicker({ field, form, update, perform, t, locked }: Pick<AutomationRuleFieldsProps, 'form' | 'update' | 'perform' | 't'> & {
  readonly field: PathField
  readonly locked?: boolean
}) {
  const file = field === 'scriptPath'
  const multiple = field === 'watchPathsText' || field === 'outputDirExcludeText'
  const showPicker = file ? canPickLocalFile() : canPickLocalDirectory()
  const label = t(file ? 'triggers.form.scriptPath' : field === 'cwd' ? 'triggers.form.cwd'
    : field === 'watchPathsText' ? 'triggers.form.watchPaths' : 'triggers.form.outputDirExclude')
  const pick = async () => {
    const result = await (file ? pickLocalFile() : pickLocalDirectory())
    if (result.canceled) return
    if (!result.ok || !result.path) throw new Error(result.error?.trim() || t('automation.picker.failed'))
    const value = multiple ? parsePaths(`${form[field]}\n${result.path}`).join('\n') : result.path
    update({ [field]: value })
  }
  const picker = showPicker && (
    <SettingsButton variant="default" size="sm" disabled={locked}
      data-testid={`automation-pick-${field}`} onClick={() => void perform(pick)}>
      {multiple && <Plus size={13} aria-hidden="true" />}
      {t(file ? 'automation.picker.pickFile' : multiple ? 'automation.picker.addDir' : 'automation.picker.pickDir')}
    </SettingsButton>
  )
  return (
    <div className={css.field}>
      <div className={css.between}><span>{label}</span>{multiple && picker}</div>
      {multiple ? (
        <textarea aria-label={label} className={settingsControlsCss.input} rows={3}
          data-testid={`automation-${field}`} required={field === 'watchPathsText'}
          placeholder={field === 'watchPathsText' ? t('triggers.form.watchPathsPlaceholder') : undefined}
          value={form[field]} onChange={event => update({ [field]: event.target.value })} />
      ) : (
        <div className={css.inline}>
          <SettingsInput aria-label={label} disabled={locked} required={file} data-testid={`automation-${field}`}
            value={form[field]} placeholder={t(file ? 'triggers.form.scriptPathPlaceholder' : 'triggers.form.cwdPlaceholder')}
            onChange={event => update({ [field]: event.target.value })} />
          {picker}
        </div>
      )}
    </div>
  )
}

export function AutomationRuleFields(props: AutomationRuleFieldsProps) {
  const { form, rule, state: { agents }, update, t } = props
  const locked = Boolean(rule?.sessionId)
  const numeric = (
    field: 'heartbeatMinMinutes' | 'heartbeatMaxMinutes' | 'avoidRecentChatMinutes'
      | 'scriptIntervalMinutes' | 'scriptTimeoutSec' | 'debounceMs' | 'presenceMinAwayMinutes'
      | 'presenceCooldownMinutes' | 'maxRunsPerDay' | 'cooldownMinutes',
    label: string,
    min: number,
  ) => (
    <Field label={label}>
      <SettingsInput type="number" min={min} step={field === 'maxRunsPerDay' || field === 'debounceMs' ? 1 : 'any'}
        required={field !== 'cooldownMinutes'} value={form[field]} data-testid={`automation-${field}`}
        onChange={event => update({ [field]: event.target.value })} />
    </Field>
  )
  const toggle = (field: 'quietHoursEnabled' | 'dailyBudgetEnabled', label: string) => (
    <div className={css.between}>
      <span>{label}</span>
      <SettingsToggle checked={form[field]} ariaLabel={label} data-testid={`automation-${field}`}
        onChange={checked => update({ [field]: checked })} />
    </div>
  )
  const conditions = (): ReactNode => {
    switch (form.kind) {
      case 'schedule': return <ScheduleFields {...props} />
      case 'heartbeat': return (
        <div className={css.grid}>
          {numeric('heartbeatMinMinutes', t('triggers.form.heartbeatMin'), minimumMinutes(HEARTBEAT_MIN_MS))}
          {numeric('heartbeatMaxMinutes', t('triggers.form.heartbeatMax'), minimumMinutes(HEARTBEAT_MIN_MS))}
          {numeric('avoidRecentChatMinutes', t('triggers.form.avoidRecentChat'), 0)}
        </div>
      )
      case 'script_probe': return (
        <>
          <Field label={t('triggers.form.scriptRuntime')}>
            <SettingsSelect value={form.scriptRuntime} data-testid="automation-script-runtime"
              onChange={event => update({ scriptRuntime: event.target.value as RuleFormState['scriptRuntime'] })}>
              <option value="node">Node.js</option>
              <option value="python">Python</option>
            </SettingsSelect>
          </Field>
          <PathPicker {...props} field="scriptPath" />
          <div className={css.grid}>
            {numeric('scriptIntervalMinutes', t('triggers.form.intervalMinutes'), minimumMinutes(SCRIPT_MIN_MS))}
            {numeric('scriptTimeoutSec', t('triggers.form.scriptTimeoutSec'), 0.5)}
          </div>
        </>
      )
      case 'file_watch': return (
        <>
          <PathPicker {...props} field="watchPathsText" />
          {numeric('debounceMs', t('triggers.form.debounceMs'), 100)}
          <PathPicker {...props} field="outputDirExcludeText" />
        </>
      )
      case 'webhook': return <WebhookFields {...props} />
      case 'presence_return': return (
        <div className={css.grid}>
          {numeric('presenceMinAwayMinutes', t('triggers.form.presenceMinAway'), 1)}
          {numeric('presenceCooldownMinutes', t('triggers.form.presenceCooldown'), 1)}
        </div>
      )
    }
  }

  return (
    <>
      <Field label={t('triggers.form.name')}>
        <SettingsInput className={css.nameInput} required value={form.name} data-testid="automation-name"
          placeholder={t('triggers.form.namePlaceholder')} onChange={event => update({ name: event.target.value })} />
      </Field>
      <Field label={t('triggers.form.prompt')}>
        <textarea className={settingsControlsCss.input} rows={4} required value={form.prompt} data-testid="automation-prompt"
          placeholder={t('triggers.form.promptPlaceholder')} onChange={event => update({ prompt: event.target.value })} />
      </Field>
      <div className={css.group}>
        <div className={`${css.grid} ${css.assignment}`}>
          <Field label={t('triggers.form.agent')}>
            <SettingsSelect disabled={locked} value={form.agentId} data-testid="automation-agent"
              onChange={event => update({ agentId: event.target.value })}>
              {!agents.some(a => a.agentId === form.agentId) && <option value={form.agentId}>{form.agentId}</option>}
              {agents.map(a => <option key={a.agentId} value={a.agentId}>{a.displayName || a.agentId}</option>)}
            </SettingsSelect>
          </Field>
          {rule ? (
            <div className={css.field}>
              <span>{t('triggers.form.kind')}</span>
              <span className={css.readonlyKind}>{t(`triggers.kind.${rule.kind}`)}</span>
            </div>
          ) : (
            <Field label={t('triggers.form.kind')}>
              <SettingsSelect value={form.kind} data-testid="automation-kind"
                onChange={event => update({ kind: event.target.value as Rule['kind'] })}>
                {KINDS.map(kind => <option key={kind} value={kind}>{t(`triggers.kind.${kind}`)}</option>)}
              </SettingsSelect>
            </Field>
          )}
        </div>
        {locked && <small className={css.hint}>{t('automation.drawer.sessionLocked')}</small>}
      </div>
      <div className={css.group}>{conditions()}</div>
      <SettingsDisclosure label={t('automation.drawer.advancedOptions')} data-testid="automation-advanced">
        <div className={css.advanced}>
          <Field label={t('triggers.form.description')}>
            <SettingsInput value={form.description} placeholder={t('triggers.form.descriptionPlaceholder')}
              data-testid="automation-description" onChange={event => update({ description: event.target.value })} />
          </Field>
          <PathPicker {...props} field="cwd" locked={locked} />
          <div className={css.grid}>
            <Field label={t('triggers.form.mode')}>
              <SettingsSelect disabled={locked} value={form.mode} data-testid="automation-mode"
                onChange={event => update({ mode: event.target.value as Rule['mode'] })}>
                {(['chat', 'task', 'creator', 'custom'] as const).map(mode =>
                  <option key={mode} value={mode}>{t(`chat.mode.${mode}`)}</option>)}
              </SettingsSelect>
            </Field>
            <Field label={t('triggers.form.contextMode')}>
              <SettingsSelect value={form.contextMode} data-testid="automation-context"
                onChange={event => update({ contextMode: event.target.value as Rule['contextMode'] })}>
                <option value="continuous">{t('triggers.contextMode.continuous')}</option>
                <option value="stateless">{t('triggers.contextMode.stateless')}</option>
              </SettingsSelect>
            </Field>
            <Field label={t('triggers.form.memoryMode')}>
              <SettingsSelect disabled={locked} value={form.memoryMode} data-testid="automation-memory"
                onChange={event => update({ memoryMode: event.target.value as RuleFormState['memoryMode'] })}>
                <option value="write">{t('chat.memory.mode.write')}</option>
                <option value="read_only">{t('chat.memory.mode.readonly')}</option>
                <option value="off">{t('chat.memory.mode.incognito')}</option>
              </SettingsSelect>
            </Field>
          </div>
          <div className={css.group} role="group" aria-label={t('automation.drawer.channels')}>
            <span>{t('automation.drawer.channels')}</span>
            {CHANNELS.map(([id, key]) => (
              <SettingsCheckbox key={id} checked={form.channels.includes(id)} label={t(key)}
                data-testid={`automation-channel-${id}`}
                disabled={form.channels.length === 1 && form.channels.includes(id)}
                onChange={checked => update({
                  channels: orderedChannels(checked ? [...form.channels, id] : form.channels.filter(c => c !== id)),
                })} />
            ))}
          </div>
          {toggle('quietHoursEnabled', t('triggers.form.quietHours'))}
          {form.quietHoursEnabled && (
            <div className={css.grid}>
              <Field label={t('triggers.form.quietStart')}>
                <SettingsInput required type="time" value={form.quietStart}
                  onChange={event => update({ quietStart: event.target.value })} />
              </Field>
              <Field label={t('triggers.form.quietEnd')}>
                <SettingsInput required type="time" value={form.quietEnd}
                  onChange={event => update({ quietEnd: event.target.value })} />
              </Field>
            </div>
          )}
          {toggle('dailyBudgetEnabled', t('triggers.form.dailyBudget'))}
          {form.dailyBudgetEnabled && numeric('maxRunsPerDay', t('triggers.form.maxRunsPerDay'), 1)}
          <div className={css.grid}>
            {numeric('cooldownMinutes', t('triggers.form.cooldownMinutes'), 0)}
            <Field label={t('triggers.form.policyMode')}>
              <SettingsSelect value={form.policyMode} data-testid="automation-policy"
                onChange={event => update({ policyMode: event.target.value as RuleFormState['policyMode'] })}>
                {(['convenient', 'strict', 'custom'] as const).map(mode =>
                  <option key={mode} value={mode}>{t(`triggers.policyMode.${mode}`)}</option>)}
              </SettingsSelect>
            </Field>
          </div>
        </div>
      </SettingsDisclosure>
    </>
  )
}
