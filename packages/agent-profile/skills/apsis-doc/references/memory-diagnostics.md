# Local Memory Layout, `memory-trace.jsonl` & Health Audit Runbook

Apsis (`@apsis-ai/memory`) keeps all canonical memory data as **100% plaintext Markdown and JSON/JSONL** inside `$DSH_HOME/memory/` so Git and cloud sync stay conflict-free. Search indexes, local ONNX model weights, and diagnostic traces live strictly outside `$DSH_HOME/memory/` under `$DSH_HOME/cache/` and `$DSH_HOME/logs/`.

---

## 1. Plaintext Source of Truth vs. Externalized Cache

### Plaintext Source (`$DSH_HOME/memory/`)

```text
$DSH_HOME/memory/
├─ memory.config.json                    # Governance metadata and window settings
├─ .session-lineage.json                 # Session memory mode and fork lineage ledger
├─ shared/
│  ├─ facts.md                           # Cross-partner public facts
│  └─ .forgotten.jsonl                   # Explicit tombstones for shared facts
└─ agents/<agentId>/                     # Strictly isolated per-partner partition
   ├─ CORE.md                            # Session-opening core memory digest
   ├─ HANDOFF.md                         # Cross-session handoff digest
   ├─ .forgotten.jsonl                   # Explicit tombstones blocking Dreaming resurrection
   ├─ items/
   │  ├─ facts_and_prefs.md              # Facts and preferences
   │  ├─ experiences.md                  # Experiences
   │  ├─ observations.md                 # Observations
   │  ├─ passersby.md                    # Passersby / secondary entities
   │  └─ archive/                        # Invalidated items archived after 30 days (default)
   ├─ cognition/
   │  ├─ self.md                         # Self-cognition notes
   │  ├─ worldview.md                    # Worldview notes
   │  └─ relations/                      # Relationship notes
   ├─ journal/
   │  └─ YYYY-MM-DD.md                   # Narrative journal (logical day rollover default 04:00)
   ├─ inbox/
   │  ├─ growth_proposals.md             # Unidirectional Dreaming proposals (user approval required)
   │  └─ quick_notes.md                  # Manual quick notes inbox
   └─ .snapshots/
      ├─ baseline/                       # Baseline snapshot
      ├─ persona-versions/               # Automatic backups taken before accepting growth proposals
      ├─ suppressed_derived.json         # Suppressed derived-page regeneration records
      └─ dreaming_state.json             # Dreaming watermark and backlog state
```

### Externalized Rebuildable Cache & Trace Logs

| Path | Role & Contract |
| :--- | :--- |
| `$DSH_HOME/cache/memory-index/<agentId>/index.sqlite` | Externalized SQLite shadow index (`user_version = 5`, tables `memory_items`, `memory_items_fts` FTS5 `unicode61`, `memory_items_fts_vocab`, `file_watermarks`, `memory_vectors`). Fully disposable and rebuildable from `$DSH_HOME/memory/` via `/memory rebuild`. Never store SQLite files inside `$DSH_HOME/memory/`. |
| `$DSH_HOME/cache/models/<sanitized-model-slug>/` | Local ONNX embedding model cache (default `Xenova/paraphrase-multilingual-MiniLM-L12-v2`, 384-dim, default endpoint `https://huggingface.co`, overridable via `APSIS_MODELS_CACHE_DIR` or **Settings → Memory → HuggingFace endpoint / mirror**). Contains `tokenizer.json`, `tokenizer_config.json`, `onnx/model_quantized.onnx`, `.download.lock`, `.download-backoff.json`. |
| `$DSH_HOME/logs/memory-trace.jsonl` | Active diagnostic flight-recorder segment (max `2 MiB`). Rotates atomically to `memory-trace.prev.jsonl` (max `4 MiB` across both segments). |

### Plaintext Syntax Rules (Required Before Any Manual Edit)

