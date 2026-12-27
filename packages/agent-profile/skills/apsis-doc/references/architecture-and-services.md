# Apsis Package Topology, Cordis Services & Storage Layout

## 1. Core `@apsis-ai/*` Packages

| Package | Cordis Service / Subpaths | Responsibility |
|---|---|---|
| `@apsis-ai/core-infra` | `ctx.apsisCoreInfra`, `ctx.apsisRuntime`, `ctx.apsisLspAuto`; subpaths `./compaction`, `./session-history-lookup`, `./lsp-auto` | Foreground-yielding background task scheduler with generation fencing, **global default primary model** (`ctx.agentDefaultModel`), **unified auxiliary model slot** (`auxiliaryModel` — drives Dreaming memory consolidation, Lounge judge routing, and dynamic session auto-titling via `ctx.sessionTitle.register`, with seamless read fallback for legacy `organizerModel`/`judgeModel`), separate self-cognition model slot, catalog-priced `BackgroundUsageLedger`, multiplexed SSE hub (`/api/apsis/stream` + `/api/apsis/snapshot`), custom compaction (`./compaction`), session-history lookup tool (`./session-history-lookup`), authenticated local path picker & directory opener endpoints, and zero-startup-blocking auto-detected PATH LSP provider manager (`./lsp-auto`, `id: apsis-lsp-auto`, read-only `/api/apsis/lsp-auto/snapshot`). |
| `@apsis-ai/llm-pi` | `ctx.apsisLlmPi` (`id: llm-pi-ai`) | `pi-ai`-backed multi-provider LLM adapter with protocol-gated model catalog hot-refresh, curated vs. catalog model selection, keyless local endpoint support (`allowUnauthenticated`), zero-patch Gemini `thought_signature` replay, and opt-in custom OAuth seam. |
| `@apsis-ai/memory` | `ctx.apsisMemory` (`id: apsis-memory`) | Plaintext Markdown memory source of truth (`$DSH_HOME/memory/`), atomic items with `pinned` protection, worker-thread SQLite FTS5 + local ONNX/remote multilingual embeddings (`$DSH_HOME/cache/memory-index/<agentId>/index.sqlite`), session modes (`write / readonly / incognito`), Dreaming consolidation, cascade deletion, persistent forgotten tombstones (`.forgotten.jsonl` blocking forgotten facts from resurrecting), and **unidirectional growth proposals** (`growth_proposals.md` proposed by Dreaming and merged only upon explicit user approval). See `references/memory-diagnostics.md`. |
| `@apsis-ai/agent-profile` | `ctx.apsisAgentProfile` (`id: apsis-agent-profile`); subpath `./chat-skills`; bundled `skills/apsis-doc` | Immutable `agentId` registry (`$DSH_HOME/agents/profiles.json`), user persona profiles (`user-personas.json`), dual-track partner persona (`managed` `SOUL.md` with 3-minute same-origin manual edit snapshot coalescing + strict 409 CAS + up to 20 snapshots in `.soul-history/` vs. `external` `.md` with `.external-persona.cache.md` offline fallback), `apsis-chat` skill allowlist filter (`./chat-skills`), `handoffToTaskSession`, `/agent` & `/mode` commands, turn version history & prompt editing, and the on-demand `apsis-doc` skill. |
| `@apsis-ai/web-providers` | `ctx.apsisWebProviders` (`id: apsis-web-providers`) | Multi-provider search registry over `ctx.web` (`apsis-auto`, `gemini-grounding` with automatic redirect-URL resolution, `openai-web-search`, `claude-web-search` API-key-only, `openrouter-online`, `deepseek-search-api` cross-model reuse, `bocha`, `tavily`, `brave`, `searxng`), dynamic active-model resolution (zero hardcoded model IDs), Route-A grounding usage tracking (`web:grounding`), `/api/apsis/web/snapshot` & `/api/apsis/web/actions`, and SSE `web` topic while keeping `id: web` and local `http` `web_fetch` permanently active. |
| `@apsis-ai/group-chat` | `ctx.apsisGroupChat` (`id: apsis-group-chat`) | Living-room multi-agent group chat (`apsis-chat` pure conversation preset, `plugin:apsis-group-chat/*` `ignorable: true` envelopes), pure-function per-speaker perspective projection (`projectMessagesForSpeaker`) with zero cross-agent private memory leak and multi-protocol thinking hygiene, neutral third-party compaction, mention + fault-tolerant `<think>` judge router (single-pass routing per human turn — AI replies and AI `@mentions` never trigger relays), instant human-interruption brake, `/group` commands, `/api/apsis/groups/*`, and SSE `groups` topic (strictly optional `apsisMemory`). |
| `@apsis-ai/triggers` | `ctx.apsisTriggers` (`id: apsis-triggers`); subpaths `./cron`, `./policy`, `./channels` | Multi-partner background automation triggers (schedule, natural jitter heartbeat, 0-token script probes, local file watch, loopback webhooks, presence return) and pluggable multi-channel delivery engine, surfaced in **Workshop → Automations** (`apsis-automation`). |
| `@apsis-ai/btw` | `ctx.apsisBtw` (`id: apsis-btw`) | `/btw` concurrent side-question branches: KV-cache-preserving completed-turn forks, monotonic memory permission downgrade, live side-branch streaming, persistent branch index, and zero-migration promotion to formal sessions. |
| `@apsis-ai/browser` | `ctx.apsisBrowser` (`id: apsis-browser`); subpath `./tools` | Standalone replaceable lazy-launch CDP browser tool and live-preview handoff plugin (mounted in `apsis-task` via `./tools`). |
| `@apsis-ai/ui-shell` | Root-Slot Client Shell (`id: apsis-ui-shell`) | Scheme B `root`-slot takeover UI shell (`--dsw-*` token mapping, CSS `@layer`, slot `ErrorBoundary`, Window-Sill Home with three-route mode switcher & per-session scenario prompts, Partners page, Lounge, Workshop panels including **Plugins** & minimal **Automations** seamlessly replacing upstream `schedules`, and 10-section Settings with visual Usage heatmap & consolidated System/Auto-LSP view; one-click hot-switch back to native DSH `ui-layout`). |
| `@apsis-ai/bundle-app` | Composition Bundle (`cordis.patch.yml` + `presets/*.patch.yml`) | Declarative profile layer stacked over `@deepseek-ai/dsh-base` and `@deepseek-ai/dsh-web-app`: pins `web.searchProvider: apsis-auto` and `web.fetchProvider: http`, disables telemetry/feedback uploads, upstream `session-title-llm` (delegated to `core-infra`), and root `tool-agent-team`, mounts host-plane `lsp` (`@deepseek-ai/dsh-lsp`) and `apsis-lsp-auto` (`@apsis-ai/core-infra/lsp-auto`), pre-wires `@deepseek-ai/dsh-subagent-acp` as a ready dependency (unmounted by default for 0 idle tools/processes), and ships presets `apsis-chat`, `apsis-task`, `apsis-creator`, and `apsis`. |

