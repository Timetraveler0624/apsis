import { useState, type ReactNode } from 'react'
import type { DesktopUpdateSource, DesktopUpdateState } from '../../../desktop-updates.js'
import type { ShellTranslate } from '../../i18n.js'
import { updateAction, type DesktopUpdates } from '../../updates/desktop-updates.js'
import { SettingsButton, SettingsCard, SettingsRow, SettingsSegment, SettingsToggle } from './SettingsControls.js'
import css from './OpsSections.module.css'

function statusLabel({ status, version, percent }: DesktopUpdateState, t: ShellTranslate): string {
  switch (status) {
    case 'idle': return ''
    case 'disabled': return t('update.disabled')
    case 'checking': return t('update.checking')
    case 'up-to-date': return t('update.latest')
    case 'downloading': return t('update.downloading', { version, percent })
    case 'verifying': return t('update.verifying')
    case 'ready': return t('update.ready', { version })
    case 'manual-download': return t('update.available', { version })
    case 'installing': return t('update.installing')
    case 'check-error': return t('update.checkError')
    case 'install-error': return t('update.installError')
  }
}

export function AppUpdatesCard({ updates, t }: {
  readonly updates?: DesktopUpdates
  readonly t: ShellTranslate
}): ReactNode {
  const [failed, setFailed] = useState(false)
  if (!updates) return null
  const { bridge, state } = updates
  const disabled = state.status === 'disabled'
  const busy = ['checking', 'downloading', 'verifying', 'installing'].includes(state.status)
  const action = updateAction(updates, t)
  const status = failed ? t('settings.common.errorPrefix') : statusLabel(state, t)
  const sourceValue: DesktopUpdateSource =
    state.source === 'mirror' || state.source === 'github' ? state.source : 'auto'
  const sourceOptions = [
    { value: 'auto' as const, label: t('update.sourceAuto') },
    { value: 'mirror' as const, label: t('update.sourceMirror') },
    { value: 'github' as const, label: t('update.sourceGithub') },
  ]
  const run = async (operation: () => Promise<unknown>) => {
    setFailed(false)
    try {
      await operation()
    } catch {
      setFailed(true)
    }
  }
  return (
    <SettingsCard
      title={t('update.settings')}
      data-testid="settings-app-updates"
      actions={!disabled && (
        <SettingsButton
          size="sm"
          variant={state.status === 'ready' ? 'primary' : 'default'}
          data-testid="settings-update-action"
          disabled={!action}
          onClick={() => { if (action) void run(action.run) }}
        >
          {action?.label ?? t(state.status === 'installing' ? 'update.restart' : 'update.check')}
        </SettingsButton>
      )}
    >
      <SettingsRow
        label={t('update.currentVersion')}
        control={<span data-testid="settings-current-version">v{state.currentVersion.replace(/^v/i, '')}</span>}
      />
      <SettingsRow
        label={t('update.autoCheck')}
        control={
          <SettingsToggle
            ariaLabel={t('update.autoCheck')}
            data-testid="settings-auto-check-updates"
            checked={state.autoCheck}
            disabled={disabled || state.status === 'installing'}
            onChange={value => { void run(() => bridge.setAutoCheckUpdates(value)) }}
          />
        }
      />
      {typeof bridge.setUpdateSource === 'function' && (
        <SettingsRow
          label={t('update.source')}
          helpTip={t('update.sourceTip')}
          control={
            <SettingsSegment
              compact
              ariaLabel={t('update.source')}
              data-testid="settings-update-source"
              value={sourceValue}
              options={sourceOptions}
              disabled={disabled || busy}
              onChange={value => { void run(() => bridge.setUpdateSource(value)) }}
            />
          }
        />
      )}
      {status && (
        <div className={css.updateStatus} role="status" title={status} data-testid="settings-update-status">
          {status}
        </div>
      )}
    </SettingsCard>
  )
}
