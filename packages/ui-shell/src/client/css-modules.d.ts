declare module 'virtual:apsis-styles' {
  export interface ApsisStyleEntry {
    readonly id: string
    readonly css: string
    readonly prepend: boolean
    readonly tail?: boolean
  }

  export const apsisStyles: readonly ApsisStyleEntry[]

  export function registerStyle(
    id: string,
    css: string,
    options?: { readonly prepend?: boolean; readonly tail?: boolean },
  ): void

  /**
   * Mount all registered plugin stylesheets into `doc.head` (placing `prepend: true`
   * entries ahead of all other stylesheets so `@layer` ordering is established first,
   * and keeping `tail: true` entries anchored at the end of `doc.head` after DSH
   * `DocumentStyles`). Returns an idempotent disposer that disconnects any observer
   * and removes every `<style>` element it inserted.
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

declare module '*.css?tail' {
  export {}
}

declare module '*.css' {
  export {}
}