## 2. Isolated `$DSH_HOME` Directory Map

Apsis defaults `$DSH_HOME` to `~/.apsis-dev` in development and `~/.apsis` in production. Upstream `~/.dsh` is strictly off-limits.

```text
$DSH_HOME/
├─ .credentials.yaml                 # Managed credential store referenced by ${credential:REF}
├─ agents/
│  ├─ profiles.json                  # Registered AgentProfileRecord[] + activeAgentId
│  ├─ user-personas.json             # User identity personas (name, bio, default flag)
│  ├─ _user-personas/<personaId>/    # Per-user-persona uploaded avatar assets
│  └─ <agentId>/
│     ├─ SOUL.md                     # Managed persona Markdown (protected by 409 CAS)
│     ├─ .soul-history/              # Up to 20 managed SOUL.md version snapshots (3-min edit coalescing)
│     ├─ avatar-<ts>-<rand4>.<ext>   # Optional uploaded partner avatar image (.png/.jpg/.webp)
│     └─ .external-persona.cache.md  # Automatic read-only fallback cache for external .md
├─ memory/
│  ├─ shared/
│  │  ├─ facts.md                    # Public objective facts shared across Agents (optional)
│  │  └─ .forgotten.jsonl            # Tombstones preventing forgotten shared facts from reappearing
│  └─ agents/<agentId>/              # Strictly isolated per-Agent private memory partition
│     ├─ CORE.md                     # Session-frozen core memory digest
│     ├─ HANDOFF.md                  # Recent cross-session handoff digest
│     ├─ .forgotten.jsonl            # Tombstones for forgotten items (checked by Dreaming)
│     ├─ cognition/                  # self.md, worldview.md, relations/
│     ├─ inbox/                      # growth_proposals.md (unidirectional), quick_notes.md
│     ├─ items/                      # facts_and_prefs.md, experiences.md, observations.md, passersby.md, archive/
│     └─ journal/YYYY-MM-DD.md       # Daily chronological journal
├─ sessions/                         # Append-only JSONL session logs (incl. scenario & routing metadata)
├─ storages/                         # Durable JSON KV storage + lazy FTS session-query.sqlite
├─ cache/
│  ├─ memory-index/
│  │  └─ <agentId>/index.sqlite      # Externalized rebuildable SQLite FTS5 + vector shadow index
│  └─ models/                        # Local ONNX embedding model cache
├─ logs/
│  ├─ memory-trace.jsonl             # Silent diagnostic trace for memory recall, Dreaming & governance (2 MiB cap)
│  └─ memory-trace.prev.jsonl        # Rotated trace archive (4 MiB total cap; see references/memory-diagnostics.md)
└─ profiles/apsis/
   ├─ package.json                   # Profile bundle manifest managed by plugin_manager
   ├─ cordis.patch.yml               # User profile patch (watched & hot-reloaded by dsh-hmr)
   ├─ cordis.patch.yml.bak           # Automatic pre-mutation backup created by apsis-config-helper.mjs
   └─ custom-bundles/<bundleId>/     # User/AI-authored local preset & plugin bundles
```

