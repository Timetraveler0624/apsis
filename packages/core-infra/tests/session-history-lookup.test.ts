import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { CompactionId, compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import {
  HarnessError,
  createAssistantMessage,
  createDeveloperMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  freezeMessage,
  type ContentBlock,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  buildForkSeed,
  checkSessionLog,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData, appendInheritedSeedMarker } from '@deepseek-ai/dsh-session-data'
import { Session, appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { describe, expect, it } from 'vitest'
import SessionHistoryLookupPlugin, {
  HARD_READ_MAX_CHARS,
  HARD_SEARCH_OUTPUT_MAX_CHARS,
  NEIGHBOR_TOOL_RESULT_MAX_CHARS,
  SESSION_HISTORY_LOOKUP_PARAMETERS_SCHEMA,
  SESSION_HISTORY_LOOKUP_TOOL_NAME,
  buildCompactedHistoryCorpus,
  createSessionHistoryLookupTool,
  executeSessionHistoryLookup,
  executeSessionHistoryLookupAsync,
  isGroupChatSession,
  isHiddenInternalUserSource,
  sanitizeHistoryText,
  stripInternalXmlBlocks,
  type SessionHistoryLookupToolDefinition,
} from '../src/session-history-lookup.js'

const testSessionDataCtx = new Context()
const testSessionData = new MemorySessionDataService(testSessionDataCtx)

function createDetachedTestSession(
  id: SessionId,
  seed: readonly SessionEvent[] | undefined,
  header: SessionHeader,
  inheritedEventCount?: SessionLogOffset,
): Session {
  const checked = checkSessionLog(id, header, seed, inheritedEventCount, 'create')
  if (header.isSeeded) {
    appendInheritedSeedMarker(checked)
  }
  return Session.fromData(new ArraySessionData(checked, testSessionData), { mode: 'create' })
}

function createTestSession(id: string, opts: { readonly cwd?: string } = {}): Session {
  const sid = SessionId(id)
  return createDetachedTestSession(sid, undefined, {
    version: SESSION_FORMAT_VERSION,
    id: sid,
    createdAt: 1_765_000_000_000,
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    isSeeded: false,
  })
}

function appendSystem(session: Session, text: string, turn = 1, step = 1): SessionEvent<'system/message'> {
  return session.append(
    'system/message',
    { turn, step, message: createSystemMessage(text) },
    { surfaceOp: 'append' },
  )
}

function appendUser(
  session: Session,
  textOrBlocks: string | ContentBlock[],
  source: Record<string, unknown> = { kind: 'user' },
): SessionEvent<'user/message'> {
  const content: ContentBlock[] =
    typeof textOrBlocks === 'string' ? [{ type: 'text', text: textOrBlocks }] : textOrBlocks
  return session.append(
    'user/message',
    createUserMessage({
      content,
      source: source as unknown as { kind: 'user' },
    }),
    { surfaceOp: 'append' },
  )
}

function appendAssistant(
  session: Session,
  turn: number,
  step: number,
  textOrBlocks: string | ContentBlock[],
): SessionEvent<'assistant/message'> {
  const content: ContentBlock[] =
    typeof textOrBlocks === 'string' ? [{ type: 'text', text: textOrBlocks }] : textOrBlocks
  return session.append(
    'assistant/message',
    {
      turn,
      step,
      message: createAssistantMessage({
        content,
        source: { provider: 'deepseek', model: 'deepseek-chat' },
      }),
      stream: [],
    },
    { surfaceOp: 'append' },
  )
}

function appendToolResult(
  session: Session,
  turn: number,
  step: number,
  callId: string,
  textOrBlocks: string | ContentBlock[],
  isError = false,
): SessionEvent<'tool/result'> {
  const content: ContentBlock[] =
    typeof textOrBlocks === 'string' ? [{ type: 'text', text: textOrBlocks }] : textOrBlocks
  const brandedCallId = callId as ToolCallId
  return session.append(
    'tool/result',
    {
      turn,
      step,
      message: createToolResultMessage({
        callId: brandedCallId,
        content,
        isError,
      }),
    },
    { surfaceOp: 'append' },
  )
}

function compactSpan(
  session: Session,
  startSeq: SessionSeq,
  endSeq: SessionSeq,
  summaryText: string,
  compactionIdStr: string,
): SessionEvent<'user/message'> {
  const nodes = session.surface.nodes
  const startIdx = nodes.indexOf(startSeq)
  const endIdx = nodes.indexOf(endSeq)
  if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
    throw new Error(`Invalid test compaction span ${String(startSeq)}..${String(endSeq)}`)
  }
  const shadowedSeqs = nodes.slice(startIdx, endIdx + 1)
  const compactionId = CompactionId(compactionIdStr)
  return session.append(
    'user/message',
    createUserMessage({
      content: [{ type: 'text', text: `<compacted-summary>${summaryText}</compacted-summary>` }],
      source: compactCheckpointSource(compactionId),
    }),
    {
      surfaceOp: { op: 'replace', startSeq, endSeq },
      sourceEventSeqs: [...shadowedSeqs],
    },
  )
}

function mockAgent(session: Session): Agent {
  return {
    id: session.id,
    session,
  } as unknown as Agent
}

describe('session_history_lookup', () => {
  it('returns a clear empty result on uncompacted sessions (including workspace-less / incognito sessions)', async () => {
    const session = createTestSession('sess-uncompacted') // no cwd
    appendSystem(session, 'System prompt')
    session.append('turn/start', { turn: 1 })
    const u1 = appendUser(session, 'Hello, please remember port 9443.')
    appendAssistant(session, 1, 1, 'Got it, port 9443 noted.')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const tool = createSessionHistoryLookupTool()
    const exec = { agent: mockAgent(session), signal: new AbortController().signal }

    const searchOut = await tool.execute({ action: 'search', query: '9443' }, exec)
    expect(searchOut).toContain('No compacted history in this session')
    expect(searchOut).toContain('still visible')

    const readOut = await tool.execute({ action: 'read', seq: Number(u1.seq) }, exec)
    expect(readOut).toContain('No compacted history in this session')
  })

  it('searches and reads occluded turns after a single compaction while excluding live uncompacted turns and the checkpoint itself', () => {
    const session = createTestSession('sess-single-compact')
    appendSystem(session, 'System prompt')

    session.append('turn/start', { turn: 1 })
    const u1 = appendUser(session, 'Set gateway timeout to 4750ms and target bucket alpha-prod-99.')
    const callId1 = 'call-read-1' as ToolCallId
    const a1 = appendAssistant(session, 1, 1, [
      { type: 'text', text: 'Inspecting config file first.' },
      { type: 'tool-call', id: callId1, name: 'read', arguments: '{"path":"config/gateway.toml"}' },
    ])
    const tr1 = appendToolResult(
      session,
      1,
      1,
      'call-read-1',
      'timeout_ms = 4750\nbucket = "alpha-prod-99"',
    )
    const a1Final = appendAssistant(session, 1, 2, 'Confirmed timeout_ms=4750 in config/gateway.toml.')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    session.append('turn/start', { turn: 2 })
    const u2 = appendUser(session, 'Now check recent live turn keyword LIVE_ONLY_TOKEN_777.')
    appendAssistant(session, 2, 1, 'Working on LIVE_ONLY_TOKEN_777 right now.')
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // Compact only turn 1 (u1..a1Final), keeping turn 2 live on the surface
    compactSpan(
      session,
      u1.seq,
      a1Final.seq,
      '## Key Facts\n- Configured gateway timeout.\n- Checked config/gateway.toml.',
      'cmp-1',
    )

    // Search finds occluded turn 1 details
    const hitOut = executeSessionHistoryLookup(session, {
      action: 'search',
      query: 'alpha-prod-99',
    })
    expect(hitOut).toContain('1 compaction')
    expect(hitOut).toContain('Found 2 matches')
    expect(hitOut).toContain(`seq ${String(u1.seq)} | turn 1 | user`)
    expect(hitOut).toContain(`seq ${String(tr1.seq)} | turn 1 | tool_result (read)`)
    expect(hitOut).toContain('alpha-prod-99')

    // Search NEVER returns live uncompacted turns
    const liveSearch = executeSessionHistoryLookup(session, {
      action: 'search',
      query: 'LIVE_ONLY_TOKEN_777',
    })
    expect(liveSearch).toContain('No matches found')

    // Search NEVER returns compaction summary checkpoint text itself
    const ckptSearch = executeSessionHistoryLookup(session, {
      action: 'search',
      query: 'Configured gateway timeout',
    })
    expect(ckptSearch).toContain('No matches found')

    // Reading a live uncompacted seq tells the model it is already visible
    const liveRead = executeSessionHistoryLookup(session, {
      action: 'read',
      seq: Number(u2.seq),
    })
    expect(liveRead).toContain('still visible in the current uncompacted conversation context')

    // Reading an occluded seq returns target + neighbors in chronological order
    const readOut = executeSessionHistoryLookup(session, {
      action: 'read',
      seq: Number(tr1.seq),
      before: 1,
      after: 1,
    })
    expect(readOut).toContain(`seq ${String(a1.seq)}`)
    expect(readOut).toContain(`seq ${String(tr1.seq)} | turn 1 | tool_result (read)`)
    expect(readOut).toContain('[target]')
    expect(readOut).toContain(`seq ${String(a1Final.seq)}`)
    expect(readOut).toContain('timeout_ms = 4750')
    expect(readOut).toContain('More compacted entries available — earlier:')
  })

  it('traverses multi-compaction chains in chronological order without duplicating checkpoints or echoing prior session_history_lookup results', () => {
    const session = createTestSession('sess-multi-compact')
    appendSystem(session, 'System prompt')

    // Turn 1 (compacted in #1)
    session.append('turn/start', { turn: 1 })
    const u1 = appendUser(session, 'Phase 1 secret code: ORBIT-111.')
    const a1 = appendAssistant(session, 1, 1, 'Recorded ORBIT-111 for phase 1.')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // Compaction #1 replaces Turn 1
    const ckpt1 = compactSpan(session, u1.seq, a1.seq, 'CHECKPOINT_ONE_MARKER_ONLY', 'cmp-1')

    // Turn 2 (uses session_history_lookup, later compacted in #2)
    session.append('turn/start', { turn: 2 })
    const u2 = appendUser(session, 'Phase 2 secret code: NEBULA-222.')
    const lookupCallId = 'call-lookup-echo' as ToolCallId
    const a2Call = appendAssistant(session, 2, 1, [
      { type: 'tool-call', id: lookupCallId, name: 'session_history_lookup', arguments: '{"action":"search","query":"ORBIT-111"}' },
    ])
    appendToolResult(
      session,
      2,
      1,
      'call-lookup-echo',
      'Echoed lookup result mentioning ORBIT-111 and ECHO_SENTINEL_999',
    )
    const a2Reply = appendAssistant(session, 2, 2, 'Recorded NEBULA-222 for phase 2.')
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // Turn 3 (stays visible on surface)
    session.append('turn/start', { turn: 3 })
    appendUser(session, 'Phase 3 live prompt: QUASAR-333.')
    appendAssistant(session, 3, 1, 'Active phase 3.')
    session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })

    // Compaction #2 replaces [ckpt1 .. a2Reply]
    compactSpan(session, ckpt1.seq, a2Reply.seq, 'CHECKPOINT_TWO_MARKER_ONLY', 'cmp-2')

    const corpus = buildCompactedHistoryCorpus(session)
    expect(corpus.compactionCount).toBe(2)
    expect(corpus.entries.map(e => e.seq)).toEqual([
      Number(u1.seq),
      Number(a1.seq),
      Number(u2.seq),
      Number(a2Reply.seq),
    ])
    // Assistant message containing ONLY a session_history_lookup call and its tool_result were suppressed
    expect(corpus.entries.some(e => e.seq === Number(a2Call.seq))).toBe(false)

    // Both Phase 1 and Phase 2 are searchable across both compaction generations
    const phase1Out = executeSessionHistoryLookup(session, { action: 'search', query: 'ORBIT-111' })
    expect(phase1Out).toContain('2 compactions')
    expect(phase1Out).toContain('Found 2 matches')
    expect(phase1Out).not.toContain('ECHO_SENTINEL_999')

    const phase2Out = executeSessionHistoryLookup(session, { action: 'search', query: 'NEBULA-222' })
    expect(phase2Out).toContain('Found 2 matches')
    expect(phase2Out).toContain(`seq ${String(u2.seq)}`)

    // Intermediate checkpoint #1 is NOT leaked into compacted history
    const ckptOut = executeSessionHistoryLookup(session, {
      action: 'search',
      query: 'CHECKPOINT_ONE_MARKER_ONLY',
    })
    expect(ckptOut).toContain('No matches found')

    // Live turn 3 is NOT in compacted history
    const liveOut = executeSessionHistoryLookup(session, { action: 'search', query: 'QUASAR-333' })
    expect(liveOut).toContain('No matches found')
  })

  it('excludes non-compaction replacements (regenerated drafts & purged memory redactions) while preserving kept edited prompts after compaction', () => {
    const session = createTestSession('sess-regen-and-redact')
    appendSystem(session, 'System prompt')

    // Turn 1: initial draft + assistant reply, then user edits/regenerates Turn 1
    session.append('turn/start', { turn: 1 })
    const oldUser = appendUser(session, 'DISCARDED_DRAFT_SECRET_111')
    const oldAsst = appendAssistant(session, 1, 1, 'DISCARDED_REPLY_SECRET_222')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const editedUser = session.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: 'KEPT_EDITED_PROMPT_333' }],
        source: { kind: 'user' },
      }),
      {
        surfaceOp: { op: 'replace', startSeq: oldUser.seq, endSeq: oldAsst.seq },
        sourceEventSeqs: [oldUser.seq, oldAsst.seq],
      },
    )
    const keptAsst = appendAssistant(session, 2, 1, 'KEPT_REPLY_444')

    // Memory recall injected then purged via developer/message replacement
    const recalled = appendUser(
      session,
      '<apsis-memory-recall>PURGED_PRIVATE_MEMORY_555</apsis-memory-recall>',
      { kind: 'apsis:memory-recall', form: 'recall' },
    )
    const tombstone = session.append(
      'developer/message',
      {
        turn: 2,
        step: 2,
        message: createDeveloperMessage({
          content: [],
          source: { kind: 'apsis:memory-recall' } as unknown as { kind: 'user' },
        }),
      },
      {
        surfaceOp: { op: 'replace', startSeq: recalled.seq, endSeq: recalled.seq },
        sourceEventSeqs: [recalled.seq],
      },
    )

    // Before any compaction: non-compaction replacements do NOT trigger compacted history
    const preCompact = executeSessionHistoryLookup(session, {
      action: 'search',
      query: 'DISCARDED_DRAFT_SECRET_111',
    })
    expect(preCompact).toContain('No compacted history in this session')

    // Now compact the active range [editedUser .. tombstone]
    session.append('turn/start', { turn: 3 })
    appendUser(session, 'Live turn 3')
    session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
    compactSpan(session, editedUser.seq, tombstone.seq, 'Summary of kept turn', 'cmp-1')

    // Kept edited prompt & reply ARE searchable
    const keptSearch = executeSessionHistoryLookup(session, {
      action: 'search',
      query: 'KEPT_EDITED_PROMPT_333',
    })
    expect(keptSearch).toContain(`seq ${String(editedUser.seq)}`)

    const keptReplySearch = executeSessionHistoryLookup(session, {
      action: 'search',
      query: 'KEPT_REPLY_444',
    })
    expect(keptReplySearch).toContain(`seq ${String(keptAsst.seq)}`)

    // Discarded draft & purged memory NEVER leak
    expect(
      executeSessionHistoryLookup(session, { action: 'search', query: 'DISCARDED_DRAFT_SECRET_111' }),
    ).toContain('No matches found')
    expect(
      executeSessionHistoryLookup(session, { action: 'search', query: 'DISCARDED_REPLY_SECRET_222' }),
    ).toContain('No matches found')
    expect(
      executeSessionHistoryLookup(session, { action: 'search', query: 'PURGED_PRIVATE_MEMORY_555' }),
    ).toContain('No matches found')
  })

  it('auto-denoises internal hidden injections, embedded XML tags, reasoning blocks, and huge base64/binary payloads', () => {
    const session = createTestSession('sess-denoise')
    appendSystem(session, 'System prompt with SECRET_SYS_PROMPT')

    session.append('turn/start', { turn: 1 })
    const hiddenMem = appendUser(session, 'HIDDEN_MEM_RECALL_999', {
      kind: 'apsis:memory-recall',
      form: 'recall',
    })
    appendUser(session, 'HIDDEN_BTW_CONTEXT_999', {
      kind: 'apsis:btw-context',
      form: 'notice',
      summary: 'Side branch',
    })
    appendUser(session, 'HIDDEN_BTW_PROMOTED_999', {
      kind: 'apsis:btw-promoted',
      form: 'notice',
      summary: 'Promoted',
    })
    appendUser(session, 'HIDDEN_BTW_FUTURE_999', {
      kind: 'apsis:btw-future-variant',
    })
    appendUser(session, 'HIDDEN_RUNTIME_CTX_999', {
      kind: 'runtime-context',
      form: 'snapshot',
      sections: [],
    })
    appendUser(session, 'HIDDEN_SKILL_CATALOG_999', {
      kind: 'skill-catalog',
      form: 'catalog',
    })
    appendUser(session, 'HIDDEN_PLAN_NOTICE_999', {
      kind: 'plan-mode',
      form: 'notice',
      summary: 'Switched to plan mode',
    })
    appendUser(session, 'HIDDEN_UNKNOWN_INTERNAL_999', {
      kind: 'future-plugin-context',
      form: 'snapshot',
    })

    const giantBase64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.repeat(12) + '=='
    const giantDataUri = `data:image/png;base64,${giantBase64}`
    const sha256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

    const realUser = appendUser(session, [
      {
        type: 'text',
        text: [
          'Real question about hash ' + sha256 + ' and literal <think> mention.',
          '<apsis-memory-recall>INLINE_STRIPPED_RECALL_888</apsis-memory-recall>',
          '<apsis-btw-branch memory_mode="readonly">INLINE_STRIPPED_BTW_888</apsis-btw-branch>',
          '<runtime-context>INLINE_STRIPPED_RUNTIME_888</runtime-context>',
          '<skill-catalog>INLINE_STRIPPED_SKILL_888</skill-catalog>',
          `Attached screenshot: ${giantDataUri}`,
          `Raw blob: ${giantBase64}`,
        ].join('\n'),
      },
      {
        type: 'image',
        attachment: {
          attachmentId: 'att-img-1' as never,
          name: 'diagram.png',
          mimeType: 'image/png',
          bytes: 4096,
          width: 800,
          height: 600,
          sha256: 'abc' as never,
        } as never,
      },
    ])

    const realAsst = appendAssistant(session, 1, 1, [
      {
        type: 'reasoning',
        text: 'PRIVATE_CHAIN_OF_THOUGHT_SECRET_777 should never appear in lookup.',
      },
      {
        type: 'text',
        text: '<think>INLINE_THINK_TAG_SECRET_777</think>Final verified answer: use TLS 1.3.',
      },
    ])

    // Binary payload in a tool result
    const binCallId = 'call-bin-1' as ToolCallId
    appendAssistant(session, 1, 2, [
      { type: 'tool-call', id: binCallId, name: 'bash', arguments: '{"cmd":"cat blob.bin"}' },
    ])
    const binResult = appendToolResult(
      session,
      1,
      2,
      'call-bin-1',
      `ELF\x00\x01\x02\x03\x04\x05\x06\x07\x08\x00\x01\x02\x03\x04\x05\x06\x07\x08${'A'.repeat(120)}`,
    )
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    compactSpan(session, hiddenMem.seq, binResult.seq, 'Compacted', 'cmp-denoise')

    // All internal hidden sources must be completely absent
    for (const secret of [
      'SECRET_SYS_PROMPT',
      'HIDDEN_MEM_RECALL_999',
      'HIDDEN_BTW_CONTEXT_999',
      'HIDDEN_BTW_PROMOTED_999',
      'HIDDEN_BTW_FUTURE_999',
      'HIDDEN_RUNTIME_CTX_999',
      'HIDDEN_SKILL_CATALOG_999',
      'HIDDEN_PLAN_NOTICE_999',
      'HIDDEN_UNKNOWN_INTERNAL_999',
      'INLINE_STRIPPED_RECALL_888',
      'INLINE_STRIPPED_BTW_888',
      'INLINE_STRIPPED_RUNTIME_888',
      'INLINE_STRIPPED_SKILL_888',
      'PRIVATE_CHAIN_OF_THOUGHT_SECRET_777',
      'INLINE_THINK_TAG_SECRET_777',
    ]) {
      const res = executeSessionHistoryLookup(session, { action: 'search', query: secret })
      expect(res, `secret "${secret}" must be stripped`).toContain('No matches found')
    }

    // Read realUser + realAsst + binResult: preserves real text, SHA256, unclosed <think>, image placeholder, strips base64 & binary
    const readOut = executeSessionHistoryLookup(session, {
      action: 'read',
      seq: Number(realUser.seq),
      before: 0,
      after: 3,
    })
    expect(readOut).toContain(sha256)
    expect(readOut).toContain('literal <think> mention')
    expect(readOut).toContain('[image: diagram.png]')
    expect(readOut).toContain('[omitted base64 data URI')
    expect(readOut).toContain('[omitted base64/binary payload')
    expect(readOut).not.toContain(giantBase64)
    expect(readOut).toContain('Final verified answer: use TLS 1.3.')
    expect(readOut).not.toContain('PRIVATE_CHAIN_OF_THOUGHT_SECRET_777')
    expect(readOut).not.toContain('INLINE_THINK_TAG_SECRET_777')
    expect(readOut).toContain('[omitted binary payload')

    // Helper predicate sanity checks
    expect(isHiddenInternalUserSource({ kind: 'user' })).toBe(false)
    expect(isHiddenInternalUserSource({ kind: 'user-questions' })).toBe(false)
    expect(isHiddenInternalUserSource({ kind: 'apsis:memory-recall' })).toBe(true)
    expect(isHiddenInternalUserSource({ kind: 'apsis:btw-anything' })).toBe(true)
    expect(isHiddenInternalUserSource({ kind: 'runtime-context' })).toBe(true)
    expect(isHiddenInternalUserSource({ kind: 'skill-catalog' })).toBe(true)

    // Linear-time unclosed tag safety check (many unclosed tags do not hang or swallow trailing prose)
    const manyUnclosed = '<runtime-context>'.repeat(500) + 'KEEP_TRAILING_PROSE'
    expect(stripInternalXmlBlocks(manyUnclosed)).toContain('KEEP_TRAILING_PROSE')
    expect(sanitizeHistoryText('https://example.com/a/b/c?x=1')).toBe('https://example.com/a/b/c?x=1')
  })

  it('performs safe case-insensitive literal search (immune to regex metacharacters / ReDoS) with multi-term fallback and limit caps', () => {
    const session = createTestSession('sess-search-literal')
    appendSystem(session, 'System prompt')
    session.append('turn/start', { turn: 1 })
    const u1 = appendUser(session, 'Regex pattern (a+)+$ matched C++ array[0] in path C:\\temp\\foo.txt')
    const a1 = appendAssistant(session, 1, 1, 'Database schema migration finished with zero errors.')
    const extraSeqs: SessionEvent<'user/message'>[] = []
    for (let i = 0; i < 15; i += 1) {
      extraSeqs.push(appendUser(session, `Repeated marker item_${String(i)} ALPHA_HIT`))
    }
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    compactSpan(session, u1.seq, extraSeqs[extraSeqs.length - 1]!.seq, 'Summary', 'cmp-search')

    // Literal regex metacharacters and ReDoS-shaped queries match literally and fast
    const redosHit = executeSessionHistoryLookup(session, {
      action: 'search',
      query: '(A+)+$',
    })
    expect(redosHit).toContain('Found 1 match')
    expect(redosHit).toContain(`seq ${String(u1.seq)}`)

    const bracketHit = executeSessionHistoryLookup(session, {
      action: 'search',
      query: 'c++ array[0]',
    })
    expect(bracketHit).toContain('Found 1 match')
    expect(bracketHit).toContain(`seq ${String(u1.seq)}`)

    // Multi-term fallback when exact substring isn't contiguous
    const multiTermHit = executeSessionHistoryLookup(session, {
      action: 'search',
      query: 'database errors',
    })
    expect(multiTermHit).toContain('matched all terms')
    expect(multiTermHit).toContain(`seq ${String(a1.seq)}`)

    // Total match count and limit cap
    const cappedSearch = executeSessionHistoryLookup(session, {
      action: 'search',
      query: 'alpha_hit',
      limit: 5,
    })
    expect(cappedSearch).toContain('Found 15 matches')
    expect(cappedSearch).toContain('showing 5 of 15')
    expect(cappedSearch).toContain('Showing first 5 of 15 matches')
  })

  it('enforces read windowing, neighbor tool condensation, target-first prioritization, and hard character cap with clear continuation hints', () => {
    const session = createTestSession('sess-read-cap')
    appendSystem(session, 'System prompt')
    session.append('turn/start', { turn: 1 })

    const e1 = appendUser(session, `EARLY_GIANT_ENTRY ${'X'.repeat(6000)}`)
    const callId = 'call-big-tool' as ToolCallId
    appendAssistant(session, 1, 1, [
      { type: 'tool-call', id: callId, name: 'read', arguments: '{"path":"big.log"}' },
    ])
    const bigTool = appendToolResult(
      session,
      1,
      1,
      'call-big-tool',
      `TOOL_START ${'L'.repeat(NEIGHBOR_TOOL_RESULT_MAX_CHARS + 2000)} TOOL_END_MARKER`,
    )
    const target = appendUser(session, 'TARGET_NEEDLE_EXACT_VALUE_4242')
    const eAfter = appendAssistant(session, 1, 2, `LATER_GIANT_ENTRY ${'Y'.repeat(6000)}`)
    const eLast = appendUser(session, 'FINAL_COMPACTED_ENTRY')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    compactSpan(session, e1.seq, eLast.seq, 'Summary', 'cmp-cap')

    // 1. Tight max_chars: target seq MUST STILL BE PRESENT even though preceding neighbor is 6,000+ chars!
    const tightRead = executeSessionHistoryLookup(session, {
      action: 'read',
      seq: Number(target.seq),
      before: 3,
      after: 2,
      max_chars: 1200,
    })
    expect(tightRead.length).toBeLessThanOrEqual(1200)
    expect(tightRead).toContain('TARGET_NEEDLE_EXACT_VALUE_4242')
    expect(tightRead).toContain('[target]')
    expect(tightRead).toContain('Output truncated to fit the 1200-char cap')
    expect(tightRead).toContain('More compacted entries available')

    // 2. Hard ceiling cannot be bypassed even when caller passes huge max_chars
    const hugeCapAttempt = executeSessionHistoryLookup(session, {
      action: 'read',
      seq: Number(target.seq),
      before: 5,
      after: 5,
      max_chars: 999_999,
    })
    expect(hugeCapAttempt.length).toBeLessThanOrEqual(HARD_READ_MAX_CHARS)
    expect(hugeCapAttempt).toContain('TARGET_NEEDLE_EXACT_VALUE_4242')

    // 3. Neighbor tool_result is condensed, whereas reading the tool_result seq directly preserves its full body (up to cap)
    const asNeighbor = executeSessionHistoryLookup(session, {
      action: 'read',
      seq: Number(target.seq),
      before: 1,
      after: 0,
      max_chars: 8000,
    })
    expect(asNeighbor).toContain('tool result condensed')
    expect(asNeighbor).not.toContain('TOOL_END_MARKER')

    const asTarget = executeSessionHistoryLookup(session, {
      action: 'read',
      seq: Number(bigTool.seq),
      before: 0,
      after: 0,
      max_chars: 8000,
    })
    expect(asTarget).toContain('TOOL_END_MARKER')

    // 4. Reading a non-readable / missing seq provides nearest readable seq guidance
    const missingRead = executeSessionHistoryLookup(session, {
      action: 'read',
      seq: Number(eLast.seq) + 100,
    })
    expect(missingRead).toContain('not a readable compacted dialogue/tool entry')
    expect(missingRead).toContain(`previous seq ${String(eLast.seq)}`)

    // Ensure eAfter is referenced cleanly
    expect(Number(eAfter.seq)).toBeGreaterThan(Number(target.seq))
  })

  it('never splits UTF-16 surrogate pairs when clipping snippets or truncating reads at max_chars', () => {
    const session = createTestSession('sess-surrogates')
    appendSystem(session, 'System prompt')
    session.append('turn/start', { turn: 1 })
    const u1 = appendUser(session, `${'🚀🎉✨🌟'.repeat(250)} NEEDLE_EMOJI_42 ${'🚀🎉✨🌟'.repeat(250)}`)
    const a1 = appendAssistant(session, 1, 1, 'Done')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    compactSpan(session, u1.seq, a1.seq, 'Summary', 'cmp-emoji')

    const searchOut = executeSessionHistoryLookup(session, { action: 'search', query: 'NEEDLE_EMOJI_42' })
    expect(searchOut.isWellFormed()).toBe(true)
    expect(searchOut).toContain('NEEDLE_EMOJI_42')

    for (const cap of [500, 501, 502, 503, 777]) {
      const readOut = executeSessionHistoryLookup(session, {
        action: 'read',
        seq: Number(u1.seq),
        before: 0,
        after: 0,
        max_chars: cap,
      })
      expect(readOut.length).toBeLessThanOrEqual(cap)
      expect(readOut.isWellFormed(), `read output at cap ${String(cap)} must be well-formed UTF-16`).toBe(true)
    }
  })

  it('strictly isolates concurrent sessions sharing the same cwd and rejects cross-session parameters or missing agent context', async () => {
    const sharedCwd = resolve('/workspace/shared-project')
    const sessionA = createTestSession('sess-iso-A', { cwd: sharedCwd })
    const sessionB = createTestSession('sess-iso-B', { cwd: sharedCwd })

    appendSystem(sessionA, 'Sys A')
    sessionA.append('turn/start', { turn: 1 })
    const aU1 = appendUser(sessionA, 'ALPHA_PRIVATE_CREDENTIAL_A')
    const aR1 = appendAssistant(sessionA, 1, 1, 'Ack A')
    sessionA.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    compactSpan(sessionA, aU1.seq, aR1.seq, 'Summary A', 'cmp-A')

    appendSystem(sessionB, 'Sys B')
    sessionB.append('turn/start', { turn: 1 })
    const bU1 = appendUser(sessionB, 'BETA_PRIVATE_CREDENTIAL_B')
    const bR1 = appendAssistant(sessionB, 1, 1, 'Ack B')
    sessionB.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    compactSpan(sessionB, bU1.seq, bR1.seq, 'Summary B', 'cmp-B')

    const tool = createSessionHistoryLookupTool()
    const signal = new AbortController().signal

    // Session A sees ONLY A, never B
    const aSeesA = await tool.execute(
      { action: 'search', query: 'ALPHA_PRIVATE_CREDENTIAL_A' },
      { agent: mockAgent(sessionA), signal },
    )
    expect(aSeesA).toContain('ALPHA_PRIVATE_CREDENTIAL_A')

    const aSeesB = await tool.execute(
      { action: 'search', query: 'BETA_PRIVATE_CREDENTIAL_B' },
      { agent: mockAgent(sessionA), signal },
    )
    expect(aSeesB).toContain('No matches found')

    // Session B sees ONLY B, never A
    const bSeesB = await tool.execute(
      { action: 'search', query: 'BETA_PRIVATE_CREDENTIAL_B' },
      { agent: mockAgent(sessionB), signal },
    )
    expect(bSeesB).toContain('BETA_PRIVATE_CREDENTIAL_B')

    const bSeesA = await tool.execute(
      { action: 'search', query: 'ALPHA_PRIVATE_CREDENTIAL_A' },
      { agent: mockAgent(sessionB), signal },
    )
    expect(bSeesA).toContain('No matches found')

    // Rejects any session_id / sessionId attempt
    await expect(
      tool.execute(
        { action: 'search', query: 'BETA', session_id: 'sess-iso-B' },
        { agent: mockAgent(sessionA), signal },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' })

    // Rejects missing agent
    await expect(
      tool.execute({ action: 'search', query: 'ALPHA' }, { signal }),
    ).rejects.toMatchObject({ code: 'TOOL_CONTEXT_UNAVAILABLE' })

    // Rejects invalid arguments cleanly as HarnessError(INVALID_ARGS)
    await expect(
      tool.execute({ action: 'search', query: '   ' }, { agent: mockAgent(sessionA), signal }),
    ).rejects.toBeInstanceOf(HarnessError)
    await expect(
      tool.execute({ action: 'read', seq: -1 }, { agent: mockAgent(sessionA), signal }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' })

    // Honors aborted AbortSignal
    const aborted = new AbortController()
    aborted.abort(new Error('cancelled'))
    await expect(
      tool.execute({ action: 'search', query: 'ALPHA' }, { agent: mockAgent(sessionA), signal: aborted.signal }),
    ).rejects.toThrow('cancelled')
  })

  it('registers cleanly as a Cordis plugin subpath with read-only metadata, group-chat gating, DSH-safe JSON schema, and clear scope description', async () => {
    const ctx = new Context()
    const included: Array<{
      get(name: string, scope?: object): SessionHistoryLookupToolDefinition | undefined
      getAll(scope?: object): readonly SessionHistoryLookupToolDefinition[]
    }> = []
    const liveAgents = new Map<string, Agent>()
    const preExistingSingleSess = createTestSession('sess-preexisting-single')
    const preExistingSingleAgent = mockAgent(preExistingSingleSess)
    liveAgents.set(String(preExistingSingleSess.id), preExistingSingleAgent)

    ctx.provide('agents' as never, {
      list: () => [...liveAgents.values()],
      get: (sid: Session['id']) => liveAgents.get(String(sid)),
    } as never)
    ctx.provide('tools' as never, {
      include(registry: {
        get(name: string, scope?: object): SessionHistoryLookupToolDefinition | undefined
        getAll(scope?: object): readonly SessionHistoryLookupToolDefinition[]
      }) {
        included.push(registry)
        return () => {
          const idx = included.indexOf(registry)
          if (idx >= 0) included.splice(idx, 1)
        }
      },
    } as never)

    const fork = ctx.plugin(SessionHistoryLookupPlugin)
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(included).toHaveLength(1)
    const registry = included[0]!
    const unscoped = registry.getAll()
    expect(unscoped).toHaveLength(1)
    const tool = unscoped[0]!
    expect(tool.name).toBe(SESSION_HISTORY_LOOKUP_TOOL_NAME)
    expect(tool.description).toContain('CURRENT session')
    expect(tool.description).toContain('compaction')
    expect(tool.description).toContain('long-term memory')
    expect(tool.description).toContain('still visible')
    expect(tool.description).toContain('char_offset')

    // Pre-existing non-group agent in ctx.agents.list() is admitted immediately at plugin load
    expect(registry.get(SESSION_HISTORY_LOOKUP_TOOL_NAME, preExistingSingleAgent)).toBe(tool)
    expect(registry.getAll(preExistingSingleAgent)).toEqual([tool])

    // Group-chat gating via AgentToolRegistry (`tools.include`) AND `execute` defense-in-depth (P1-06)
    const singleSess = createTestSession('sess-single-when')
    const groupSess = createTestSession('sess-group-when')
    appendPluginRecord(
      groupSess,
      'plugin:apsis-group-chat/session' as never,
      { groupId: 'grp-test' } as never,
    )
    expect(isGroupChatSession(singleSess)).toBe(false)
    expect(isGroupChatSession(groupSess)).toBe(true)

    const singleAgent = mockAgent(singleSess)
    const groupAgent = mockAgent(groupSess)
    // Untracked agent is hidden by default until synced
    expect(registry.get(SESSION_HISTORY_LOOKUP_TOOL_NAME, singleAgent)).toBeUndefined()
    expect(registry.get(SESSION_HISTORY_LOOKUP_TOOL_NAME, groupAgent)).toBeUndefined()

    liveAgents.set(String(singleSess.id), singleAgent)
    liveAgents.set(String(groupSess.id), groupAgent)
    ctx.emit('agent/created' as never, { agent: singleAgent } as never)
    ctx.emit('agent/created' as never, { agent: groupAgent } as never)
    expect(registry.get(SESSION_HISTORY_LOOKUP_TOOL_NAME, singleAgent)).toBe(tool)
    expect(registry.getAll(singleAgent)).toEqual([tool])
    expect(registry.get(SESSION_HISTORY_LOOKUP_TOOL_NAME, groupAgent)).toBeUndefined()
    expect(registry.getAll(groupAgent)).toEqual([])

    // If a session later receives a group-chat marker via session/event, visibility drops immediately
    appendPluginRecord(
      singleSess,
      'plugin:apsis-group-chat/session' as never,
      { groupId: 'grp-late' } as never,
    )
    const lateGroupEvent = singleSess.snapshotEvents().at(-1)!
    ctx.emit('session/event' as never, singleSess as never, lateGroupEvent as never)
    expect(registry.get(SESSION_HISTORY_LOOKUP_TOOL_NAME, singleAgent)).toBeUndefined()
    expect(registry.getAll(singleAgent)).toEqual([])

    await expect(
      tool.execute(
        { action: 'search', query: 'anything' },
        { agent: mockAgent(groupSess), signal: new AbortController().signal },
      ),
    ).rejects.toMatchObject({ code: 'TOOL_CONTEXT_UNAVAILABLE' })
    expect(() =>
      executeSessionHistoryLookup(groupSess, { action: 'search', query: 'anything' }),
    ).toThrow(/group-chat/i)

    // Concurrency-safe for valid read-only calls, fail-closed on invalid args
    expect(tool.isConcurrencySafe({ action: 'search', query: 'abc' })).toBe(true)
    expect(tool.isConcurrencySafe({ action: 'read', seq: 3, char_offset: 500 })).toBe(true)
    expect(tool.isConcurrencySafe({ action: 'read', seq: 3, char_offset: -1 })).toBe(false)
    expect(tool.isConcurrencySafe({ action: 'bogus' })).toBe(false)

    // PresentCall emits restrained search/read GenericCallView (with char_offset when > 0) and safely returns undefined on invalid replay args
    expect(tool.presentCall({ action: 'search', query: 'foo' })).toEqual({
      card: 'generic',
      kind: 'search',
      title: 'Lookup compacted history',
      rawInput: 'foo',
    })
    expect(tool.presentCall({ action: 'read', seq: 12, before: 1, after: 2 })).toEqual({
      card: 'generic',
      kind: 'read',
      title: 'Read compacted seq 12',
      rawInput: { seq: 12, before: 1, after: 2 },
    })
    expect(tool.presentCall({ action: 'read', seq: 12, before: 0, after: 0, char_offset: 4096 })).toEqual({
      card: 'generic',
      kind: 'read',
      title: 'Read compacted seq 12',
      rawInput: { seq: 12, before: 0, after: 0, char_offset: 4096 },
    })
    expect(tool.presentCall({ action: 'invalid' })).toBeUndefined()

    // Output schema & render contract
    expect(tool.output.schema).toEqual({ type: 'string' })
    expect(tool.output.render({}, 'hello')).toEqual([{ type: 'text', text: 'hello' }])

    // JSON schema uses only DSH-supported keywords (no minimum/maximum/minLength/maxLength) and declares char_offset
    const serializedSchema = JSON.stringify(SESSION_HISTORY_LOOKUP_PARAMETERS_SCHEMA)
    expect(serializedSchema).toContain('"char_offset"')
    expect(serializedSchema).not.toContain('"minimum"')
    expect(serializedSchema).not.toContain('"maximum"')
    expect(serializedSchema).not.toContain('"minLength"')
    expect(serializedSchema).not.toContain('"maxLength"')
    expect(serializedSchema).not.toContain('session_id')

    fork.dispose()
    await new Promise(resolve => setTimeout(resolve, 20))
  })

  it('P1-01: strictly excludes fork-inherited parent history before and after local compaction, including locally pruned parent tool results', () => {
    const parent = createTestSession('sess-parent-fork')
    appendSystem(parent, 'System prompt')

    // Parent Turn 1 (compacted in parent before fork)
    parent.append('turn/start', { turn: 1 })
    const pU1 = appendUser(parent, 'PARENT_COMPACTED_SECRET_111')
    const pA1 = appendAssistant(parent, 1, 1, 'Parent reply 1')
    parent.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const parentCkpt = compactSpan(parent, pU1.seq, pA1.seq, 'Parent summary', 'cmp-parent-1')

    // Parent Turn 2 (still live at fork boundary, includes a tool/result)
    parent.append('turn/start', { turn: 2 })
    appendUser(parent, 'PARENT_LIVE_PROMPT_222')
    const pCallId = 'call-parent-0' as ToolCallId
    appendAssistant(parent, 2, 1, [
      { type: 'tool-call', id: pCallId, name: 'read', arguments: '{"path":"parent.env"}' },
    ])
    const pToolRes = appendToolResult(parent, 2, 1, 'call-parent-0', 'PARENT_RETAINED_TOOL_SECRET_222')
    const pA2 = appendAssistant(parent, 2, 2, 'Parent reply 2')
    parent.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // Fork child at parent's latest event
    const boundary = SessionSeq(Number(parent.seq) - 1)
    const forkSeed = buildForkSeed(parent.snapshotEvents(), boundary)
    const inheritedCount = SessionLogOffset(Number(boundary) + 1)
    const childId = SessionId('sess-child-fork')
    const child = createDetachedTestSession(
      childId,
      forkSeed,
      {
        version: SESSION_FORMAT_VERSION,
        id: childId,
        createdAt: 1_765_000_010_000,
        parentSession: parent.id,
        isSeeded: true,
      },
      inheritedCount,
    )

    // (a) Before local compaction: child MUST NOT see parent's pre-fork compacted turns
    const beforeChildCompact = executeSessionHistoryLookup(child, {
      action: 'search',
      query: 'PARENT_COMPACTED_SECRET_111',
    })
    expect(beforeChildCompact).toContain('No compacted history in this session')
    expect(buildCompactedHistoryCorpus(child).entries).toHaveLength(0)

    // (b) Child's local tool-result-pruner rewrites the inherited parent tool/result,
    //     then child adds its own Turn 3 and runs a local compaction covering [parentCkpt .. childReply]
    const prunedParentTool = child.append(
      'tool/result',
      {
        ...pToolRes.data,
        message: freezeMessage({
          ...pToolRes.data.message,
          content: [{ type: 'text', text: 'PRUNED_PARENT_TOOL_SECRET_333' }],
        }),
      },
      {
        surfaceOp: { op: 'replace', startSeq: pToolRes.seq, endSeq: pToolRes.seq },
        sourceEventSeqs: [pToolRes.seq],
      },
    )
    expect(child.isOwnSeq(prunedParentTool.seq)).toBe(true)

    child.append('turn/start', { turn: 3 })
    const childU3 = appendUser(child, 'CHILD_OWN_SECRET_444')
    const childA3 = appendAssistant(child, 3, 1, 'Child own reply 444')
    child.append('turn/end', { turn: 3, reason: { kind: 'completed' } })

    child.append('turn/start', { turn: 4 })
    appendUser(child, 'Child live turn 4')
    child.append('turn/end', { turn: 4, reason: { kind: 'completed' } })

    compactSpan(child, parentCkpt.seq, childA3.seq, 'Child summary', 'cmp-child-1')

    const childCorpus = buildCompactedHistoryCorpus(child)
    expect(childCorpus.compactionCount).toBe(1)
    expect(childCorpus.entries.map(e => e.seq)).toEqual([Number(childU3.seq), Number(childA3.seq)])

    expect(executeSessionHistoryLookup(child, { action: 'search', query: 'CHILD_OWN_SECRET_444' })).toContain(
      `seq ${String(childU3.seq)}`,
    )
    for (const parentSecret of [
      'PARENT_COMPACTED_SECRET_111',
      'PARENT_LIVE_PROMPT_222',
      'PARENT_RETAINED_TOOL_SECRET_222',
      'PRUNED_PARENT_TOOL_SECRET_333',
      'Parent reply 2',
    ]) {
      expect(
        executeSessionHistoryLookup(child, { action: 'search', query: parentSecret }),
        `parent secret "${parentSecret}" must not leak into child`,
      ).toContain('No matches found')
    }
    expect(Number(pA2.seq)).toBeLessThan(Number(inheritedCount))
  })

  it('P1-02: ignores compaction branches removed by non-compaction replacements and does not use permissive sourceEventSeqs fallback', () => {
    const session = createTestSession('sess-checkpoint-removed')
    appendSystem(session, 'System prompt')
    session.append('turn/start', { turn: 1 })
    const u1 = appendUser(session, 'ORPHANED_CHECKPOINT_SECRET_555')
    const a1 = appendAssistant(session, 1, 1, 'Reply 1')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const ckpt1 = compactSpan(session, u1.seq, a1.seq, 'Summary 1', 'cmp-orphan')
    expect(executeSessionHistoryLookup(session, { action: 'search', query: 'ORPHANED_CHECKPOINT_SECRET_555' })).toContain(
      `seq ${String(u1.seq)}`,
    )

    // Now a non-compaction replacement removes `ckpt1` from the active surface
    session.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: 'Fresh rewritten turn replacing checkpoint' }],
        source: { kind: 'user' },
      }),
      {
        surfaceOp: { op: 'replace', startSeq: ckpt1.seq, endSeq: ckpt1.seq },
        sourceEventSeqs: [ckpt1.seq],
      },
    )

    const afterRemoval = executeSessionHistoryLookup(session, {
      action: 'search',
      query: 'ORPHANED_CHECKPOINT_SECRET_555',
    })
    expect(afterRemoval).toContain('No compacted history in this session')
    expect(buildCompactedHistoryCorpus(session).entries).toHaveLength(0)

    // Malformed mock log with invalid replace range must NOT fall back to sourceEventSeqs
    const fakeEvent0 = {
      type: 'user/message',
      seq: SessionSeq(0),
      time: 1000,
      surfaceOp: 'append',
      data: createUserMessage({ content: [{ type: 'text', text: 'NEVER_FALLBACK_SECRET' }], source: { kind: 'user' } }),
    }
    const fakeInvalidReplace = {
      type: 'user/message',
      seq: SessionSeq(1),
      time: 2000,
      surfaceOp: { op: 'replace', startSeq: SessionSeq(999), endSeq: SessionSeq(999) },
      sourceEventSeqs: [SessionSeq(0)],
      data: createUserMessage({
        content: [{ type: 'text', text: '<compacted-summary>bad</compacted-summary>' }],
        source: compactCheckpointSource(CompactionId('cmp-invalid')),
      }),
    }
    const mockMalformedSession = {
      id: SessionId('mock-malformed'),
      header: { version: SESSION_FORMAT_VERSION, id: SessionId('mock-malformed'), createdAt: 1000, isSeeded: false },
      surface: { nodes: [SessionSeq(0), SessionSeq(1)] },
      snapshotEvents: () => [fakeEvent0, fakeInvalidReplace],
    } as unknown as Session
    expect(buildCompactedHistoryCorpus(mockMalformedSession).entries).toHaveLength(0)
  })

  it('P1-03 & P2-01: resolves toolName at event time across reused callIds, propagates across tool-result-pruner rewrites, and preserves exact logical surface order', () => {
    const session = createTestSession('sess-callid-and-order')
    appendSystem(session, 'System prompt')

    const reusedId = 'call_0' as ToolCallId

    // Turn 1: `call_0` is `read`
    session.append('turn/start', { turn: 1 })
    const u1 = appendUser(session, 'Check file A')
    const a1 = appendAssistant(session, 1, 1, [
      { type: 'tool-call', id: reusedId, name: 'read', arguments: '{"path":"a.ts"}' },
    ])
    const trRead1 = appendToolResult(session, 1, 1, 'call_0', 'REAL_FILE_OUTPUT_AAA')
    const a1Final = appendAssistant(session, 1, 2, 'Turn 1 complete.')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // Turn 2: `call_0` is reused for `session_history_lookup`!
    session.append('turn/start', { turn: 2 })
    const u2 = appendUser(session, 'Look up earlier turn')
    appendAssistant(session, 2, 1, [
      { type: 'tool-call', id: reusedId, name: 'session_history_lookup', arguments: '{"action":"search","query":"x"}' },
    ])
    const trLookup2 = appendToolResult(session, 2, 1, 'call_0', 'LOOKUP_ECHO_LEAK_BBB')
    const a2Final = appendAssistant(session, 2, 2, 'Turn 2 complete.')
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // Turn 3: `call_0` is reused AGAIN for `bash`!
    session.append('turn/start', { turn: 3 })
    const u3 = appendUser(session, 'Run test')
    const a3 = appendAssistant(session, 3, 1, [
      { type: 'tool-call', id: reusedId, name: 'bash', arguments: '{"cmd":"pnpm test"}' },
    ])
    const trBash3 = appendToolResult(session, 3, 1, 'call_0', 'REAL_BASH_OUTPUT_CCC')
    const a3Final = appendAssistant(session, 3, 2, 'Turn 3 complete.')
    session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })

    // Pruner rewrites BOTH Turn 1's `read` result (seq earlier) AND Turn 2's `session_history_lookup` result AFTER Turn 3!
    const prunedRead1 = session.append(
      'tool/result',
      {
        ...trRead1.data,
        message: freezeMessage({
          ...trRead1.data.message,
          content: [{ type: 'text', text: 'PRUNED_REAL_FILE_OUTPUT_AAA' }],
        }),
      },
      {
        surfaceOp: { op: 'replace', startSeq: trRead1.seq, endSeq: trRead1.seq },
        sourceEventSeqs: [trRead1.seq],
      },
    )
    session.append(
      'tool/result',
      {
        ...trLookup2.data,
        message: freezeMessage({
          ...trLookup2.data.message,
          content: [{ type: 'text', text: 'PRUNED_LOOKUP_ECHO_LEAK_BBB' }],
        }),
      },
      {
        surfaceOp: { op: 'replace', startSeq: trLookup2.seq, endSeq: trLookup2.seq },
        sourceEventSeqs: [trLookup2.seq],
      },
    )

    // Compact turns 1..3
    compactSpan(session, u1.seq, a3Final.seq, 'Summary of turns 1-3', 'cmp-reuse')

    const corpus = buildCompactedHistoryCorpus(session)
    // Logical surface order MUST keep `prunedRead1` right between `a1` and `a1Final` (NOT sorted to the end by seq!)
    expect(corpus.entries.map(e => e.seq)).toEqual([
      Number(u1.seq),
      Number(a1.seq),
      Number(prunedRead1.seq),
      Number(a1Final.seq),
      Number(u2.seq),
      Number(a2Final.seq),
      Number(u3.seq),
      Number(a3.seq),
      Number(trBash3.seq),
      Number(a3Final.seq),
    ])

    // Tool names resolved per-event-time and propagated across pruner
    const readEntry = corpus.entries.find(e => e.seq === Number(prunedRead1.seq))
    const bashEntry = corpus.entries.find(e => e.seq === Number(trBash3.seq))
    expect(readEntry?.toolName).toBe('read')
    expect(bashEntry?.toolName).toBe('bash')

    // Pruned session_history_lookup echo is STILL suppressed even though Turn 3 reused call_0 for bash!
    expect(
      executeSessionHistoryLookup(session, { action: 'search', query: 'LOOKUP_ECHO_LEAK_BBB' }),
    ).toContain('No matches found')

    // P2-01: reading `prunedRead1` with before=1, after=1 hits its true logical neighbors `a1` and `a1Final`!
    const windowOut = executeSessionHistoryLookup(session, {
      action: 'read',
      seq: Number(prunedRead1.seq),
      before: 1,
      after: 1,
    })
    expect(windowOut).toContain(`seq ${String(a1.seq)}`)
    expect(windowOut).toContain(`seq ${String(prunedRead1.seq)} | turn 1 | tool_result (read)`)
    expect(windowOut).toContain(`seq ${String(a1Final.seq)}`)
    expect(windowOut).not.toContain(`seq ${String(a3Final.seq)}`)
  })

  it('P1-04 & P2-07: preserves target text at max_chars=500 with before=2/after=2 and supports full char_offset pagination + search offset hints', () => {
    const session = createTestSession('sess-small-cap-and-offset')
    appendSystem(session, 'System prompt')
    session.append('turn/start', { turn: 1 })

    const n1 = appendUser(session, `NEIGHBOR_BEFORE_1 ${'A'.repeat(2500)}`)
    appendAssistant(session, 1, 1, `NEIGHBOR_BEFORE_2 ${'B'.repeat(2500)}`)
    const shortTarget = appendUser(session, 'SHORT_TARGET_TOKEN_5432')
    const hugeTargetText =
      `EARLY_SEG_1 ${'m'.repeat(5500)} MIDDLE_SEG_2 ${'n'.repeat(5500)} FINAL_TAIL_NEEDLE_8899`
    const hugeTarget = appendAssistant(session, 1, 2, hugeTargetText)
    appendUser(session, `NEIGHBOR_AFTER_1 ${'C'.repeat(2500)}`)
    const nLast = appendAssistant(session, 1, 3, `NEIGHBOR_AFTER_2 ${'D'.repeat(2500)}`)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    compactSpan(session, n1.seq, nLast.seq, 'Summary', 'cmp-offset')

    // 1. P1-04: Short target at max_chars=500 with before=2, after=2 MUST keep target 100% untruncated with NO bogus char_offset!
    const shortAt500 = executeSessionHistoryLookup(session, {
      action: 'read',
      seq: Number(shortTarget.seq),
      before: 2,
      after: 2,
      max_chars: 500,
    })
    expect(shortAt500.length).toBeLessThanOrEqual(500)
    expect(shortAt500).toContain('SHORT_TARGET_TOKEN_5432')
    expect(shortAt500).not.toContain('char_offset=')

    // 2. P1-04: Huge target at max_chars=500 with before=2, after=2 MUST preserve target start + emit exact char_offset!
    const hugeAt500 = executeSessionHistoryLookup(session, {
      action: 'read',
      seq: Number(hugeTarget.seq),
      before: 2,
      after: 2,
      max_chars: 500,
    })
    expect(hugeAt500.length).toBeLessThanOrEqual(500)
    expect(hugeAt500).toContain('EARLY_SEG_1')
    expect(hugeAt500).toMatch(/char_offset=\d+/)

    // 3. P2-07: Search for tail needle emits suggested `char_offset=` so model can jump directly there
    const searchTail = executeSessionHistoryLookup(session, {
      action: 'search',
      query: 'FINAL_TAIL_NEEDLE_8899',
    })
    const offsetMatch = /char_offset=(\d+)/.exec(searchTail)
    expect(offsetMatch).not.toBeNull()
    const jumpOffset = Number(offsetMatch![1])
    expect(jumpOffset).toBeGreaterThan(8000)

    const jumpedRead = executeSessionHistoryLookup(session, {
      action: 'read',
      seq: Number(hugeTarget.seq),
      before: 0,
      after: 0,
      char_offset: jumpOffset,
      max_chars: 2000,
    })
    expect(jumpedRead.length).toBeLessThanOrEqual(2000)
    expect(jumpedRead).toContain('FINAL_TAIL_NEEDLE_8899')

    // 4. P2-07: Sequential char_offset pagination walks the entire 11k+ message to the end cleanly
    let curOffset = 0
    let combinedPages = ''
    for (let page = 0; page < 8; page += 1) {
      const pageOut = executeSessionHistoryLookup(session, {
        action: 'read',
        seq: Number(hugeTarget.seq),
        before: 0,
        after: 0,
        max_chars: 4000,
        char_offset: curOffset,
      })
      expect(pageOut.length).toBeLessThanOrEqual(4000)
      combinedPages += '\n' + pageOut
      const nextMatch = /next char_offset=(\d+)/.exec(pageOut)
      if (!nextMatch) break
      const nextOffset = Number(nextMatch[1])
      expect(nextOffset).toBeGreaterThan(curOffset)
      curOffset = nextOffset
    }
    expect(combinedPages).toContain('EARLY_SEG_1')
    expect(combinedPages).toContain('MIDDLE_SEG_2')
    expect(combinedPages).toContain('FINAL_TAIL_NEEDLE_8899')

    // 5. Out-of-bounds char_offset returns clear hint
    const pastEnd = executeSessionHistoryLookup(session, {
      action: 'read',
      seq: Number(hugeTarget.seq),
      char_offset: 999_999,
    })
    expect(pastEnd).toContain('is past the end of seq')
  })

  it('P1-05: strips nested same-name XML tags in true O(N) time and supports cooperative AbortSignal and timeoutMs interruption', async () => {
    // Nested same-name tags
    expect(stripInternalXmlBlocks('<think>outer <think>inner</think> still outer</think>VISIBLE')).toBe(
      'VISIBLE',
    )
    expect(stripInternalXmlBlocks('PRE <think>unclosed <think>inner</think> POST')).toBe(
      'PRE <think>unclosed  POST',
    )

    // Linear-time stress check on 50,000 unclosed tags (O(N²) would take seconds; O(N) finishes in <200ms)
    const startMs = Date.now()
    const stressInput = '<runtime-context>'.repeat(50_000) + 'TAIL_PROSE'
    const stressOut = stripInternalXmlBlocks(stressInput)
    const elapsedMs = Date.now() - startMs
    expect(stressOut.endsWith('TAIL_PROSE')).toBe(true)
    expect(elapsedMs).toBeLessThan(500)

    // Cooperative async AbortSignal & deadline interruption across a large compacted session
    const bigSess = createTestSession('sess-coop-async')
    appendSystem(bigSess, 'System prompt')
    bigSess.append('turn/start', { turn: 1 })
    const first = appendUser(bigSess, 'Turn 0 seed')
    let last: SessionEvent = first
    for (let i = 0; i < 200; i += 1) {
      last = appendUser(bigSess, `Chunk ${String(i)} ${'payload '.repeat(200)}`)
    }
    bigSess.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    compactSpan(bigSess, first.seq, last.seq, 'Big summary', 'cmp-big')

    // Mid-run abort fires during cooperative yield
    const ac = new AbortController()
    setImmediate(() => ac.abort(new Error('mid-run-abort')))
    await expect(
      executeSessionHistoryLookupAsync(
        bigSess,
        { action: 'search', query: 'Chunk 199' },
        { signal: ac.signal },
      ),
    ).rejects.toThrow('mid-run-abort')

    // Already-expired wall-clock deadline rejects with TIMEOUT
    await expect(
      executeSessionHistoryLookupAsync(
        bigSess,
        { action: 'search', query: 'Chunk 199' },
        { deadlineMs: Date.now() - 1 },
      ),
    ).rejects.toMatchObject({ code: 'TIMEOUT' })
  })

  it('P2-02, P2-03, P2-04: handles Turkish İ case-folding without drift, cross-block XML tags, and ANSI-colored CLI output', () => {
    const session = createTestSession('sess-unicode-xml-ansi')
    appendSystem(session, 'System prompt')
    session.append('turn/start', { turn: 1 })

    // P2-02: Turkish capital İ (`\u0130`) expands from 1 -> 2 UTF-16 units on `.toLowerCase()`
    const turkishPrefix = 'İ'.repeat(160)
    const uTurkish = appendUser(
      session,
      `${turkishPrefix}<THINK>STRIPPED_AFTER_I</THINK> MATCH_TARGET_TURKISH ${'z'.repeat(140)}`,
    )

    // P2-03: `<think>...</think>` split across multiple `text` blocks (with an interleaved `reasoning` block)
    const aCrossBlock = appendAssistant(session, 1, 1, [
      { type: 'text', text: 'Visible start <think>CROSS_BLOCK_SECRET_1 ' },
      { type: 'reasoning', text: 'REASONING_BLOCK_SECRET' },
      { type: 'text', text: 'CROSS_BLOCK_SECRET_2</think> Visible finish.' },
    ])

    // P2-04: Heavy ANSI CSI + OSC colored terminal output
    const ansiCallId = 'call-ansi-1' as ToolCallId
    appendAssistant(session, 1, 2, [
      { type: 'tool-call', id: ansiCallId, name: 'bash', arguments: '{"cmd":"vitest run"}' },
    ])
    const ansiLog =
      '\x1b]0;vitest\x07' +
      Array.from(
        { length: 30 },
        (_, i) => `\x1b[32m✓\x1b[0m \x1b[1mtest-${String(i)}\x1b[0m \x1b[90m(12ms)\x1b[0m`,
      ).join('\n') +
      '\n\x1b[31mERROR_LINE_ANSI_777\x1b[0m'
    const trAnsi = appendToolResult(session, 1, 2, 'call-ansi-1', ansiLog)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    compactSpan(session, uTurkish.seq, trAnsi.seq, 'Summary', 'cmp-p2')

    // P2-02 checks
    const turkishSearch = executeSessionHistoryLookup(session, {
      action: 'search',
      query: 'match_target_turkish',
    })
    expect(turkishSearch.isWellFormed()).toBe(true)
    expect(turkishSearch).toContain('MATCH_TARGET_TURKISH')
    expect(turkishSearch).not.toContain('STRIPPED_AFTER_I')
    expect(
      executeSessionHistoryLookup(session, { action: 'search', query: 'STRIPPED_AFTER_I' }),
    ).toContain('No matches found')

    // P2-03 checks
    expect(
      executeSessionHistoryLookup(session, { action: 'search', query: 'CROSS_BLOCK_SECRET_1' }),
    ).toContain('No matches found')
    expect(
      executeSessionHistoryLookup(session, { action: 'search', query: 'CROSS_BLOCK_SECRET_2' }),
    ).toContain('No matches found')
    const crossRead = executeSessionHistoryLookup(session, {
      action: 'read',
      seq: Number(aCrossBlock.seq),
      before: 0,
      after: 0,
    })
    expect(crossRead).toContain('Visible start')
    expect(crossRead).toContain('Visible finish.')
    expect(crossRead).not.toContain('CROSS_BLOCK_SECRET')

    // P2-04 checks: ANSI output preserved as readable plain text (not omitted as binary!)
    const ansiSearch = executeSessionHistoryLookup(session, {
      action: 'search',
      query: 'ERROR_LINE_ANSI_777',
    })
    expect(ansiSearch).toContain(`seq ${String(trAnsi.seq)}`)
    expect(ansiSearch).toContain('ERROR_LINE_ANSI_777')
    expect(ansiSearch).not.toContain('\x1b')
    expect(ansiSearch).not.toContain('omitted binary payload')
  })

  it('P2-05 & P2-06: normalizes query whitespace, refuses silent >12 multi-term truncation, and strictly enforces 12,000-char search cap', () => {
    const session = createTestSession('sess-search-hardening')
    appendSystem(session, 'System prompt')
    session.append('turn/start', { turn: 1 })

    const first = appendUser(session, 'alpha\nbeta gamma delta epsilon zeta eta theta iota kappa lambda mu')
    const longQuery = 'Q'.repeat(480) + '_MATCH_KEY'
    let last: SessionEvent = first
    for (let i = 0; i < 55; i += 1) {
      last = appendUser(
        session,
        `Entry_${String(i)} prefix context ${'x'.repeat(120)} ${longQuery} ${'y'.repeat(120)}`,
      )
    }
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    compactSpan(session, first.seq, last.seq, 'Summary', 'cmp-s-cap')

    // P2-05 (a): Whitespace normalized consistently across query and text
    const wsHit = executeSessionHistoryLookup(session, {
      action: 'search',
      query: 'alpha   \t\n  beta',
    })
    expect(wsHit).toContain('Found 1 match')
    expect(wsHit).toContain(`seq ${String(first.seq)}`)

    // P2-05 (b): >12 distinct terms where terms 1..12 match but 13..14 do NOT -> MUST NOT claim matched all terms!
    const over12Query =
      'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu MISSING_TERM_13 MISSING_TERM_14'
    const over12Out = executeSessionHistoryLookup(session, {
      action: 'search',
      query: over12Query,
    })
    expect(over12Out).toContain('No matches found')
    expect(over12Out).not.toContain('matched all terms')
    expect(over12Out).toContain('limited to 12 distinct terms')

    // P2-06: 490-char query + limit=50 MUST stay strictly <= HARD_SEARCH_OUTPUT_MAX_CHARS (12,000)
    const heavySearch = executeSessionHistoryLookup(session, {
      action: 'search',
      query: longQuery,
      limit: 50,
    })
    expect(heavySearch.length).toBeLessThanOrEqual(HARD_SEARCH_OUTPUT_MAX_CHARS)
    expect(heavySearch).toContain('Found 55 matches')
    expect(heavySearch).toContain('12000-char cap')
  })

  it('R2 P1-01: keeps verbatim forked regenerate copies excluded on later compaction while retaining genuine local user edits', () => {
    const parent = createTestSession('sess-parent-regen')
    appendSystem(parent, 'System prompt')

    parent.append('turn/start', { turn: 1 })
    const pU1 = appendUser(parent, 'PARENT_TURN1_REGEN_SECRET_101')
    const pA1 = appendAssistant(parent, 1, 1, 'Parent reply 1')
    parent.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // Fork child at parent's latest event
    const boundary = SessionSeq(Number(parent.seq) - 1)
    const forkSeed = buildForkSeed(parent.snapshotEvents(), boundary)
    const inheritedCount = SessionLogOffset(Number(boundary) + 1)
    const childId = SessionId('sess-child-regen')
    const child = createDetachedTestSession(
      childId,
      forkSeed,
      {
        version: SESSION_FORMAT_VERSION,
        id: childId,
        createdAt: 1_765_000_020_000,
        parentSession: parent.id,
        isSeeded: true,
      },
      inheritedCount,
    )

    // 1. Regenerate #1 on forked session: replaces [pU1 .. pA1] with verbatim structuredClone of parent prompt
    const regen1 = child.append(
      'user/message',
      createUserMessage({
        content: structuredClone(pU1.data.content),
        source: { kind: 'user' },
      }),
      {
        surfaceOp: { op: 'replace', startSeq: pU1.seq, endSeq: pA1.seq },
        sourceEventSeqs: [pU1.seq, pA1.seq],
      },
    )
    expect(child.isOwnSeq(regen1.seq)).toBe(true)
    child.append('turn/start', { turn: 2 })
    const childRegenReply1 = appendAssistant(child, 2, 1, 'CHILD_REGEN_REPLY_V1')
    child.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // 2. Chained Regenerate #2: replaces [regen1 .. childRegenReply1] with another verbatim copy of the same parent prompt
    const regen2 = child.append(
      'user/message',
      createUserMessage({
        content: structuredClone(regen1.data.content),
        source: { kind: 'user' },
      }),
      {
        surfaceOp: { op: 'replace', startSeq: regen1.seq, endSeq: childRegenReply1.seq },
        sourceEventSeqs: [regen1.seq, childRegenReply1.seq],
      },
    )
    child.append('turn/start', { turn: 3 })
    const childRegenReply2 = appendAssistant(child, 3, 1, 'CHILD_REGEN_REPLY_V2_KEEP')
    child.append('turn/end', { turn: 3, reason: { kind: 'completed' } })

    // Compact [regen2 .. childRegenReply2]
    compactSpan(child, regen2.seq, childRegenReply2.seq, 'Summary after regen', 'cmp-regen')

    // Verbatim regenerated parent prompt MUST stay excluded; child's own reply MUST be searchable!
    expect(
      executeSessionHistoryLookup(child, { action: 'search', query: 'PARENT_TURN1_REGEN_SECRET_101' }),
    ).toContain('No matches found')
    expect(
      executeSessionHistoryLookup(child, { action: 'search', query: 'CHILD_REGEN_REPLY_V2_KEEP' }),
    ).toContain(`seq ${String(childRegenReply2.seq)}`)

    // 3. Separate fork where user genuinely EDITS the inherited prompt text -> MUST remain local & searchable!
    const childEditId = SessionId('sess-child-edit')
    const childEdit = createDetachedTestSession(
      childEditId,
      buildForkSeed(parent.snapshotEvents(), boundary),
      {
        version: SESSION_FORMAT_VERSION,
        id: childEditId,
        createdAt: 1_765_000_025_000,
        parentSession: parent.id,
        isSeeded: true,
      },
      inheritedCount,
    )
    const editedUser = childEdit.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: 'CHILD_GENUINELY_EDITED_PROMPT_909' }],
        source: { kind: 'user' },
      }),
      {
        surfaceOp: { op: 'replace', startSeq: pU1.seq, endSeq: pA1.seq },
        sourceEventSeqs: [pU1.seq, pA1.seq],
      },
    )
    childEdit.append('turn/start', { turn: 2 })
    const editReply = appendAssistant(childEdit, 2, 1, 'Reply to edited prompt')
    childEdit.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    compactSpan(childEdit, editedUser.seq, editReply.seq, 'Summary after edit', 'cmp-edit')

    expect(
      executeSessionHistoryLookup(childEdit, {
        action: 'search',
        query: 'CHILD_GENUINELY_EDITED_PROMPT_909',
      }),
    ).toContain(`seq ${String(editedUser.seq)}`)
  })

  it('R2 P1-03: resolves duplicate callIds within the same (turn, step) via sourceEventSeqs first and consumable FIFO fallback second', () => {
    // Part A: Real DSH BatchSettlement shape (`tool/call` + `sourceEventSeqs: [callSeq]` on `tool/result`),
    // even when `session_history_lookup` settles OUT OF ORDER before `read`!
    const sessionA = createTestSession('sess-dup-callid-src')
    appendSystem(sessionA, 'System prompt')
    sessionA.append('turn/start', { turn: 1 })
    const u1 = appendUser(sessionA, 'Inspect config and old history')
    const dupId = 'call_dup_0' as ToolCallId
    appendAssistant(sessionA, 1, 1, [
      { type: 'tool-call', id: dupId, name: 'read', arguments: '{"path":"config.json"}' },
      {
        type: 'tool-call',
        id: dupId,
        name: 'session_history_lookup',
        arguments: '{"action":"search","query":"old"}',
      },
    ])
    const tcRead = sessionA.append('tool/call', {
      turn: 1,
      step: 1,
      callId: dupId,
      name: 'read',
      arguments: '{"path":"config.json"}',
    })
    const tcLookup = sessionA.append('tool/call', {
      turn: 1,
      step: 1,
      callId: dupId,
      name: 'session_history_lookup',
      arguments: '{"action":"search","query":"old"}',
    })
    // Out-of-order settlement: `session_history_lookup` commits BEFORE `read`!
    sessionA.append(
      'tool/result',
      {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: dupId,
          content: [{ type: 'text', text: 'ECHO_LEAK_OUT_OF_ORDER_111' }],
          isError: false,
        }),
      },
      { surfaceOp: 'append', sourceEventSeqs: [tcLookup.seq] },
    )
    const trReadA = sessionA.append(
      'tool/result',
      {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: dupId,
          content: [{ type: 'text', text: 'REAL_READ_CONTENT_222' }],
          isError: false,
        }),
      },
      { surfaceOp: 'append', sourceEventSeqs: [tcRead.seq] },
    )
    const aEndA = appendAssistant(sessionA, 1, 2, 'Done A')
    sessionA.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    compactSpan(sessionA, u1.seq, aEndA.seq, 'Summary A', 'cmp-dup-a')

    const corpusA = buildCompactedHistoryCorpus(sessionA)
    const readEntryA = corpusA.entries.find(e => e.seq === Number(trReadA.seq))
    expect(readEntryA?.toolName).toBe('read')
    expect(
      executeSessionHistoryLookup(sessionA, { action: 'search', query: 'REAL_READ_CONTENT_222' }),
    ).toContain('tool_result (read)')
    expect(
      executeSessionHistoryLookup(sessionA, { action: 'search', query: 'ECHO_LEAK_OUT_OF_ORDER_111' }),
    ).toContain('No matches found')

    // Part B: Fallback without `tool/call` events or `sourceEventSeqs` -> consumable FIFO per (turn, step, callId)
    const sessionB = createTestSession('sess-dup-callid-fifo')
    appendSystem(sessionB, 'System prompt')
    sessionB.append('turn/start', { turn: 1 })
    const u1B = appendUser(sessionB, 'Same-step dup callId without sourceEventSeqs')
    appendAssistant(sessionB, 1, 1, [
      { type: 'tool-call', id: dupId, name: 'read', arguments: '{"path":"a.txt"}' },
      {
        type: 'tool-call',
        id: dupId,
        name: 'session_history_lookup',
        arguments: '{"action":"search","query":"x"}',
      },
    ])
    const trReadB = appendToolResult(sessionB, 1, 1, 'call_dup_0', 'FIFO_READ_CONTENT_333')
    appendToolResult(sessionB, 1, 1, 'call_dup_0', 'FIFO_LOOKUP_ECHO_LEAK_444')
    const aEndB = appendAssistant(sessionB, 1, 2, 'Done B')
    sessionB.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    compactSpan(sessionB, u1B.seq, aEndB.seq, 'Summary B', 'cmp-dup-b')

    const corpusB = buildCompactedHistoryCorpus(sessionB)
    expect(corpusB.entries.find(e => e.seq === Number(trReadB.seq))?.toolName).toBe('read')
    expect(
      executeSessionHistoryLookup(sessionB, { action: 'search', query: 'FIFO_READ_CONTENT_333' }),
    ).toContain('tool_result (read)')
    expect(
      executeSessionHistoryLookup(sessionB, { action: 'search', query: 'FIFO_LOOKUP_ECHO_LEAK_444' }),
    ).toContain('No matches found')
  })

  it('R2 P1-04: unconditionally enforces <= max_chars (including exact [before, 280*x, after] @ 500 repro and full length sweep)', () => {
    // Exact repro from Codex Round 2: [before, 280*'x', after], read(seq=middle, before=1, after=1, max_chars=500)
    const session = createTestSession('sess-500-exact-repro')
    appendSystem(session, 'System prompt')
    session.append('turn/start', { turn: 1 })
    const beforeEv = appendUser(session, 'Before entry context ' + 'b'.repeat(200))
    const middleBody = 'x'.repeat(280)
    const middleEv = appendAssistant(session, 1, 1, middleBody)
    const afterEv = appendUser(session, 'After entry context ' + 'a'.repeat(200))
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    compactSpan(session, beforeEv.seq, afterEv.seq, 'Summary', 'cmp-500-repro')

    const out = executeSessionHistoryLookup(session, {
      action: 'read',
      seq: Number(middleEv.seq),
      before: 1,
      after: 1,
      max_chars: 500,
    })
    expect(out.length).toBeLessThanOrEqual(500)
    expect(out).toContain(middleBody)
    expect(out.isWellFormed()).toBe(true)

    // Sweep target body lengths across the entire boundary zone for both windowed and single-entry reads
    for (const bodyLen of [10, 120, 250, 280, 320, 350, 375, 400, 440, 500, 900, 2400]) {
      const sweepSess = createTestSession(`sess-sweep-${String(bodyLen)}`)
      appendSystem(sweepSess, 'System prompt')
      sweepSess.append('turn/start', { turn: 1 })
      const b = appendUser(sweepSess, 'PRE_' + 'p'.repeat(220))
      const m = appendAssistant(sweepSess, 1, 1, `START_${'x'.repeat(bodyLen)}_END`)
      const a = appendUser(sweepSess, 'POST_' + 'q'.repeat(220))
      sweepSess.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      compactSpan(sweepSess, b.seq, a.seq, 'Summary', `cmp-sw-${String(bodyLen)}`)

      for (const window of [
        { before: 1, after: 1 },
        { before: 0, after: 0 },
      ]) {
        const res = executeSessionHistoryLookup(sweepSess, {
          action: 'read',
          seq: Number(m.seq),
          before: window.before,
          after: window.after,
          max_chars: 500,
        })
        expect(
          res.length,
          `bodyLen=${String(bodyLen)} window=${JSON.stringify(window)} exceeded 500`,
        ).toBeLessThanOrEqual(500)
        expect(res).toContain('START_')
        expect(res.isWellFormed()).toBe(true)
      }
    }
  })

  it('R2 P1-05: interrupts a single 1.8M-char entry promptly on timeoutMs/AbortSignal and merges cross-nested XML linearly without sort', async () => {
    // (a) Linear XML merge handles cross-nested and deeply nested tags identically
    expect(
      stripInternalXmlBlocks('<think>a<system-reminder>b</think>c</system-reminder>VISIBLE_AFTER_CROSS'),
    ).toBe('VISIBLE_AFTER_CROSS')
    const nestedStart = Date.now()
    const manyPaired = `${'<think>noise</think>'.repeat(20_000)}TAIL_MARKER`
    expect(stripInternalXmlBlocks(manyPaired)).toBe('TAIL_MARKER')
    expect(Date.now() - nestedStart).toBeLessThan(500)

    // (b) Single 1.8M-char compacted entry yields every ~32KB inside sanitization AND search view
    const hugeSess = createTestSession('sess-single-1_8m')
    appendSystem(hugeSess, 'System prompt')
    hugeSess.append('turn/start', { turn: 1 })
    const hugePayload =
      `${'<think label="x /> y">hidden</think> '.repeat(2_000)}${'alpha βeta İgamma '.repeat(96_000)}FINAL_1_8M_NEEDLE`
    expect(hugePayload.length).toBeGreaterThanOrEqual(1_800_000)
    const uHuge = appendUser(hugeSess, hugePayload)
    const aHuge = appendAssistant(hugeSess, 1, 1, 'Ack huge')
    hugeSess.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    compactSpan(hugeSess, uHuge.seq, aHuge.seq, 'Huge summary', 'cmp-1_8m')

    // 1. Mid-run AbortSignal cancels cleanly inside the single 1.8M-char entry
    const ac = new AbortController()
    setTimeout(() => ac.abort(new Error('single-entry-abort')), 5)
    const abortStart = Date.now()
    await expect(
      executeSessionHistoryLookupAsync(
        hugeSess,
        { action: 'search', query: 'FINAL_1_8M_NEEDLE' },
        { signal: ac.signal },
      ),
    ).rejects.toThrow('single-entry-abort')
    expect(Date.now() - abortStart).toBeLessThan(150)

    // 2. Tight tool timeoutMs interrupts the single 1.8M-char entry near deadline instead of blocking ~268ms
    const fastTimeoutTool = createSessionHistoryLookupTool({ timeoutMs: 25 })
    const timeoutStart = Date.now()
    await expect(
      fastTimeoutTool.execute(
        { action: 'search', query: 'FINAL_1_8M_NEEDLE' },
        { agent: mockAgent(hugeSess), signal: new AbortController().signal },
      ),
    ).rejects.toMatchObject({ code: 'TIMEOUT' })
    const timeoutElapsed = Date.now() - timeoutStart
    expect(timeoutElapsed).toBeLessThan(150)
  })

  it('R2 P2-02 & P2-05: matches Greek final-sigma (ΟΣ/ος/οσ) and Unicode whitespace (A\\u3000B vs A B) consistently in sync and async search', async () => {
    const session = createTestSession('sess-greek-and-unicode-ws')
    appendSystem(session, 'System prompt')
    session.append('turn/start', { turn: 1 })
    const uGreek = appendUser(session, 'Κείμενο με ΟΣ και μικρό ος και ΟΣΑ στο τέλος')
    const uWs = appendUser(session, 'Alpha\u3000Beta and X\u00a0\u2003Y spacing')
    const aDone = appendAssistant(session, 1, 1, 'Noted.')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    compactSpan(session, uGreek.seq, aDone.seq, 'Summary', 'cmp-unicode')

    // Greek final sigma exact & multi-term queries (both sync and async)
    for (const q of ['ΟΣ', 'ος', 'οσ', 'ΚΕΙΜΕΝΟ ΟΣ']) {
      const syncOut = executeSessionHistoryLookup(session, { action: 'search', query: q })
      const asyncOut = await executeSessionHistoryLookupAsync(session, { action: 'search', query: q })
      expect(syncOut, `sync query "${q}" should match`).toContain(`seq ${String(uGreek.seq)}`)
      expect(asyncOut).toBe(syncOut)
    }

    // Unicode whitespace (`\u3000`, `\u00a0`, `\u2003`) normalized identically across text and query
    for (const q of ['Alpha Beta', 'Alpha\u3000Beta', 'X Y', 'X\u3000Y']) {
      const syncOut = executeSessionHistoryLookup(session, { action: 'search', query: q })
      const asyncOut = await executeSessionHistoryLookupAsync(session, { action: 'search', query: q })
      expect(syncOut, `sync query ${JSON.stringify(q)} should match`).toContain(`seq ${String(uWs.seq)}`)
      expect(asyncOut).toBe(syncOut)
    }
  })

  it('R2 P2-06: bounds oversized 12,000-char toolName in both search (<= 12,000) and read (<= 500) without breaking self-echo exclusion', () => {
    const session = createTestSession('sess-huge-toolname')
    appendSystem(session, 'System prompt')
    session.append('turn/start', { turn: 1 })

    const hugeToolName = 't'.repeat(12_000)
    const lookalikeToolName = `${SESSION_HISTORY_LOOKUP_TOOL_NAME}_${'k'.repeat(200)}`
    const u1 = appendUser(session, 'Before huge tool call')
    const callHuge = 'call-huge-name' as ToolCallId
    const callLookalike = 'call-lookalike-name' as ToolCallId
    const callSelf = 'call-self-echo' as ToolCallId

    appendAssistant(session, 1, 1, [
      { type: 'tool-call', id: callHuge, name: hugeToolName, arguments: '{"a":1}' },
      { type: 'tool-call', id: callLookalike, name: lookalikeToolName, arguments: '{"b":2}' },
      {
        type: 'tool-call',
        id: callSelf,
        name: SESSION_HISTORY_LOOKUP_TOOL_NAME,
        arguments: '{"action":"search","query":"z"}',
      },
    ])
    const trHuge = appendToolResult(session, 1, 1, 'call-huge-name', 'HUGE_TOOLNAME_BODY_MARKER_777')
    const trLookalike = appendToolResult(session, 1, 1, 'call-lookalike-name', 'LOOKALIKE_TOOL_KEEP_888')
    appendToolResult(session, 1, 1, 'call-self-echo', 'SELF_ECHO_MUST_SUPPRESS_999')
    const aEnd = appendAssistant(session, 1, 2, 'After huge tool call')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    compactSpan(session, u1.seq, aEnd.seq, 'Summary', 'cmp-huge-toolname')

    // Search strictly <= HARD_SEARCH_OUTPUT_MAX_CHARS (12,000) and caps displayed toolName
    const searchOut = executeSessionHistoryLookup(session, {
      action: 'search',
      query: 'HUGE_TOOLNAME_BODY_MARKER_777',
    })
    expect(searchOut.length).toBeLessThanOrEqual(HARD_SEARCH_OUTPUT_MAX_CHARS)
    expect(searchOut).toContain(`seq ${String(trHuge.seq)}`)
    expect(searchOut).toContain('HUGE_TOOLNAME_BODY_MARKER_777')
    expect(searchOut).not.toContain('t'.repeat(200))

    // Read strictly <= 500 chars with before=1, after=1 and preserves target body!
    const readOut = executeSessionHistoryLookup(session, {
      action: 'read',
      seq: Number(trHuge.seq),
      before: 1,
      after: 1,
      max_chars: 500,
    })
    expect(readOut.length).toBeLessThanOrEqual(500)
    expect(readOut).toContain('HUGE_TOOLNAME_BODY_MARKER_777')
    expect(readOut.isWellFormed()).toBe(true)

    // Raw internal toolName stays intact for exact self-echo suppression
    expect(
      executeSessionHistoryLookup(session, { action: 'search', query: 'LOOKALIKE_TOOL_KEEP_888' }),
    ).toContain(`seq ${String(trLookalike.seq)}`)
    expect(
      executeSessionHistoryLookup(session, { action: 'search', query: 'SELF_ECHO_MUST_SUPPRESS_999' }),
    ).toContain('No matches found')
  })

  it('R2 New P2: ignores > and /> inside single/double-quoted XML tag attributes without leaking inner text', async () => {
    // Exact repro from Codex Round 2
    expect(
      stripInternalXmlBlocks('<think label="the /> operator">INNER_PRIVATE</think>VISIBLE_KEEP'),
    ).toBe('VISIBLE_KEEP')
    expect(
      stripInternalXmlBlocks(
        `<think label='a > b' note="c /> d">INNER_PRIVATE_2</think>VISIBLE_KEEP_2`,
      ),
    ).toBe('VISIBLE_KEEP_2')
    expect(
      stripInternalXmlBlocks('<think label="trailing/">INNER_PRIVATE_3</think>VISIBLE_KEEP_3'),
    ).toBe('VISIBLE_KEEP_3')
    expect(stripInternalXmlBlocks('<think label="a /> b" />VISIBLE_KEEP_4')).toBe('VISIBLE_KEEP_4')
    // Bare apostrophe in prose after unclosed `<think` must NOT swallow later genuine `<think>` tags
    expect(
      stripInternalXmlBlocks("I <think it's cool. <think>REAL_SECRET</think>VISIBLE_KEEP_5"),
    ).toBe("I <think it's cool. VISIBLE_KEEP_5")

    // Adversarial repeated malformed quoted attributes stay strictly O(N)
    const advStart = Date.now()
    const advOut = stripInternalXmlBlocks(`${'<think a="'.repeat(50_000)}TAIL_OK`)
    expect(advOut.endsWith('TAIL_OK')).toBe(true)
    expect(Date.now() - advStart).toBeLessThan(500)

    // End-to-end through compacted session search (both sync and async)
    const session = createTestSession('sess-xml-attr-quotes')
    appendSystem(session, 'System prompt')
    session.append('turn/start', { turn: 1 })
    const u1 = appendUser(
      session,
      'Prefix <think label="the /> operator">INNER_PRIVATE_LEAK_777</think> Suffix_VISIBLE_777',
    )
    const a1 = appendAssistant(session, 1, 1, 'Done')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    compactSpan(session, u1.seq, a1.seq, 'Summary', 'cmp-xml-q')

    expect(
      executeSessionHistoryLookup(session, { action: 'search', query: 'INNER_PRIVATE_LEAK_777' }),
    ).toContain('No matches found')
    expect(
      await executeSessionHistoryLookupAsync(session, {
        action: 'search',
        query: 'INNER_PRIVATE_LEAK_777',
      }),
    ).toContain('No matches found')
    expect(
      executeSessionHistoryLookup(session, { action: 'search', query: 'Suffix_VISIBLE_777' }),
    ).toContain(`seq ${String(u1.seq)}`)
  })

  it('R3-1 & R3-3: strips leading index-0 ANSI escapes in async (>32KB) entries and preserves \\f/\\v for unified /\\s/ search', async () => {
    const session = createTestSession('sess-r3-ansi-vf')
    appendSystem(session, 'System prompt')
    session.append('turn/start', { turn: 1 })

    // R3-1 exact repro: leading ANSI escapes at index 0 in a >32KB message (exercises stripAnsiEscapesAsync)
    const leadingAnsiMsg = `${'\x1b[31m'.repeat(20)}KEY_MARKER_42${' some '.repeat(5500)}`
    expect(leadingAnsiMsg.length).toBeGreaterThan(32_768)
    const uAnsi = appendUser(session, leadingAnsiMsg)

    // R3-3 exact repro: \f (0x0C) and \v (0x0B) in both short (sync) and >32KB (async) entries
    const uVfShort = appendUser(session, 'FormFeed\fBreak and Vertical\vTab')
    const uVfLong = appendUser(session, `${'pad '.repeat(9000)}LONG_A\fLONG_B and LONG_C\vLONG_D`)
    const aDone = appendAssistant(session, 1, 1, 'Done')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    compactSpan(session, uAnsi.seq, aDone.seq, 'Summary', 'cmp-r3-ansi-vf')

    // R3-1 assertions: sync & async identical, zero ESC, NOT omitted as binary
    const syncAnsi = executeSessionHistoryLookup(session, { action: 'search', query: 'KEY_MARKER_42' })
    const asyncAnsi = await executeSessionHistoryLookupAsync(session, {
      action: 'search',
      query: 'KEY_MARKER_42',
    })
    expect(syncAnsi).toContain(`seq ${String(uAnsi.seq)}`)
    expect(asyncAnsi).toBe(syncAnsi)
    expect(asyncAnsi).not.toContain('\x1b')
    expect(asyncAnsi).not.toContain('omitted binary payload')

    // R3-3 assertions: \f and \v survive sanitization and match spaces in both sync & async
    expect(sanitizeHistoryText('A\fB\vC')).toBe('A\fB\vC')
    for (const [q, expectedSeq] of [
      ['FormFeed Break', uVfShort.seq],
      ['Vertical Tab', uVfShort.seq],
      ['LONG_A LONG_B', uVfLong.seq],
      ['LONG_C LONG_D', uVfLong.seq],
    ] as const) {
      const syncOut = executeSessionHistoryLookup(session, { action: 'search', query: q })
      const asyncOut = await executeSessionHistoryLookupAsync(session, { action: 'search', query: q })
      expect(syncOut, `sync query "${q}" should match`).toContain(`seq ${String(expectedSeq)}`)
      expect(asyncOut).toBe(syncOut)
    }
  })

  it('R3-2: deduplicates multi-term queries AFTER case folding so ΟΣ ΟΣ vs ΟΣ ος and the 12-term cap behave identically', async () => {
    const session = createTestSession('sess-r3-multiterm-fold')
    appendSystem(session, 'System prompt')
    session.append('turn/start', { turn: 1 })
    const uSingleSigma = appendUser(session, 'Κείμενο με ένα μόνο ΟΣ εδώ')
    const uSevenTerms = appendUser(session, 'alpha beta gamma delta epsilon zeta ΟΣ')
    const aDone = appendAssistant(session, 1, 1, 'Done')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    compactSpan(session, uSingleSigma.seq, aDone.seq, 'Summary', 'cmp-r3-mt')

    // Both `ΟΣ ΟΣ` and `ΟΣ ος` fold to 1 unique term `οσ`, so neither triggers bogus 2-term fallback
    const repeatedUpper = executeSessionHistoryLookup(session, { action: 'search', query: 'ΟΣ ΟΣ' })
    const mixedCase = executeSessionHistoryLookup(session, { action: 'search', query: 'ΟΣ ος' })
    const mixedCaseAsync = await executeSessionHistoryLookupAsync(session, {
      action: 'search',
      query: 'ΟΣ ος',
    })
    expect(repeatedUpper).toContain('No matches found')
    expect(mixedCase).toContain('No matches found')
    expect(mixedCase).not.toContain('matched all terms')
    expect(mixedCaseAsync).toBe(mixedCase)

    // 14 raw words collapsing to 7 distinct folded terms (<= 12) MUST match via all-terms fallback!
    const foldedSevenQuery =
      'alpha ALPHA beta BETA gamma GAMMA delta DELTA epsilon EPSILON zeta ZETA ΟΣ ος'
    const sevenSync = executeSessionHistoryLookup(session, {
      action: 'search',
      query: foldedSevenQuery,
    })
    const sevenAsync = await executeSessionHistoryLookupAsync(session, {
      action: 'search',
      query: foldedSevenQuery,
    })
    expect(sevenSync).toContain('matched all terms')
    expect(sevenSync).toContain(`seq ${String(uSevenTerms.seq)}`)
    expect(sevenAsync).toBe(sevenSync)
  })

  it('R3-4: removes exact call record by callSeq/id when same-step duplicate toolNames mix explicit sourceEventSeqs and FIFO settlement', () => {
    const session = createTestSession('sess-r3-dup-toolname-mix')
    appendSystem(session, 'System prompt')
    session.append('turn/start', { turn: 1 })
    const u1 = appendUser(session, 'Run mixed duplicate callId & toolName batch')
    const sharedId = 'call_mix_0' as ToolCallId

    // Same (turn=1, step=1, callId='call_mix_0') with [read (#1), session_history_lookup (#2), read (#3)]
    appendAssistant(session, 1, 1, [
      { type: 'tool-call', id: sharedId, name: 'read', arguments: '{"path":"first.ts"}' },
      {
        type: 'tool-call',
        id: sharedId,
        name: 'session_history_lookup',
        arguments: '{"action":"search","query":"x"}',
      },
      { type: 'tool-call', id: sharedId, name: 'read', arguments: '{"path":"third.ts"}' },
    ])
    session.append('tool/call', {
      turn: 1,
      step: 1,
      callId: sharedId,
      name: 'read',
      arguments: '{"path":"first.ts"}',
    })
    session.append('tool/call', {
      turn: 1,
      step: 1,
      callId: sharedId,
      name: 'session_history_lookup',
      arguments: '{"action":"search","query":"x"}',
    })
    const tcRead3 = session.append('tool/call', {
      turn: 1,
      step: 1,
      callId: sharedId,
      name: 'read',
      arguments: '{"path":"third.ts"}',
    })

    // 1. Slot #3 (`read`) settles FIRST with explicit `sourceEventSeqs: [tcRead3.seq]`
    const trRead3 = session.append(
      'tool/result',
      {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: sharedId,
          content: [{ type: 'text', text: 'READ_SLOT_3_OUTPUT_CCC' }],
          isError: false,
        }),
      },
      { surfaceOp: 'append', sourceEventSeqs: [tcRead3.seq] },
    )
    // 2. Slot #1 (`read`) settles SECOND WITHOUT `sourceEventSeqs` (FIFO fallback -> MUST shift slot #1 `read`, NOT slot #2!)
    const trRead1 = appendToolResult(session, 1, 1, 'call_mix_0', 'READ_SLOT_1_OUTPUT_AAA')
    // 3. Slot #2 (`session_history_lookup`) settles THIRD WITHOUT `sourceEventSeqs` (FIFO fallback -> MUST shift slot #2 & suppress!)
    appendToolResult(session, 1, 1, 'call_mix_0', 'LOOKUP_SLOT_2_SECRET_BBB')

    const aDone = appendAssistant(session, 1, 2, 'All done')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    compactSpan(session, u1.seq, aDone.seq, 'Summary', 'cmp-r3-mix')

    const corpus = buildCompactedHistoryCorpus(session)
    expect(corpus.entries.find(e => e.seq === Number(trRead3.seq))?.toolName).toBe('read')
    expect(corpus.entries.find(e => e.seq === Number(trRead1.seq))?.toolName).toBe('read')

    expect(
      executeSessionHistoryLookup(session, { action: 'search', query: 'READ_SLOT_1_OUTPUT_AAA' }),
    ).toContain(`seq ${String(trRead1.seq)} | turn 1 | tool_result (read)`)
    expect(
      executeSessionHistoryLookup(session, { action: 'search', query: 'READ_SLOT_3_OUTPUT_CCC' }),
    ).toContain(`seq ${String(trRead3.seq)} | turn 1 | tool_result (read)`)
    expect(
      executeSessionHistoryLookup(session, { action: 'search', query: 'LOOKUP_SLOT_2_SECRET_BBB' }),
    ).toContain('No matches found')
  })

  it('R3-5: scans repeated unclosed quoted XML tags (<think a="" b=") in strict O(N) time without rescanning', async () => {
    const startSync = Date.now()
    const adversarial = `${'<think a="" b="'.repeat(50_000)}TAIL_LINEAR_OK`
    const syncOut = stripInternalXmlBlocks(adversarial)
    expect(syncOut.endsWith('TAIL_LINEAR_OK')).toBe(true)
    expect(Date.now() - startSync).toBeLessThan(500)

    // Real tag following unclosed quoted attribute is still stripped cleanly
    expect(
      stripInternalXmlBlocks('<think a="" b="unclosed <think>REAL_SECRET_AFTER_UNCLOSED</think>KEEP_TAIL'),
    ).toBe('<think a="" b="unclosed KEEP_TAIL')

    // Async path on the exact same 750KB+ adversarial string also completes in strict O(N) time
    const session = createTestSession('sess-r3-linear-xml')
    appendSystem(session, 'System prompt')
    session.append('turn/start', { turn: 1 })
    const u1 = appendUser(session, adversarial)
    const a1 = appendAssistant(session, 1, 1, 'Ack')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    compactSpan(session, u1.seq, a1.seq, 'Summary', 'cmp-r3-xml')

    const startAsync = Date.now()
    const asyncSearch = await executeSessionHistoryLookupAsync(session, {
      action: 'search',
      query: 'TAIL_LINEAR_OK',
    })
    expect(asyncSearch).toContain(`seq ${String(u1.seq)}`)
    expect(Date.now() - startAsync).toBeLessThan(1000)
  })

  it('R3-6: parses and recursively sanitizes JSON tool-call args previews and omits unparseable raw args instead of leaking XML', async () => {
    const session = createTestSession('sess-r3-tool-args-json')
    appendSystem(session, 'System prompt')
    session.append('turn/start', { turn: 1 })
    const u1 = appendUser(session, 'Write file with sanitized args')

    const callValid = 'call-json-valid' as ToolCallId
    const callMalformed = 'call-json-malformed' as ToolCallId
    const aCall = appendAssistant(session, 1, 1, [
      {
        type: 'tool-call',
        id: callValid,
        name: 'write_file',
        arguments: JSON.stringify({
          path: 'notes.md',
          text: '<think label="the /> operator">INNER_PRIVATE_JSON_ARG</think>VISIBLE_JSON_ARG',
          nested: ['ok', '<apsis-memory-recall>INNER_NESTED_MEM_SECRET</apsis-memory-recall>KEEP_NESTED'],
        }),
      },
      {
        type: 'tool-call',
        id: callMalformed,
        name: 'broken_tool',
        arguments: '{"text":"<think label=\\"the /> operator\\">INNER_PRIVATE_MALFORMED_JSON</think>',
      },
    ])
    const aDone = appendAssistant(session, 1, 2, 'Finished')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    compactSpan(session, u1.seq, aDone.seq, 'Summary', 'cmp-r3-args')

    // Neither valid JSON-escaped XML nor malformed raw JSON may leak hidden blocks (sync & async)
    for (const secret of [
      'INNER_PRIVATE_JSON_ARG',
      'INNER_NESTED_MEM_SECRET',
      'INNER_PRIVATE_MALFORMED_JSON',
    ]) {
      expect(
        executeSessionHistoryLookup(session, { action: 'search', query: secret }),
        `sync secret "${secret}" must not leak`,
      ).toContain('No matches found')
      expect(
        await executeSessionHistoryLookupAsync(session, { action: 'search', query: secret }),
        `async secret "${secret}" must not leak`,
      ).toContain('No matches found')
    }

    // Valid sanitized JSON preview keeps legitimate fields; malformed JSON falls back to `[tool_call: broken_tool]`
    const syncRead = executeSessionHistoryLookup(session, {
      action: 'read',
      seq: Number(aCall.seq),
      before: 0,
      after: 0,
    })
    const asyncRead = await executeSessionHistoryLookupAsync(session, {
      action: 'read',
      seq: Number(aCall.seq),
      before: 0,
      after: 0,
    })
    expect(syncRead).toContain('VISIBLE_JSON_ARG')
    expect(syncRead).toContain('KEEP_NESTED')
    expect(syncRead).toContain('[tool_call: broken_tool]')
    expect(syncRead).not.toContain('INNER_PRIVATE')
    expect(asyncRead).toBe(syncRead)
  })

  it('is permanently mounted on all 4 single-chat presets and NOT mounted in packages/group-chat', () => {
    const repoPackagesDir = fileURLToPath(new URL('../..', import.meta.url))
    const presetsDir = join(repoPackagesDir, 'bundle-app', 'presets')

    for (const presetFile of [
      'apsis-chat.patch.yml',
      'apsis-task.patch.yml',
      'apsis-creator.patch.yml',
      'apsis.patch.yml',
    ]) {
      const yaml = readFileSync(join(presetsDir, presetFile), 'utf8')
      expect(yaml, `${presetFile} should mount tool-session-history-lookup`).toContain(
        'id: tool-session-history-lookup',
      )
      expect(yaml, `${presetFile} should resolve @apsis-ai/core-infra/session-history-lookup`).toContain(
        "name: '@apsis-ai/core-infra/session-history-lookup'",
      )
      expect(yaml, `${presetFile} must NOT mount upstream dsh-tool-session-query`).not.toContain(
        'dsh-tool-session-query',
      )
    }

    // Verify packages/group-chat does NOT mount or reference session-history-lookup
    const groupChatSrcDir = join(repoPackagesDir, 'group-chat', 'src')
    const walkTs = (dir: string): string[] => {
      const files: string[] = []
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) files.push(...walkTs(full))
        else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) files.push(full)
      }
      return files
    }
    for (const file of walkTs(groupChatSrcDir)) {
      const src = readFileSync(file, 'utf8')
      expect(src, `${file} must not mount session-history-lookup`).not.toContain(
        'session-history-lookup',
      )
      expect(src, `${file} must not register session_history_lookup`).not.toContain(
        'session_history_lookup',
      )
    }
  })
})
