import '../src/styles/tokens.css'
import '../lib/fonts/fonts.css'
import './reset.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Batch4Showcase } from './Batch4Showcase.tsx'
import { ShowcaseApp } from './ShowcaseApp.tsx'

const container = document.getElementById('root')
if (!container) {
  throw new Error('Showcase root container #root not found')
}

const isBatch4 =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('batch') === '4'

createRoot(container).render(
  <StrictMode>
    {isBatch4 ? <Batch4Showcase /> : <ShowcaseApp />}
  </StrictMode>,
)
