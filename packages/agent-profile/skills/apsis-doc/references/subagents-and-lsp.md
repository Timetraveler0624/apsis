# Subagents (Built-In, Codex, Claude Code, ACP) & Auto-Detected PATH LSP

## 1. Built-In Subagents & Cross-Model Authorization

Engineering presets (`apsis-task`, `apsis-creator`, `apsis`) mount the `delegation` group with:

- **`subagent`** (`@deepseek-ai/dsh-subagent-spawn-in-process`): spawns a fresh in-process child agent with its own context (`modelSelection: true`, `modelDiscovery: true` exposing `list_subagent_models`).
- **`subagent_fork`** (`@deepseek-ai/dsh-subagent-fork-in-process`): forks a child seeded with the parent's completed turns for Prefix KV Cache reuse.
- **`send_message`** (`@deepseek-ai/dsh-tool-subagent-control`): steers or continues continuable background children.
- **Agent Team (`team_task_*`)** (`@deepseek-ai/dsh-agent-team` + `@deepseek-ai/dsh-tool-agent-team`): shared task DAG board for subagent trees. Root `tool-agent-team` is disabled in `@apsis-ai/bundle-app` and mounted only inside engineering presets — strictly **excluded** from `apsis-chat` and Group Chat.

### Cross-Model Delegation Allowlist (`subagent-model-selection-settings`)

By default, subagents inherit the parent's model route (`enabled: false`). To allow agents to pick other models for `subagent` calls:

- **UI Path**: **Workshop → Plugins → Subagents** (`工坊 → 插件 → 子智能体`).
- **Cordis Row**: `id: subagent-model-selection-settings` (`@deepseek-ai/dsh-tool-subagent/model-selection-settings`) with volatile fields `enabled: boolean` and `allowedModels: Array<{ provider, model, ... }>` (at least one allowed model is required when `enabled: true`).
- Authorization is sampled when a fresh top-level session starts; open a new session after updating the allowlist.

---

## 2. Official Experimental External Subagents (Codex & Claude Code)

DSH `0.3.0-rc.5` ships two official on-demand external coding subagents exposed natively in Apsis:

- **UI Path**: **Workshop → Plugins → Experimental Plugins** (`工坊 → 插件 → 实验性插件`, click **More / 更多** if not yet enabled).
- **Packages & Global Tool Names**:
  - `@deepseek-ai/dsh-subagent-codex` → global model-facing tool **`subagent_codex`**
  - `@deepseek-ai/dsh-subagent-claude-code` → global model-facing tool **`subagent_claude_code`**
- **Runtime & Auth Model**:
  - Both bundles ship **platform-pinned runtimes** (no fallback to an arbitrary host CLI binary on `PATH`).
  - Both read each agent's **native authentication and local settings** — users sign in via Codex / Claude Code directly rather than copying tokens into Apsis config.
  - Both execute one-shot isolated delegations in the session working directory and return the child's final answer.
- **Exact `permissionMode` Options**:

| Subagent Package | Global Tool | Supported `permissionMode` Values |
|---|---|---|
| `@deepseek-ai/dsh-subagent-codex` | `subagent_codex` | `never` · `approve-for-me` · `dangerously-bypass-approvals-and-sandbox` |
| `@deepseek-ai/dsh-subagent-claude-code` | `subagent_claude_code` | `dontAsk` · `acceptEdits` · `auto` · `plan` · `bypassPermissions` |

---

## 3. Generic ACP External Subagents (`@deepseek-ai/dsh-subagent-acp`)

`@apsis-ai/bundle-app` pre-wires `@deepseek-ai/dsh-subagent-acp` as a dependency while leaving it **unmounted by default** (zero idle tools, zero idle processes). Any external CLI agent speaking the Agent Client Protocol (ACP) over stdio NDJSON can be attached by adding a paired `- insert:` declaration in `$DSH_HOME/profiles/apsis/cordis.patch.yml` (hot-reloaded automatically by `dsh-hmr`).

### Paired `- insert:` Schema

Every ACP subagent requires **two** rows inside `- insert:`:

1. **Provider row (`id: subagent-acp-<slug>`)**: mounts `@deepseek-ai/dsh-subagent-acp` and registers `providerName: '<slug>'` on `ctx.subagents`.
2. **Tool row (`id: tool-subagent-acp-<slug>`)**: mounts `@deepseek-ai/dsh-tool-subagent` pointing at `provider: '<slug>'` with a unique `toolName` (e.g. `subagent_<slug>`) and **`maxDepth: 'provider-managed'`**.

> **Mandatory `maxDepth: 'provider-managed'`**: Out-of-process ACP providers advertise `capabilities.depthLimit = false`. Omitting `maxDepth: 'provider-managed'` causes `dsh-tool-subagent` to fail loud at mount time.