- **Atomic item line** (`items/*.md` and `shared/facts.md`):
  ```markdown
  - <item text> <!-- id:m_<10hex> src:<anchors> proof:<N> since:YYYY-MM-DD [supersedes:m_...] [invalid_at:YYYY-MM-DD] [pinned:true] -->
  ```
  Invalidated items carry a leading `- [已失效] ` prefix and `invalid_at:YYYY-MM-DD`. Preserve `id`, `src`, `since`, and any `pinned:true` / `pinned:1` metadata token.
- **Protected blocks on derived pages** (`CORE.md`, `cognition/self.md`, `cognition/worldview.md`):
  - Human-pinned blocks are wrapped in `<!-- pinned [id:m_...] --> ... <!-- /pinned -->` and must never be overwritten or split.
  - Auto-derived paragraphs end with `<!-- derived_from: m_... -->`.
- **Tombstone ledger** (`.forgotten.jsonl`):
  - NDJSON records `{ tombstoneId, itemId?, srcAnchors[], tokenFingerprint[], createdAt, reason? }`.
  - Enforces a dual gate during Dreaming and reconciliation: deterministic `srcAnchors` span overlap plus `>= 0.72` token fingerprint overlap.
- **Symlink containment**: all reads, writes, and purges under `$DSH_HOME/memory/` and `$DSH_HOME/cache/memory-index/` inspect every path segment via `lstatSync` + `realpathSync.native` and fail closed with `403 APSIS_MEMORY_PERMISSION_DENIED` on any symlink, junction, or reparse point.

---

## 2. `$DSH_HOME/logs/memory-trace.jsonl` Schema & Reading Guide

### Rotation, Redaction & Scrubbing Guarantees

- **Rotation**: NDJSON; active file rotates to `memory-trace.prev.jsonl` once size reaches `2 MiB` (`2,097,152` bytes). Total cap across both files is `4 MiB`.
- **Zero raw query plaintext**: only integer `queryLength` is persisted; `queryPreview` is never written and is stripped if found in older rows.
- **Recursive secret scrubbing**: `details` is scrubbed to max depth `4` and max `32` array items using `sanitizeSecrets`.
- **Synchronized erasure**: `forget_item` (`scrubItems`), `delete_session` (`scrubSessions`), and `purge_agent_memory` (`scrubAgent`) scrub matching references from both `memory-trace.jsonl` and `memory-trace.prev.jsonl`.

### Base Envelope (`MemoryTraceEntry`)

| Field | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `ts` | `string` (ISO-8601) | Yes | Event timestamp |
| `kind` | `'recall' \| 'dreaming' \| 'governance' \| 'error'` | Yes | Top-level event class |
| `agentId` | `string` | No | Target partner slug (omitted on global events) |
| `sessionId` | `string` | No | Session ID (without `s_` prefix) |
| `action` | `string` | Yes | Operation identifier |
| `outcome` | `string` | Yes | Result status |
| `queryLength` | `number` | No | Character count of recall query (never raw text) |
| `elapsedMs` | `number` | No | Elapsed milliseconds (2 decimal places) |
| `details` | `Record<string, unknown>` | No | Structured event payload |

### Event Matrix & Diagnostic Signals

