import '../src/styles/tokens.css'
import '../lib/fonts/fonts.css'
import './reset.css'
import { StrictMode, type CSSProperties, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { Batch4Showcase } from './Batch4Showcase.tsx'
import { Batch5Showcase } from './Batch5Showcase.tsx'
import { Batch6Showcase } from './Batch6Showcase.tsx'
import { StarAtlasShowcase } from './StarAtlasShowcase.tsx'
import { ShowcaseApp } from './ShowcaseApp.tsx'

const container = document.getElementById('root')
if (!container) {
  throw new Error('Showcase root container #root not found')
}

const searchParams =
  typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null
const batchParam = searchParams?.get('batch') ?? null
const hideBatchPill =
  searchParams?.get('capture') === '1' || searchParams?.get('controls') === '0'

const BATCH_LINKS: readonly { readonly id: string | null; readonly label: string }[] = [
  { id: null, label: 'B1–3' },
  { id: '4', label: 'B4' },
  { id: '5', label: 'B5' },
  { id: '6', label: 'B6' },
  { id: 'atlas', label: '5D' },
]

const PILL_WRAP_STYLE: CSSProperties = {
  position: 'fixed',
  top: 'var(--apsis-space-2)',
  right: 'var(--apsis-space-3)',
  zIndex: 'var(--apsis-z-toast)' as unknown as number,
  display: 'inline-flex',
  alignItems: 'center',
  gap: 'var(--apsis-space-1)',
  padding: 'var(--apsis-space-1)',
  borderRadius: 'var(--apsis-radius-full)',
  background: 'var(--apsis-popover-fill)',
  boxShadow: 'var(--apsis-card-ring), var(--apsis-shadow-float)',
  fontFamily: 'var(--apsis-font-sans)',
  fontSize: 'var(--apsis-type-xs)',
  lineHeight: 'var(--apsis-leading-ui)',
}

function BatchSelectorPill({ currentBatch }: { readonly currentBatch: string | null }): ReactNode {
  if (hideBatchPill) return null
  const normalized =
    currentBatch === '4' || currentBatch === '5' || currentBatch === '6' || currentBatch === 'atlas'
      ? currentBatch
      : null

  return (
    <nav aria-label="Showcase batch selector" style={PILL_WRAP_STYLE} data-apsis-batch-pill="true">
      {BATCH_LINKS.map(item => {
        const active = normalized === item.id
        const href = item.id ? `?batch=${item.id}` : '?'
        return (
          <a
            key={item.label}
            href={href}
            aria-current={active ? 'page' : undefined}
            style={{
              padding: '0 var(--apsis-space-2)',
              height: 'var(--apsis-memory-swatch-size)',
              display: 'inline-flex',
              alignItems: 'center',
              borderRadius: 'var(--apsis-radius-full)',
              textDecoration: 'none',
              background: active ? 'var(--apsis-selected)' : 'transparent',
              color: active ? 'var(--apsis-text-strong)' : 'var(--apsis-text-muted)',
              boxShadow: active ? 'var(--apsis-card-ring)' : 'none',
            }}
          >
            {item.label}
          </a>
        )
      })}
    </nav>
  )
}

createRoot(container).render(
  <StrictMode>
    {batchParam === 'atlas' ? (
      <StarAtlasShowcase />
    ) : batchParam === '6' ? (
      <Batch6Showcase />
    ) : batchParam === '5' ? (
      <Batch5Showcase />
    ) : batchParam === '4' ? (
      <Batch4Showcase />
    ) : (
      <ShowcaseApp />
    )}
    <BatchSelectorPill currentBatch={batchParam} />
  </StrictMode>,
)
