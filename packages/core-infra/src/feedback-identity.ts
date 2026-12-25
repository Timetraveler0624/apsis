import { homedir, userInfo } from 'node:os'
import type { LocalIdentity } from './feedback-shared.js'

/** Host-only. Neither value is a diagnostics field. */
export function localIdentity(): LocalIdentity {
  const home = homedir()
  try {
    return { home, username: userInfo().username }
  } catch {
    // Some containers have no passwd entry for the current UID.
    return { home }
  }
}
