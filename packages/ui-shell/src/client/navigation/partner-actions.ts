export interface PartnerDeleteRequestOptions {
  /** Optional callback notified after partner deletion completes with the next active fallback `agentId`. */
  readonly onDeleted?: (nextAgentId: string | null) => void
}

export interface PartnerActionHandlers {
  readonly requestDeletePartner: (
    agentId: string,
    options?: PartnerDeleteRequestOptions,
  ) => void
}

export interface PartnerActionsBridge {
  readonly setHandlers: (handlers: PartnerActionHandlers | null) => void
  readonly requestDeletePartner: (
    agentId: string,
    options?: PartnerDeleteRequestOptions,
  ) => void
  readonly dispose: () => void
}

/**
 * Lightweight bridge allowing the Companions & Memory page (`ApsisMemoryPage` / `AgentProfileTab`)
 * to invoke the single shared high-risk partner deletion modal mounted inside `ApsisSpatialBridge`,
 * keeping partner deletion 100% consistent across Companions & Memory and 3D Star Atlas.
 */
export function createPartnerActionsBridge(): PartnerActionsBridge {
  let handlers: PartnerActionHandlers | null = null
  return {
    setHandlers(next) {
      handlers = next
    },
    requestDeletePartner(agentId, options) {
      handlers?.requestDeletePartner(agentId, options)
    },
    dispose() {
      handlers = null
    },
  }
}
