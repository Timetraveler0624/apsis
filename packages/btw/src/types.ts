export type BtwMemoryMode = 'readonly' | 'incognito'

export const BTW_META_RECORD_TYPE = 'plugin:apsis-btw/meta' as const
export const BTW_PROMOTED_RECORD_TYPE = 'plugin:apsis-btw/promoted' as const
export const BTW_CONTEXT_SOURCE_KIND = 'apsis:btw-context' as const
export const BTW_PROMOTED_SOURCE_KIND = 'apsis:btw-promoted' as const

export interface ApsisBtwContextMessageSource {
  readonly kind: typeof BTW_CONTEXT_SOURCE_KIND
  readonly form: 'notice'
  readonly summary: string
  readonly parentSessionId: string
  readonly memoryMode: BtwMemoryMode
}

export interface ApsisBtwPromotedMessageSource {
  readonly kind: typeof BTW_PROMOTED_SOURCE_KIND
  readonly form: 'notice'
  readonly summary: string
  readonly parentSessionId: string
  readonly memoryMode: BtwMemoryMode
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'apsis:btw-context': ApsisBtwContextMessageSource
    'apsis:btw-promoted': ApsisBtwPromotedMessageSource
  }
}

export const BTW_SNAPSHOT_PATH = '/api/apsis/btw/snapshot' as const
export const BTW_MESSAGES_PATH = '/api/apsis/btw/messages' as const
export const BTW_ACTIONS_PATH = '/api/apsis/btw/actions' as const
export const BTW_SSE_TOPIC = 'btw' as const
export const APSIS_SESSION_DELETED_EVENT = 'apsis-session/deleted' as const

export interface ApsisSessionDeletedDetail {
  readonly primarySessionId?: string
  readonly cascadedSessionIds?: readonly string[]
  readonly source?: 'memory-cascade' | 'btw-delete'
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    'apsis-session/deleted'(
      sessionId: import('@deepseek-ai/dsh-session').SessionId,
      detail?: ApsisSessionDeletedDetail,
    ): void
  }
}

export interface BtwMetaRecord {
  readonly parentSessionId: string
  readonly promoted: boolean
  readonly forkedAtSeq: number
  readonly inheritedEventCount: number
  readonly memoryMode: BtwMemoryMode
  readonly agentId?: string
  readonly firstQuestion: string
  readonly title: string
  readonly createdAt: number
}

export interface BtwPromotedRecord {
  readonly parentSessionId: string
  readonly promotedAt: number
  readonly memoryMode: BtwMemoryMode
}

export interface BtwMessageItem {
  readonly id: string
  readonly seq: number
  readonly role: 'user' | 'assistant' | 'tool'
  readonly text: string
  readonly reasoning?: string
  readonly toolName?: string
  readonly toolStatus?: 'running' | 'done' | 'error'
  readonly timestamp?: number
}

export interface BtwBranchView {
  readonly sessionId: string
  readonly parentSessionId: string
  readonly agentId?: string
  readonly title: string
  readonly firstQuestion: string
  readonly memoryMode: BtwMemoryMode
  readonly promoted: boolean
  readonly promotedAt?: number
  readonly forkedAtSeq: number
  readonly inheritedEventCount: number
  readonly running: boolean
  readonly messageCount: number
  readonly lastAssistantPreview?: string
  readonly streamRevision: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface BtwSnapshotPayload {
  readonly revision: number
  readonly branches: BtwBranchView[]
  readonly branchesByParent: Record<string, BtwBranchView[]>
  readonly hiddenSessionIds: string[]
}

export interface BtwMessagesResult {
  readonly ok: true
  readonly sessionId: string
  readonly running: boolean
  readonly memoryMode: BtwMemoryMode
  readonly streamRevision: number
  readonly items: BtwMessageItem[]
}

export interface BtwBranchActionResult {
  readonly ok: true
  readonly branch: BtwBranchView
  readonly snapshot: BtwSnapshotPayload
}

export interface BtwSnapshotActionResult {
  readonly ok: true
  readonly snapshot: BtwSnapshotPayload
}

export type BtwClientActionRequest =
  | {
      readonly action: 'create'
      readonly parentSessionId: string
      readonly question: string
    }
  | {
      readonly action: 'followup'
      readonly sessionId: string
      readonly text: string
    }
  | {
      readonly action: 'cancel'
      readonly sessionId: string
    }
  | {
      readonly action: 'promote'
      readonly sessionId: string
    }
  | {
      readonly action: 'delete'
      readonly sessionId: string
    }
  | {
      readonly action: 'getMessages'
      readonly sessionId: string
    }

export interface PersistedBtwBranchRecord {
  readonly sessionId: string
  readonly parentSessionId: string
  readonly agentId?: string
  readonly title: string
  readonly firstQuestion: string
  readonly memoryMode: BtwMemoryMode
  readonly promoted: boolean
  readonly promotedAt?: number
  readonly forkedAtSeq: number
  readonly inheritedEventCount: number
  readonly messageCount: number
  readonly lastAssistantPreview?: string
  readonly createdAt: number
  readonly updatedAt: number
}

export interface PersistedBtwIndexFile {
  readonly version: 1
  readonly branches: Record<string, PersistedBtwBranchRecord>
}

export class BtwError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(statusCode: number, code: string, message: string) {
    super(message)
    this.name = 'BtwError'
    this.statusCode = statusCode
    this.code = code
  }
}

export interface ApsisBtwService {
  readonly isDisposed: boolean
  readonly indexFilePath: string

  getSnapshot(): BtwSnapshotPayload
  subscribe(listener: (snapshot: BtwSnapshotPayload) => void): () => void
  reconcileWithPersistence(): Promise<void>

  createBranch(parentSessionId: string, question: string): Promise<BtwBranchActionResult>
  followupBranch(sessionId: string, text: string): Promise<BtwBranchActionResult>
  cancelBranch(sessionId: string): Promise<BtwSnapshotActionResult>
  promoteBranch(sessionId: string): Promise<BtwBranchActionResult>
  deleteBranch(sessionId: string): Promise<BtwSnapshotActionResult>
  getMessages(sessionId: string): Promise<BtwMessagesResult>
}
