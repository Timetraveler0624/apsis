import React, { useState, useSyncExternalStore } from 'react'
import type { ApsisUiMode } from '../types.js'
import type { CoreInfraLocaleKey } from './locales.js'
import type { UiModeClientBridge } from './ui-mode-client.js'

export function ApsisOrbitalIcon({ size }: { readonly size: number }): React.ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      style={{ flex: 'none', display: 'block' }}
    >
      <ellipse
        cx="10"
        cy="10"
        rx="7.5"
        ry="4.2"
        transform="rotate(-28 10 10)"
        stroke="currentColor"
        strokeWidth="1.45"
      />
      <circle cx="10" cy="10" r="2.2" fill="currentColor" />
      <circle cx="15.4" cy="6.6" r="1.25" fill="currentColor" />
    </svg>
  )
}

export interface ReturnToApsisSidebarButtonProps {
  readonly wide?: boolean
}

export function createReturnToApsisSidebarButton(deps: {
  readonly bridge: UiModeClientBridge
  readonly t: (key: CoreInfraLocaleKey) => string
}): React.FC<ReturnToApsisSidebarButtonProps> {
  const { bridge, t } = deps

  const ReturnToApsisSidebarButton: React.FC<ReturnToApsisSidebarButtonProps> = (props) => {
    const uiState = useSyncExternalStore(bridge.subscribe, bridge.getState, bridge.getState)
    const [hovered, setHovered] = useState(false)
    const isWide = Boolean(props.wide)
    const label = uiState.switching ? t('uiMode.switching') : t('uiMode.returnToApsis')
    const tooltip = uiState.error
      ? `${t('uiMode.switchFailedPrefix')}: ${uiState.error}`
      : isWide
        ? t('uiMode.switchToApsisDesc')
        : label

    const hasError = uiState.error !== null
    const borderColor = hasError
      ? 'rgba(220, 80, 80, 0.55)'
      : 'var(--dsw-alias-border-def, rgba(128, 128, 128, 0.24))'
    const background = hovered && !uiState.switching
      ? 'var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.16))'
      : 'var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.08))'

    const sharedStyle: React.CSSProperties = {
      boxSizing: 'border-box',
      border: `1px solid ${borderColor}`,
      borderRadius: 'var(--dsw-radius-md, 12px)',
      background,
      color: 'var(--dsw-alias-label-primary, inherit)',
      fontFamily: 'inherit',
      cursor: uiState.switching ? 'wait' : 'pointer',
      opacity: uiState.switching ? 0.65 : 1,
      transition: 'background-color 140ms ease, border-color 140ms ease, opacity 140ms ease',
    }

    const buttonStyle: React.CSSProperties = isWide
      ? {
          ...sharedStyle,
          display: 'flex',
          alignItems: 'center',
          gap: 'var(--dsh-sidebar-label-gap, 8px)',
          width: '100%',
          minWidth: 0,
          height: '38px',
          margin: '4px 0 2px',
          padding: '0 12px',
          fontSize: '13px',
          fontWeight: 500,
          lineHeight: '20px',
          textAlign: 'left',
        }
      : {
          ...sharedStyle,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          flex: 'none',
          width: '36px',
          height: '36px',
          margin: '4px 0',
          padding: 0,
        }

    return (
      <button
        type="button"
        data-apsis-return-btn="sidebar"
        data-apsis-sidebar-wide={isWide ? 'true' : 'false'}
        disabled={uiState.switching}
        aria-busy={uiState.switching || undefined}
        aria-label={label}
        title={tooltip}
        style={buttonStyle}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onClick={() => {
          void bridge.switchMode('apsis')
        }}
      >
        <ApsisOrbitalIcon size={isWide ? 16 : 18} />
        {isWide && (
          <span
            style={{
              flex: 1,
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {label}
          </span>
        )}
        {isWide && hasError && (
          <span
            aria-hidden="true"
            style={{
              flex: 'none',
              width: '6px',
              height: '6px',
              borderRadius: '50%',
              background: '#e05252',
            }}
          />
        )}
      </button>
    )
  }

  return ReturnToApsisSidebarButton
}

export interface UiModeSettingsBannerProps {
  readonly bridge: UiModeClientBridge
  readonly t: (key: CoreInfraLocaleKey) => string
  readonly cardStyle: React.CSSProperties
  readonly onClose?: () => void
}

export const UiModeSettingsBanner: React.FC<UiModeSettingsBannerProps> = ({
  bridge,
  t,
  cardStyle,
  onClose,
}) => {
  const uiModeState = useSyncExternalStore(bridge.subscribe, bridge.getState, bridge.getState)
  const isApsisMode = uiModeState.mode === 'apsis'
  const targetUiMode: ApsisUiMode = isApsisMode ? 'native' : 'apsis'
  const uiModeActionLabel = uiModeState.switching
    ? t('uiMode.switching')
    : isApsisMode
      ? t('uiMode.bannerSwitchToNative')
      : t('uiMode.bannerSwitchToApsis')

  const handleUiModeSwitch = async (): Promise<void> => {
    onClose?.()
    await bridge.switchMode(targetUiMode)
  }

  return (
    <section style={cardStyle} data-apsis-ui-mode-banner="true">
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '16px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ minWidth: 0, flex: '1 1 240px' }}>
          <h3 style={{ margin: '0 0 4px', fontSize: '14px', fontWeight: 600 }}>
            {t('uiMode.sectionTitle')}
          </h3>
          <div style={{ fontSize: '13px', opacity: 0.9 }}>
            {t('uiMode.currentModeLabel')}:{' '}
            <strong>{isApsisMode ? t('uiMode.modeApsis') : t('uiMode.modeNative')}</strong>
          </div>
          <div style={{ fontSize: '12px', opacity: 0.72, marginTop: '4px' }}>
            {isApsisMode ? t('uiMode.switchToNativeDesc') : t('uiMode.switchToApsisDesc')}
          </div>
        </div>
        <button
          type="button"
          data-apsis-ui-mode-action={targetUiMode}
          disabled={uiModeState.switching}
          aria-busy={uiModeState.switching || undefined}
          onClick={() => {
            void handleUiModeSwitch()
          }}
          style={{
            flex: 'none',
            display: 'inline-flex',
            alignItems: 'center',
            gap: '8px',
            padding: '8px 14px',
            borderRadius: '8px',
            border: '1px solid var(--dsw-alias-border-def, rgba(128, 128, 128, 0.3))',
            background: 'var(--dsw-alias-state-business-primary, #3b82f6)',
            color: '#ffffff',
            fontFamily: 'inherit',
            fontSize: '13px',
            fontWeight: 500,
            cursor: uiModeState.switching ? 'wait' : 'pointer',
            opacity: uiModeState.switching ? 0.65 : 1,
          }}
        >
          <ApsisOrbitalIcon size={15} />
          <span>{uiModeActionLabel}</span>
        </button>
      </div>
      {uiModeState.error && (
        <div
          role="alert"
          data-apsis-ui-mode-error="true"
          style={{
            marginTop: '12px',
            padding: '8px 12px',
            borderRadius: '8px',
            fontSize: '12px',
            border: '1px solid rgba(220, 80, 80, 0.35)',
            background: 'rgba(220, 80, 80, 0.08)',
          }}
        >
          <span
            style={{
              display: 'inline-block',
              width: 7,
              height: 7,
              borderRadius: '50%',
              background: '#e05252',
              marginRight: 8,
            }}
          />
          <strong>{t('uiMode.switchFailedPrefix')}:</strong> {uiModeState.error}
        </div>
      )}
    </section>
  )
}
