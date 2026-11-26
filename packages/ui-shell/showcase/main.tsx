import '../src/styles/tokens.css'
import '../lib/fonts/fonts.css'
import './reset.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ShowcaseApp } from './ShowcaseApp.tsx'

const container = document.getElementById('root')
if (!container) {
  throw new Error('Showcase root container #root not found')
}

createRoot(container).render(
  <StrictMode>
    <ShowcaseApp />
  </StrictMode>,
)
