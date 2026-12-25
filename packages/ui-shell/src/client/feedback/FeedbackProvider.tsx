import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { ShellTranslate } from '../i18n.js'
import type { ApsisSettingsAdapter } from '../settings/types.js'
import type { BtwInputTriggerContextLike } from '../chat/register-btw-trigger.js'
import { readApsisClients } from '../chat/apsis-stores.js'
import {
  FeedbackContext, feedbackDiagnostics, type createFeedbackBridge,
  type FeedbackRequest, type OpenFeedback,
} from './entries.js'
import { FeedbackDialog } from './FeedbackDialog.js'

interface Props {
  ctx: BtwInputTriggerContextLike
  settings: ApsisSettingsAdapter
  bridge: ReturnType<typeof createFeedbackBridge>
  t: ShellTranslate
  children: ReactNode
}

/** One editor above all panels. Navigation and reconnects do not reset a review in progress. */
export function FeedbackProvider({ ctx, settings, bridge, t, children }: Props): ReactNode {
  const [view, setView] = useState<{ current: FeedbackRequest; next?: FeedbackRequest; key: number }>()
  const open = useCallback<OpenFeedback>(request => {
    setView(prev => prev ? { ...prev, next: request } : { current: request, key: 0 })
  }, [])

  useEffect(() => bridge.subscribe(open), [bridge, open])

  return (
    <FeedbackContext.Provider value={open}>
      {children}
      {view && (
        <FeedbackDialog
          key={view.key}
          request={view.current}
          redaction={readApsisClients(ctx).coreInfra?.store.getSnapshot()?.feedbackRedaction}
          diagnostics={feedbackDiagnostics(ctx, view.current, settings.appearance.locale.getSnapshot().active)}
          settings={settings.plugins}
          t={t}
          pending={!!view.next}
          onLoad={() => setView(prev => prev?.next ? { current: prev.next, key: prev.key + 1 } : prev)}
          onKeep={() => setView(prev => prev && { ...prev, next: undefined })}
          onClose={() => setView(undefined)}
        />
      )}
    </FeedbackContext.Provider>
  )
}
