import { useEffect, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { ShellTranslate } from '../i18n.js'
import type { ApsisOnboardingController } from './onboarding-store.js'
import css from './FirstChatStarters.module.css'

const starters = [
  ['onboarding.starters.intro', 'M12 2c1.4 7.1 2.9 8.6 10 10-7.1 1.4-8.6 2.9-10 10-1.4-7.1-2.9-8.6-10-10C9.1 10.6 10.6 9.1 12 2Z'],
  ['onboarding.starters.cook', 'M2 11h20c-.9 5.4-4.4 8-10 8s-9.1-2.6-10-8Zm7 10h6M9 8c2-2-2-3 0-5m6 5c2-2-2-3 0-5'],
  ['onboarding.starters.chat', 'M20.8 14A9 9 0 0 1 10 3.2 9 9 0 1 0 20.8 14ZM17 3v6m-3-3h6'],
] as const

interface DraftSpan {
  readonly start: number
  readonly end: number
  readonly draftRev: number
}

export interface StarterEditor {
  captureInsertion?(): DraftSpan
  insertText?(text: string, span: DraftSpan): boolean
}

// Use the editor's revision guard and native paste undo step. No submit capability.
export function prefillFirstChat(
  text: string,
  actions: StarterEditor,
  editor: Pick<HTMLElement, 'focus'>,
): boolean {
  const span = actions.captureInsertion?.()
  if (!span || span.start !== 0 || span.end !== 0 || !actions.insertText) return false
  editor.focus()
  return actions.insertText(text, span)
}

interface FirstChatProps {
  readonly controller: ApsisOnboardingController
  readonly sessionId: string
  readonly blank: boolean
  readonly running: boolean
  readonly occupied: boolean
  readonly card: HTMLElement
  readonly actions: StarterEditor
  readonly t: ShellTranslate
}

export function FirstChatStarters({
  controller, sessionId, blank, running, occupied, card, actions, t,
}: FirstChatProps): ReactNode {
  const store = controller.store
  const firstSession = useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot().firstChatSessionId,
    () => undefined,
  )
  // Starting elsewhere also ends the first-use window. Returning to the original
  // empty composer must not bring suggestions back after another conversation.
  useEffect(() => {
    if (firstSession && (!blank || running)) controller.dismissFirstChat(firstSession)
  }, [controller, firstSession, blank, running])

  if (sessionId !== firstSession || !blank || running || occupied) return null
  // Share the composer's flex column, including its responsive width and scroll area.
  const column = card.parentElement
  if (!column) return null

  return createPortal(
    <div className={css.starters} data-apsis-first-chat="true">
      {starters.map(([key, icon]) => {
        const text = t(key)
        return (
          <button
            key={key}
            type="button"
            className={css.starter}
            onClick={() => {
              const editor = card.querySelector<HTMLElement>('[data-composer-input="true"]')
              if (!editor || editor.textContent?.trim() || !card.isConnected) return
              prefillFirstChat(text, actions, editor)
            }}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d={icon} />
            </svg>
            {text}
          </button>
        )
      })}
    </div>,
    column,
  )
}
