import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { resolveManagedHostWorkerLaunch } from './desktop-bridge.js'
import { isSupportedNodeVersion, REQUIRED_NODE_RANGE } from './node-runtime.js'

function verifyNodeRuntimeVersion(nodeBin: string, env: NodeJS.ProcessEnv): void {
  const probe = spawnSync(nodeBin, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true, env })
  if (probe.error || probe.status !== 0) {
    throw new Error(
      `[apsis-desktop] Could not execute system Node.js binary "${nodeBin}". ` +
        `Please install Node.js ${REQUIRED_NODE_RANGE} or set APSIS_NODE_BINARY.`,
    )
  }
  const version = probe.stdout.trim()
  if (!isSupportedNodeVersion(version)) {
    throw new Error(`[apsis-desktop] System Node.js "${nodeBin}" (${version}) requires ${REQUIRED_NODE_RANGE}.`)
  }
}

/** Only Electron's Node runtime understands the virtual filesystem of a packaged Host. */
export function resolveDesktopRuntime(options: {
  readonly isPackaged: boolean
  readonly resourcesPath: string
  readonly env?: NodeJS.ProcessEnv
  readonly execPath?: string
  readonly nodeVersion?: string
  readonly verifyNode?: typeof verifyNodeRuntimeVersion
}) {
  const { isPackaged, resourcesPath, env = process.env, nodeVersion = process.versions.node } = options
  const embedded = isPackaged || (env.APSIS_NODE_BINARY === undefined && env.APSIS_USE_EMBEDDED_NODE === '1')
  const command = embedded ? (options.execPath ?? process.execPath) : (env.APSIS_NODE_BINARY ?? 'node')
  const childEnv: NodeJS.ProcessEnv = { ...env, APSIS_DESKTOP_SHELL: '1' }
  if (embedded) {
    if (!isSupportedNodeVersion(nodeVersion)) {
      throw new Error(`[apsis-desktop] Embedded Node.js v${nodeVersion} does not satisfy ${REQUIRED_NODE_RANGE}.`)
    }
    childEnv.ELECTRON_RUN_AS_NODE = '1'
    if (isPackaged) {
      delete childEnv.ELECTRON_NO_ASAR
      delete childEnv.APSIS_NODE_BINARY
      delete childEnv.APSIS_USE_EMBEDDED_NODE
      delete childEnv.APSIS_BUNDLED_PNPM_ENTRY
      delete childEnv.APSIS_BUNDLED_NODE_BIN_DIR
    }
  } else {
    delete childEnv.ELECTRON_RUN_AS_NODE
    const verify = options.verifyNode ?? verifyNodeRuntimeVersion
    verify(command, childEnv)
  }

  const worker = resolveManagedHostWorkerLaunch({ resourcesPath: isPackaged ? resourcesPath : undefined })
  const args = embedded ? ['--expose-internals', ...worker.execArgs] : [...worker.execArgs]
  // Packaged builds always own their bundled pnpm + launcher shims; dev-only env overrides apply only unpackaged.
  const pnpmEntry = isPackaged
    ? join(resourcesPath, 'runtime', 'pnpm', 'bin', 'pnpm.mjs')
    : env.APSIS_BUNDLED_PNPM_ENTRY
  const nodeBinDir = isPackaged
    ? join(resourcesPath, 'runtime', 'bin')
    : env.APSIS_BUNDLED_NODE_BIN_DIR
  if (pnpmEntry !== undefined) args.push('--pnpm-entry', pnpmEntry)
  if (nodeBinDir !== undefined) args.push('--node-bin-dir', nodeBinDir)
  return {
    command,
    args,
    childEnv,
    hostRuntimeKind: embedded ? 'embedded-electron' as const : 'system-node' as const,
    hostWorkerPath: worker.workerScriptPath,
  }
}