```yaml
- insert:
    - id: subagent-acp-my-acp-agent
      name: '@deepseek-ai/dsh-subagent-acp'
      config:
        providerName: my-acp-agent
        command: my-acp-cli
        args: ['acp']
        permission: reject
    - id: tool-subagent-acp-my-acp-agent
      name: '@deepseek-ai/dsh-tool-subagent'
      config:
        provider: my-acp-agent
        toolName: subagent_my_acp_agent
        maxDepth: provider-managed
```

### Permission Policy & Environment Scrubbing

- **`permission: 'reject' | 'allow'`** (default `'reject'`):
  - ACP runs unattended (no `session/request_permission` prompt is shown to a human).
  - `'reject'` declines every permission request (`cancelled`).
  - `'allow'` auto-approves using the child's first `allow_once` or `allow_always` option.
- **Environment Scrubbing (`ctx.subprocess`)**:
  - Child processes start from `scrubbedParentEnv()`, which strips all ambient env vars matching `/KEY|PASSWORD|SECRET|TOKEN/i` and all `DSH_*` variables (case-insensitive) while keeping `PATH`, `HOME`, locale, and proxy settings.
  - Explicit entries in `config.env` merge **after** the scrub, so an intentional child-only variable (for example an isolated `DSH_HOME` for a nested `dsh --profile acp` child) reaches the child while ambient harness credentials never leak.
  - Prefer native CLI login over putting plaintext secrets in `cordis.patch.yml`.

### Examples & Safe CLI Commands (`scripts/apsis-config-helper.mjs`)

Inside an Apsis session, `$DSH_HOME` is already set — omit `--home` (pass `--home <path>` only for intentional cross-profile administration outside an Apsis session). Built-in provider names (`spawn`, `fork`, `codex`, `claude-code`) and built-in tool names (`subagent`, `subagent_fork`, `subagent_codex`, `subagent_claude_code`, `lsp`, etc.) are reserved and rejected. Updates merge in place (preserving `disposeGraceMs`, `disposeEofGraceMs`, untouched `env` keys, and comments; pass `--replace` or `--clear-env` to overwrite/clear).

```bash
# List configured ACP subagent pairs (sensitive env values are redacted)
node "$HELPER" --json acp list

# Wire a generic ACP agent (slug allows hyphens; default toolName normalizes '-' to '_')
node "$HELPER" --json acp upsert \
  --name my-acp-agent \
  --command agy \
  --arg acp \
  --permission reject

# Wire a nested DSH ACP child with its own isolated DSH_HOME (never ~/.dsh)
node "$HELPER" --json acp upsert \
  --name nested-dsh \
  --command dsh \
  --arg --profile \
  --arg acp \
  --permission reject \
  --env DSH_HOME=/path/to/isolated-child-home

# Remove both paired rows cleanly (subagent-acp-<slug> + tool-subagent-acp-<slug>)
node "$HELPER" --json acp remove --name my-acp-agent
```

---

## 4. Auto-Detected PATH LSP (`@apsis-ai/core-infra/lsp-auto`)

Apsis wires code intelligence across two layers:

- **Host plane (`@apsis-ai/bundle-app/cordis.patch.yml`)**: mounts `id: lsp` (`@deepseek-ai/dsh-lsp`) and `id: apsis-lsp-auto` (`@apsis-ai/core-infra/lsp-auto`, service `ctx.apsisLspAuto`).
- **Engineering presets only (`apsis-task`, `apsis-creator`, `apsis`)**: mount `id: tool-lsp` (`@deepseek-ai/dsh-tool-lsp`), exposing the read-only `lsp` tool (`goToDefinition`, `findReferences`, `goToImplementation`, `hover`, 1-based UTF-16 coordinates). Strictly **excluded** from `apsis-chat` and Group Chat.

### Built-In 8 Auto-Detected Language Groups

Each group probes candidates in priority order and picks the **first** executable found on `PATH`, so built-in groups never collide on file extensions:

| Group ID | Provider ID | Candidate Executables (Priority Order & Args) | File Extensions |
|---|---|---|---|
| `typescript` | `apsis-auto-typescript` | 1. `vtsls --stdio`<br>2. `typescript-language-server --stdio` | `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs` |
| `python` | `apsis-auto-python` | 1. `basedpyright-langserver --stdio`<br>2. `pyright-langserver --stdio`<br>3. `pylsp` | `.py`, `.pyi` |
| `rust` | `apsis-auto-rust` | 1. `rust-analyzer` | `.rs` |
| `go` | `apsis-auto-go` | 1. `gopls` | `.go` |
| `cpp` | `apsis-auto-cpp` | 1. `clangd` | `.c`, `.h`, `.cc`, `.cpp`, `.cxx`, `.hh`, `.hpp`, `.hxx` |
| `lua` | `apsis-auto-lua` | 1. `lua-language-server` | `.lua` |
| `java` | `apsis-auto-java` | 1. `jdtls` | `.java` |
| `zig` | `apsis-auto-zig` | 1. `zls` | `.zig` |

### Runtime Behavior & Guarantees

