import { delimiter, isAbsolute } from 'node:path'
import type { ProfilePnpmInvocation } from '@deepseek-ai/dsh-app-boot'

function absolutePath(flag: string, value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !isAbsolute(value.trim())) {
    throw new Error(`[apsis-ipc-worker] --${flag} requires a non-empty absolute path.`)
  }
  return value.trim()
}

/** Shared with the packaged install smoke. Only pnpm and its children receive the shim PATH. */
export function desktopPnpmInvocation(
  entry: unknown,
  binDir: unknown,
  executable = process.execPath,
  path = process.env.PATH ?? '',
): ProfilePnpmInvocation | undefined {
  const pnpmEntry = absolutePath('pnpm-entry', entry)
  const nodeBinDir = absolutePath('node-bin-dir', binDir)
  if (!pnpmEntry) {
    if (nodeBinDir) {
      throw new Error('[apsis-ipc-worker] --node-bin-dir requires --pnpm-entry.')
    }
    return undefined
  }
  return {
    command: executable,
    args: ['--expose-internals', pnpmEntry],
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      APSIS_DESKTOP_NODE_EXECUTABLE: executable,
      DSH_DESKTOP_NODE_EXECUTABLE: executable,
      PATH: nodeBinDir ? `${nodeBinDir}${delimiter}${path}` : path,
    },
  }
}
