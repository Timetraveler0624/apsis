export type ArtifactKind = 'mermaid' | 'html' | 'svg' | 'react' | 'markdown'

export type ArtifactViewportPreset = 'desktop' | 'tablet' | 'mobile'

export type ArtifactRuntimeName =
  | 'mermaid.min.js'
  | 'react.production.min.js'
  | 'react-dom.production.min.js'
  | 'sucrase.min.js'

export interface ArtifactEntry {
  /** Stable deterministic ID for this specific fence occurrence/revision. */
  readonly id: string
  /** Logical group key linking v1 / v2 / ... revisions of the same artifact. */
  readonly groupKey: string
  /** 1-based version index inside `groupKey`. */
  readonly version: number
  /** Total versions currently in `groupKey`. */
  readonly totalVersions: number
  readonly kind: ArtifactKind
  /** Original lowercased fence language (e.g. `html`, `htm`, `svg`, `jsx`, `tsx`, `mermaid`, `md`). */
  readonly lang: string
  /** Human-readable display title. */
  readonly title: string
  /** Explicit or derived safe workspace filename (e.g. `artifacts/diagram.mmd`). */
  readonly filename: string
  readonly code: string
  readonly meta?: string
  readonly lineCount: number
  /** Chronological index in the conversation (or registration order). */
  readonly sourceIndex: number
}

export interface ArtifactVersionGroup {
  readonly groupKey: string
  readonly kind: ArtifactKind
  readonly title: string
  readonly filename: string
  readonly versions: readonly ArtifactEntry[]
  readonly latest: ArtifactEntry
}

export interface ArtifactThemePalette {
  readonly canvas: string
  readonly surface1: string
  readonly surface2: string
  readonly text: string
  readonly textDim: string
  readonly textMuted: string
  readonly line1: string
  readonly line2: string
  readonly warm: string
  readonly link: string
  readonly danger: string
  readonly fontSans: string
  readonly fontMono: string
}

export interface ArtifactRuntimeBundle {
  readonly mermaid?: string
  readonly react?: string
  readonly reactDom?: string
  readonly sucrase?: string
}

export interface ArtifactLiveBlockRegistration {
  readonly kind: ArtifactKind
  readonly lang: string
  readonly code: string
  readonly meta?: string
  /** `'document'` marks artifacts zoomed from a workspace file preview (preserved alongside chat history). */
  readonly origin?: 'chat' | 'document'
}