| `kind` | `action` | `outcome` Values | Key `details` Fields & Diagnostic Meaning |
| :--- | :--- | :--- | :--- |
| `recall` | `pre_step` | `hydration_failed` | `{ mode, turn, step }` — worker failed to hydrate `index.sqlite`; run `/memory rebuild`. |
| `recall` | `pre_step` | `hit`, `timeout`, `greeting_shortcircuit`, `deduped_in_session`, `gated_out` | `{ mode, turn, step, hitCount, dedupedAlreadyInSessionCount?, hits: [{ itemId, score, channel, category }], diagnostics?: { ftsCandidates, vecCandidates, vectorReady, crossCheckDropped, distinctCandidates?, excludedAlreadyInSessionCount?, topNearMissVec?: { itemId, similarity } } }` |
| `dreaming` | `run_dreaming` | `completed`, `stopped_by_budget` | `{ organizerModel?, organizerModelSource?, candidateSessionIds[], processedSessions, skippedSecondaryOnlySessions, skippedTrivialGreetingSessions, addedCount, supersededCount, proofIncrementedCount, promotedCount, journalAppendedCount, growthProposalsCount, blockedByTombstoneCount, droppedInvalidOpCount, failedParseCount, consumedTokens, remainingBacklogSessions, affectedItemIds[], affectedItemIdsTotal?, affectedItemIdsTruncated? }` |
| `dreaming` | `run_dreaming` | `stopped_by_daily_budget` | `{ usedTokens, budgetTokens }` — global daily background token budget reached. |
| `dreaming` | `run_dreaming` | `aborted_or_failed` | `{ reason }` — Dreaming yielded, aborted, or failed; check auxiliary model route or error rows. |
| `dreaming` | `consolidate_historical_sessions` | `stopped_by_daily_budget` | Historical backfill halted by daily background token budget. |
| `governance` | `fork_readonly_locked`, `fork_incognito_locked`, `fork_mode_locked`, `btw_session_promoted` | `readonly`, `incognito` | Monotonic memory-mode lock recorded on fork or `/btw` promotion. |
| `governance` | `memory_remember` | `saved`, `deduplicated`, or rejection reason | `{ category, source, textLength, itemId?, supersededItemId?, redactedSecrets? }` |
| `governance` | `update_memory_item` | `updated`, `updated_degraded` | `{ itemId, scope, fileRelPath, pinned, derivedRefreshDegraded?, redactedSecrets? }` |
| `governance` | `update_journal_entry`, `delete_journal_entry` | `updated`, `deleted` | `{ itemId }` |
| `governance` | `forget_item` | `tombstoned` | `{ itemId, tombstoneId, removedFromRelPath }` |
| `governance` | `delete_session_cascade` | `purged`, `purged_preserve_memory` | `{ cascadedCount, deletedItemCount, prunedMultiSourceCount, purgedPersistedSessionLogs, preserveMemory? }` |
| `governance` | `purge_agent_memory` | `purged` | `{ memoryDirRemoved, sqliteIndexRemoved }` |
| `governance` | `memory_export_bundle`, `memory_import_bundle` | `exported`, `imported`, `imported_with_reconcile_errors` | `{ exportedFileCount / importedFileCount, modeUsed?, includeShared?, hasSnapshot?, reconcileErrorCount? }` |
| `error` | `<module-or-method>` | `error` | `{ message }` — non-fatal background or worker failure detail. |

### Quick Interpretation Cheat Sheet

- **`vectorReady: false` with `vecCandidates: 0`**: Local ONNX model is still downloading, in retry backoff (`0s → 15s → 60s → 180s`), or embedding mode is `disabled`. Foreground recall degrades to `<5ms` SQLite FTS5 keyword search. Guide the user to configure **Settings → Memory → HuggingFace endpoint / mirror** (e.g. `https://hf-mirror.com`) if HuggingFace is unreachable.
- **`outcome: "gated_out"` with `topNearMissVec`**: Nearest semantic candidate fell below the default similarity floor (`0.62`) or cross-check filter. Inspect `topNearMissVec.itemId` and `similarity` to verify wording or index freshness.
- **`outcome: "deduped_in_session"`**: Candidate was already injected earlier in the same session; working as designed.
- **`outcome: "timeout"`**: Recall exceeded `recallTimeoutMs` (default `800` ms); check disk I/O, embedding API latency, or index size.
- **Dreaming appears idle**: Idle consolidation debounces for `30` minutes after a session ends (boot sweep runs `15` seconds after startup), yields immediately to active foreground turns (`preemptible: true`), caps each run at `3` sessions / `24,000` tokens, and respects `dailyBackgroundTokenBudget`. Check `remainingBacklogSessions`, `stopped_by_daily_budget`, and `blockedByTombstoneCount`.

---

## 3. Task-Mode Memory Health Audit, Deduplication & Rebuild Checklist