## 3. Standard Presets, Three-Route UX & Tool Boundaries

Host-plane services (`mcp-manager`, `lsp`, `apsis-lsp-auto`, `agent-team`, `subagent`, `subagent-model-selection-settings`, `web`, `hmr`) live at the Host root. In the UI, sessions route cleanly across three primary modes — **Chat (`apsis-chat`)**, **Task (`apsis-task`)**, and **Creator (`apsis-creator`)** — with optional per-session **Scenario** context overlays (scene framing injected cleanly without mutating the partner's base `SOUL.md`), while presets govern exact model-facing tool surfaces:

- **`apsis-chat` (Chat Mode — `order: 0`)**: Lightweight conversational tools only (`memory_*`, `session_history_lookup`, `web_search`, `web_fetch`, `ask_user_question`, `trigger_control`). Heavy file, shell, subagent, `tool-agent-team`, `tool-lsp`, `/plan`, browser, and `present` tools are omitted at the preset source to save tokens and guarantee 100% KV Cache stability. Shared `~/.agents/skills` stay hidden unless explicitly listed in the Agent's `skillFilter.chatAllowedSkills`. Group Chat sessions also run on `apsis-chat` and never receive `tool-agent-team` or `tool-lsp`.
- **`apsis-task` (Task Mode — `order: 1`, default)**: Full daily engineering and creation toolset: `tool-fs`, `tool-bash` / `tool-pwsh`, `tool-fs-search`, `tool-jobs`, `tool-schedule`, `tool-goal` (`/goal`), `plan-mode` (`/plan`), `tool-session-history-lookup`, `delegation` (`subagent`, `subagent_fork`, `tool-agent-team`, `workflow`), `tool-lsp`, `tool-ask-user`, `tool-todo`, `tool-web`, `present`, `tool-document` (`document_render` / `document_convert` / `document_recalculate`), `tool-apsis-browser`, **`tool-cordis`** (`cordis_inspect`), `skill-filesystem` + `tool-skill` (includes `dsh-doc` and `apsis-doc`), and `tool-plugin-manager`. Does **not** mount `tool-plugin-market`.
- **`apsis-creator` (Creator Mode — `order: 2`)**: Runtime reflection & customization toolset: `tool-fs`, `tool-bash` / `tool-pwsh`, `tool-fs-search`, `tool-lsp`, `tool-jobs`, `tool-schedule`, `tool-goal` (`/goal`), `plan-mode` (`/plan`), `tool-session-history-lookup`, `delegation` (`subagent`, `subagent_fork`, `tool-agent-team`, `workflow`), `tool-ask-user`, `tool-todo`, `tool-web`, `present`, **`tool-cordis`** (`cordis_inspect`), `skill-filesystem` + `tool-skill` (`dsh-doc` and `apsis-doc`), **`tool-plugin-manager`**, and **`tool-plugin-market`**. (Omits `tool-document` and `tool-apsis-browser` compared to `apsis-task`.)
- **`apsis` (Legacy-Compatible Baseline — `order: 99`)**: Full engineering baseline (including `tool-agent-team` and `tool-lsp`, without `tool-apsis-browser`) kept for backward compatibility; prefer `apsis-chat` or `apsis-task` for daily sessions.

### Model Routing Summary

- **Global Default Primary Model** (`Settings → Models`): writes `ctx.agentDefaultModel` and governs new sessions and partners set to *"Follow global default"*.
- **Unified Auxiliary Model** (`Settings → Models`): single `auxiliaryModel` slot in `@apsis-ai/core-infra` shared by Dreaming memory consolidation, Lounge router adjudication, and automatic session titling (`ctx.sessionTitle.register`). Leaving it unset follows the active session's primary model.
- **Self-Cognition Model** (`Settings → Memory`): separate optional override dedicated exclusively to partner self-cognition / growth reflection.

### Pre-Wired Optional Extensions (Zero Idle Cost)

- **`@deepseek-ai/dsh-subagent-acp`**: Installed in `@apsis-ai/bundle-app` so any ACP-compatible external agent CLI can be wired immediately via paired `- insert:` rows in `$DSH_HOME/profiles/apsis/cordis.patch.yml`, without running `pnpm add` or paying any idle tool-schema or process cost when unused.
- **Official Experimental Subagents (`@deepseek-ai/dsh-subagent-codex`, `@deepseek-ai/dsh-subagent-claude-code`)**: Exposed natively as on-demand bundles in **Workshop → Plugins → Experimental Plugins** (`工坊 → 插件 → 实验性插件`). See `references/subagents-and-lsp.md`.
