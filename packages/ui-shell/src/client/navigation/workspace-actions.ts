export interface WorkspaceDeleteRequestOptions {
  /** Optional callback notified after workspace deletion completes with the next fallback workspace ID (or `null` if none remain). */
  readonly onDeleted?: (nextWorkspaceId: string | null) => void
}

export interface WorkspaceActionHandlers {
  readonly requestDeleteWorkspace: (
    workspaceId: string,
    options?: WorkspaceDeleteRequestOptions,
  ) => void
}

export interface WorkspaceActionsBridge {
  readonly setHandlers: (handlers: WorkspaceActionHandlers | null) => void
  readonly requestDeleteWorkspace: (
    workspaceId: string,
    options?: WorkspaceDeleteRequestOptions,
  ) => void
  readonly dispose: () => void
}

/**
 * Lightweight bridge allowing the Hero workspace picker slot (`conversation.hero.workspace`)
 * to invoke the single shared high-risk workspace deletion modal mounted inside `ApsisSpatialBridge`,
 * keeping workspace deletion 100% consistent across Home dropdown, Session Drawer, and 3D Star Atlas.
 */
export function createWorkspaceActionsBridge(): WorkspaceActionsBridge {
  let handlers: WorkspaceActionHandlers | null = null
  return {
    setHandlers(next) {
      handlers = next
    },
    requestDeleteWorkspace(workspaceId, options) {
      handlers?.requestDeleteWorkspace(workspaceId, options)
    },
    dispose() {
      handlers = null
    },
  }
}
