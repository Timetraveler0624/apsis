import { HelpCircle } from 'lucide-react'
import { useId, useState, type ReactNode } from 'react'
import css from './FieldHelpTip.module.css'

export interface FieldHelpTipProps {
  readonly text: string
  readonly 'data-testid'?: string
}

/**
 * Compact inline `?` help icon that reveals secondary field guidance on hover or focus,
 * keeping forms clean without stacking persistent explanatory fine print.
 */
export function FieldHelpTip({ text, 'data-testid': testId }: FieldHelpTipProps): ReactNode {
  const tipId = useId()
  const [pinnedOpen, setPinnedOpen] = useState(false)

  return (
    <span className={css.wrap} onMouseLeave={() => setPinnedOpen(false)}>
      <button
        type="button"
        className={css.trigger}
        aria-label={text}
        aria-describedby={tipId}
        data-testid={testId}
        onClick={() => setPinnedOpen(prev => !prev)}
        onBlur={() => setPinnedOpen(false)}
      >
        <HelpCircle size={13} strokeWidth={1.7} aria-hidden="true" />
      </button>
      <span
        id={tipId}
        role="tooltip"
        className={pinnedOpen ? `${css.bubble} ${css.bubbleOpen}` : css.bubble}
      >
        {text}
      </span>
    </span>
  )
}