Run this workflow in **`apsis-task`** (Task Mode) whenever a user asks to audit memory health, diagnose missed recalls, clean up duplicate entries, or repair a drifted index.

### Step 1: Read-Only Audit First (Zero Mutations)

1. **Inspect live service state**: call `cordis_inspect` against `apsisMemory` (or ask the user to run `/memory status`) to check active `agentId`, embedding runtime state, and backlog.
2. **Read diagnostic traces**: inspect the tail of `$DSH_HOME/logs/memory-trace.jsonl` (and `memory-trace.prev.jsonl` if recently rotated) filtered by target `agentId`. Check for `hydration_failed`, `vectorReady: false`, `gated_out`, `stopped_by_daily_budget`, `blockedByTombstoneCount`, and `kind: "error"`.
3. **Audit plaintext files** under `$DSH_HOME/memory/agents/<agentId>/` and `$DSH_HOME/memory/shared/`:
   - Scan for cloud-sync conflict copies (`(1).md`, `.conflict*.md`, `conflicted copy`, `sync-conflict-*`, `~$*.md`).
   - Read `.forgotten.jsonl` (both agent and `shared/`) to know which facts are explicitly tombstoned.
   - Inspect `items/{facts_and_prefs,experiences,observations,passersby}.md` for exact/near duplicates, stale facts missing `invalid_at`, or malformed `<!-- id:... -->` trailing comments.
   - Check `CORE.md` and `cognition/*.md` for `<!-- pinned -->` blocks and `.snapshots/dreaming_state.json` for stuck watermarks.
   - Check `inbox/growth_proposals.md` for pending proposals (remember: growth proposals are **unidirectional** and require explicit user approval via `/memory proposal-accept` or the Partners UI).

### Step 2: Hard Safety Guardrails Before Editing

- **Never directly edit or open `$DSH_HOME/cache/memory-index/<agentId>/index.sqlite` for mutation.** It is a derived cache; direct SQL edits desynchronize it from plaintext truth.
- **Never edit `.snapshots/*` or forge `.forgotten.jsonl` entries manually** unless performing explicit disaster recovery requested by the user.
- **Respect `.forgotten.jsonl` tombstones**: never re-introduce or un-delete any fact whose anchor or content matches an existing tombstone.
- **Respect `pinned` protection**: never delete, reword, or strip `pinned:true` / `pinned:1` atomic items or `<!-- pinned ... --> ... <!-- /pinned -->` blocks without the user's explicit confirmation.
- **Confirm mutations before writing**: present a concise diff summary (duplicate IDs to merge/retire, conflict files to reconcile, typos to fix) and obtain user approval before modifying files.

### Step 3: Apply Clean Plaintext Fixes & Rebuild Index

1. **For explicit forgetting**: prefer `/memory forget <itemId> [reason]` (or the UI two-step forget button) rather than hand-deleting lines, so `.forgotten.jsonl` tombstones are recorded and `memory-trace.jsonl` is scrubbed atomically.
2. **For deduplication or wording repair**:
   - Edit only plaintext `.md` files under `$DSH_HOME/memory/agents/<agentId>/` (or `shared/facts.md`).
   - Keep the canonical item's `<!-- id:m_... src:... since:... -->` intact; merge `src` anchors when consolidating duplicates, or mark superseded entries with `- [已失效] ` and `invalid_at:YYYY-MM-DD` (retaining `supersedes:` on the surviving item).
   - Resolve and remove cloud-sync conflict copies only after confirming their unique lines are merged.
3. **Rebuild the external SQLite index**:
   - Run `/memory rebuild` in a session bound to `<agentId>` so `$DSH_HOME/cache/memory-index/<agentId>/index.sqlite` is rebuilt cleanly from plaintext Markdown.
4. **Verify end-to-end**:
   - Check `/memory status` (confirm active item counts and index health) and `/memory search <keyword>` (confirm expected hits without duplicate IDs).
   - Re-check the latest `recall` record in `$DSH_HOME/logs/memory-trace.jsonl` to confirm clean hits and no `hydration_failed` or `error` rows.
