import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

export interface Config {}

export const Config: z<Config> = z.object({})

export const name = 'apsis-ui-shell'

/**
 * Host-plane stub entry: when active on the Host Cordis tree, `dsh-client-modules`
 * automatically discovers `@apsis-ai/ui-shell`'s `dsh.client` manifest and ships
 * `./lib/client.browser.js` into the browser `__DSH_BOOT__` graph.
 */
export function apply(_ctx: Context): void {
  // No host-side side effects required for the root-slot shell stub.
}

export default {
  name,
  Config,
  apply,
}
