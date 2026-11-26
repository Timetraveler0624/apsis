import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import { APSIS_FONTS_ROUTE_PREFIX, createApsisFontsResource } from './fonts-route.js'

export { APSIS_FONTS_ROUTE_PREFIX, createApsisFontsResource } from './fonts-route.js'

export interface Config {}

export const Config: z<Config> = z.object({})

export const name = 'apsis-ui-shell'

const DEFAULT_FONTS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fonts')

/**
 * Host-plane entry for `@apsis-ai/ui-shell`:
 * - Enables `dsh-client-modules` discovery of `./lib/client.browser.js`.
 * - Registers `/apsis-fonts` prefix route on `webServer` to serve bundled offline
 *   WOFF2 fonts (`Inter`, `Noto Sans SC` unicode-range slices, `JetBrains Mono`).
 *   Unregisters automatically on plugin disposal for zero-residue hot disable.
 */
export function apply(ctx: Context): void {
  ctx.inject(['webServer'], child => {
    child.effect(() => {
      return child.webServer.register({
        kind: 'prefix',
        path: APSIS_FONTS_ROUTE_PREFIX,
        resource: createApsisFontsResource(DEFAULT_FONTS_DIR),
      })
    }, 'apsis-ui-shell: fonts route')
  })
}

export default {
  name,
  Config,
  apply,
}
