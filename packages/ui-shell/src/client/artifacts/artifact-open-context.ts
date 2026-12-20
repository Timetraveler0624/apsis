import { createContext } from 'react'
import type { ArtifactKind } from './types.js'

export interface EmbeddedArtifactOpenRequest {
  readonly sessionId?: string
  readonly kind: ArtifactKind
  readonly lang: string
  readonly code: string
  readonly meta?: string
  readonly origin?: 'chat' | 'document'
}

export type EmbeddedArtifactOpenHandler = (
  request: EmbeddedArtifactOpenRequest,
) => boolean | void

/**
 * Optional override context provided by embedded conversation hosts (such as Star Atlas
 * floating windows where the global right sidebar is `inert`) so clicking an inline
 * artifact/Mermaid card routes into the host's own inspector rather than the main rightbar.
 */
export const ApsisEmbeddedArtifactOpenContext = createContext<EmbeddedArtifactOpenHandler | null>(
  null,
)
