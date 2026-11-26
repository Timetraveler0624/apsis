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

  /**
   * Mount all registered plugin stylesheets into `doc.head` (placing `prepend: true`
   * entries ahead of all other stylesheets so `@layer` ordering is established first).
   * Returns an idempotent disposer that removes every `<style>` element it inserted.
   */
  export function mountApsisStyles(doc?: Document): () => void
}

declare module '*.module.css' {
  const classes: Readonly<Record<string, string>>
  export default classes
}

declare module '*.css?inline' {
  const css: string
  export default css
}

declare module '*.css?prepend' {
  export {}
}

declare module '*.css' {
  export {}
}
