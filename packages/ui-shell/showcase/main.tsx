import '../src/styles/tokens.css'
import '../lib/fonts/fonts.css'
import './reset.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Batch4Showcase } from './Batch4Showcase.tsx'
import { Batch5Showcase } from './Batch5Showcase.tsx'
import { ShowcaseApp } from './ShowcaseApp.tsx'

const container = document.getElementById('root')
if (!container) {
  throw new Error('Showcase root container #root not found')
}

const batchParam =
  typeof window !== 'undefined'
    ? new URLSearchParams(window.location.search).get('batch')
    : null

createRoot(container).render(
  <StrictMode>
    {batchParam === '5' ? (
      <Batch5Showcase />
    ) : batchParam === '4' ? (
      <Batch4Showcase />
    ) : (
      <ShowcaseApp />
    )}
  </StrictMode>,
)
