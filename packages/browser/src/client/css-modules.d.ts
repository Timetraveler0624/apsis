declare module 'virtual:apsis-styles' {
  export interface ApsisStyleEntry {
    readonly id: string
    readonly css: string
    readonly prepend: boolean
  }

  export const apsisStyles: readonly ApsisStyleEntry[]

  export function registerStyle(
    id: string,
    css: string,
    options?: { readonly prepend?: boolean },
  ): void

  export function mountApsisStyles(doc?: Document): () => void
}

declare module '*.module.css' {
  const classes: Readonly<Record<string, string>>
  export default classes
}
