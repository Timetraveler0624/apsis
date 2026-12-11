# Apsis Package Topology, Cordis Services & Storage Layout

## 1. Core `@apsis-ai/*` Packages

| Package | Cordis Service | Responsibility |
|---|---|---|
| `@apsis-ai/core-infra` | `ctx.apsisCoreInfra`, `ctx.apsisRuntime` | Foreground-yielding background task scheduler with generation fencing, auxiliary model slots (`organizer`, `judge`), `BackgroundUsageLedger`, and single multiplexed SSE hub (`/api/apsis/stream` + `/api/apsis/snapshot`). |
| `@apsis-ai/memory` | `ctx.apsisMemory` | Plaintext Markdown memory source of truth (`$DSH_HOME/memory/`), atomic items with `pinned` protection, worker-thread SQLite FTS5 + local ONNX multilingual embeddings (`$DSH_HOME/cache/memory-index/`), session modes (`write / readonly / incognito`), Dreaming consolidation, cascade deletion, tombstones, and bidirectional growth cards. |
| `@apsis-ai/agent-profile` | `ctx.apsisAgentProfile` | Immutable `agentId` registry (`$DSH_HOME/agents/profiles.json`), dual-track persona (`managed` `SOUL.md` vs `external` `.md` with `.external-persona.cache.md` offline fallback), `apsis-chat` skill allowlist filter, `handoffToTaskSession`, `/agent` & `/mode` commands, and custom bundle backup/rollback. |
| `@apsis-ai/web-providers` | `ctx.apsisWebProviders` | Multi-provider search registry over `ctx.web` (`apsis-auto`, `gemini-grounding`, `openai-web-search`, `claude-web-search` API-key-only, `openrouter-online`, `bocha`, `tavily`, `brave`, `searxng`), Route-A grounding usage tracking (`web:grounding`), `/api/apsis/web/snapshot` & `/api/apsis/web/actions`, and SSE `web` topic while keeping `id: web` and local `http` `web_fetch` permanently active. |
| `@apsis-ai/group-chat` | `ctx.apsisGroupChat` | Living-room multi-agent group chat (`apsis-chat` pure conversation preset, `plugin:apsis-group-chat/*` `ignorable: true` envelopes), pure-function per-speaker perspective projection (`projectMessagesForSpeaker`) with zero cross-agent private memory leak and multi-protocol thinking hygiene, neutral third-party compaction, mention + fault-tolerant `<think>` judge router, `maxRelayHops` cap, instant human-interruption brake, `/group` commands, `/api/apsis/groups/*`, and SSE `groups` topic (strictly optional `apsisMemory`). |
| `@apsis-ai/ui-shell` | Root-Slot Client Shell | Scheme B `root`-slot takeover UI shell (`--dsw-*` token mapping, CSS `@layer`, slot `ErrorBoundary`, toggleable back to native DSH UI by disabling this single plugin; Phase 4 workbench & presence UI in progress). |
| `@apsis-ai/bundle-app` | Composition Bundle | Declarative profile patch (`cordis.patch.yml`, pinning `web.searchProvider: apsis-auto` and `web.fetchProvider: http`) plus shipped presets: `apsis-chat` (Chat Mode), `apsis-task` (Task Mode), `apsis-creator` (Creator Mode), and legacy-compatible `apsis`. |

## 2. Isolated `$DSH_HOME` Directory Map

```text
$DSH_HOME/
├─ agents/
│  ├─ profiles.json                  # Registered AgentProfileRecord[] + activeAgentId
│  └─ <agentId>/
│     ├─ SOUL.md                     # Managed persona Markdown
│     └─ .external-persona.cache.md  # Automatic read-only fallback cache for external .md
├─ memory/
│  ├─ shared/facts.md                # Public objective facts shared across Agents (optional)
│  └─ agents/<agentId>/              # Strictly isolated per-Agent private memory partition
│     ├─ CORE.md                     # Session-frozen core memory digest
│     ├─ HANDOFF.md                  # Recent cross-session handoff digest
│     ├─ cognition/                  # self.md, worldview.md, growth_proposals.md, relations/
│     ├─ items/                      # facts_and_prefs.md, experiences.md, observations.md
│     └─ journal/YYYY-MM-DD.md       # Daily chronological journal
├─ cache/
│  ├─ memory-index/                  # Externalized rebuildable SQLite FTS5 + vector index
│  └─ models/                        # Local ONNX embedding model cache
├─ logs/
│  └─ memory-trace.jsonl             # Silent diagnostic trace for memory recall & Dreaming
└─ profiles/apsis/
   ├─ custom-bundles/<bundleId>/     # User/AI-authored local preset & plugin bundles
   └─ .custom-bundle-backups/        # Pre-mutation snapshots for instant rollback
```

## 3. Standard Presets & Tool Boundaries

- **`apsis-chat` (Chat Mode)**: Lightweight conversational tools only (`memory_search`, `memory_remember`, `memory_read_origin`, `web_search`, `web_fetch`, `ask_user_question`, `trigger_control`). Heavy file/shell/subagent/plan/present tools are omitted at the preset source to save tokens and guarantee 100% KV Cache stability. Shared `~/.agents/skills` are hidden unless explicitly listed in the Agent's `skillFilter.chatAllowedSkills`.
- **`apsis-task` (Task Mode)**: Full engineering toolset (`tool-fs`, `tool-bash`/`tool-pwsh`, `tool-fs-search`, `plan-mode` via `/plan`, `subagent`, `workflow`, `skill-filesystem` + `tool-skill`, `tool-web`, `present`, `tool-office`).
- **`apsis-creator` (Creator Mode)**: Full engineering toolset plus `@deepseek-ai/dsh-tool-cordis` (`cordis_inspect_list`, `cordis_inspect_query`), `tool-plugin-manager`, `dsh-doc`, and `apsis-doc`.