- **Zero Startup Blocking**: probing runs concurrently in the background bounded by `probeTimeoutMs` (default `5000` ms, aborted cleanly on disposal).
- **Silent Skip**: missing executables or probe timeouts silently record `'not-found'` / `'timeout'` with zero error or warning noise.
- **Lazy Spawn**: detected providers delegate to `@deepseek-ai/dsh-lsp-stdio` with the resolved absolute executable path — **no language-server process spawns until the first matching `lsp` tool query** for a workspace (one pooled process per canonical workspace).
- **Per-Server Conflict Isolation & Deterministic Manual Precedence**: each language group registers independently. At Host boot, `apsis-lsp-auto` inspects active `loader.entries()` for `@deepseek-ai/dsh-lsp-stdio` declarations and statically reserves their normalized `extensionToLanguage` keys before probing and again right before mounting — so manually configured `dsh-lsp-stdio` servers in `cordis.patch.yml` **deterministically take precedence** over overlapping auto-detected groups regardless of probe timing or manual binary resolution latency (`status: 'conflict'` marks only the overlapping built-in group while all other detected groups remain active).

### Inspecting Live Detection vs. Static Configuration

Distinguish between **live runtime detection status** and **static profile configuration**, and match the inspection path to the active session mode:

- **In Creator Mode (`apsis-creator`) — Live Cordis Reflection**: `tool-cordis` is mounted. Call `cordis_inspect_list` to confirm the read-only `ApsisLspAuto` host provider is active, then call `cordis_inspect_query`:

```json
{
  "platform": "host",
  "provider": "ApsisLspAuto",
  "method": "snapshot",
  "input": { "wait": true }
}
```

Pass `"input": {}` for an immediate non-blocking snapshot, or `"input": { "wait": true }` to await completion of the initial PATH probe pass (`active`, `not-found`, `disabled`, `conflict`, `timeout`, `error`).

- **In Task Mode (`apsis-task`) — No `tool-cordis` Mounted**: `cordis_inspect_*` tools are intentionally omitted from `apsis-task`. Verify Auto LSP in three direct steps instead:
  1. **Static overrides**: run `node "$HELPER" --json lsp show` to inspect whether auto-detection or specific language groups are disabled in `cordis.patch.yml`.
  2. **UI live status**: guide the user to check the read-only **Code Intelligence (Auto LSP)** status card under **Settings → System** (`设置 → 系统`), which polls `GET /api/apsis/lsp-auto/snapshot` live.
  3. **End-to-end tool probe**: invoke the read-only `lsp` tool (e.g. `hover` or `goToDefinition` on a known symbol in the workspace) to confirm the target language server lazily spawns and responds.

- **Static profile overrides (any mode)** (`$DSH_HOME/profiles/apsis/cordis.patch.yml`): run `node "$HELPER" --json lsp show`.

### Managing `apsis-lsp-auto` via `scripts/apsis-config-helper.mjs`

Inside an Apsis session, omit `--home` so `$DSH_HOME` targets the active profile (use `--home <path>` only for intentional cross-profile administration outside an Apsis session):

```bash
# Inspect static apsis-lsp-auto overrides in cordis.patch.yml
node "$HELPER" --json lsp show

# Disable one language group (accepts group id or apsis-auto-<group>, case-insensitive)
node "$HELPER" --json lsp disable --server typescript

# Re-enable a previously disabled group
node "$HELPER" --json lsp enable --server typescript

# Disable or re-enable auto-detection globally (preserves disabledServers & other fields)
node "$HELPER" --json lsp set-enabled false
node "$HELPER" --json lsp set-enabled true
```

### Manually Adding Extra `@deepseek-ai/dsh-lsp-stdio` Language Servers

To add a language outside the 8 built-in groups (or override a built-in group with custom `args`, `env`, `initializationOptions`, or `configuration`), add an untargeted root `- insert:` entry for `@deepseek-ai/dsh-lsp-stdio` in `$DSH_HOME/profiles/apsis/cordis.patch.yml`:

- **At Host boot**: manual `@deepseek-ai/dsh-lsp-stdio` entries present in `cordis.patch.yml` take precedence **deterministically** via boot-time static extension reservation (overlapping built-in groups are marked `status: 'conflict'` without racing the manual server).
- **Live HMR override of an already-active built-in group (two-step procedure)**:
  1. First disable the overlapping built-in group (`node "$HELPER" --json lsp disable --server <group>`) and let `dsh-hmr` settle so the auto-detected group cleanly releases its extensions.
  2. Then add the manual `@deepseek-ai/dsh-lsp-stdio` `- insert:` entry (or edit both together and restart the Host) so delayed child teardown never races manual extension registration.

```yaml
- insert:
    - id: lsp-custom-ruby
      name: '@deepseek-ai/dsh-lsp-stdio'
      config:
        servers:
          ruby:
            command: solargraph
            args: ['stdio']
            extensionToLanguage:
              '.rb': ruby
```
