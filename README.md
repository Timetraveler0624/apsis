# Apsis · 星回

**Apsis** is an open-source, modular AI Agent Harness built on the [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) and Cordis microkernel ecosystem.

**Apsis（星回）** 是基于开源 DeepSeek Harness (`DSH`) 与 Cordis 微内核构建的模块化通用 AI Agent Harness。

## Highlights / 核心特性

- **Plugin-First Microkernel**: Non-invasive monorepo architecture (`@apsis-ai/*`) strictly decoupled via Cordis services and standard `DSH` bundles.
- **Plaintext-First Long-Term Memory**: Markdown-native source of truth (`$DSH_HOME/memory/`) with externalized worker-thread SQLite FTS5 + local ONNX multilingual vector indexing, offline `Dreaming` consolidation, tombstones, and curated one-way growth proposals (user-approved).
- **Multi-Agent Profiles & Session-Start Mode Locking**: Immutable `agentId` profiles supporting managed `SOUL.md` or external Markdown personas, session-locked `apsis-chat` / `apsis-task` / `apsis-creator` presets (stable session-level prefix configuration & signed thinking blocks), in-session `/plan`, one-click task handoff (`handoffToTaskSession`), and conversational customization via built-in `apsis-doc`.
- **Multi-Provider & Native Model Web Search**: Unified `ctx.web` search routing (`apsis-auto`) spanning DeepSeek search, stateless Route-A native grounding (Gemini, OpenAI, Claude API-key-only, OpenRouter citations), and third-party engines (Bocha, Tavily, Brave, SearXNG) alongside local free `web_fetch`.
- **Living-Room Group Chat (v1)**: Multi-agent group conversation with pure-function per-speaker perspective projection, strict cross-agent private memory isolation, neutral third-party compaction, mention + judge relay routing, and instant human-interruption braking.
- **Cross-Platform Ready**: Designed from day one for Windows, macOS, Linux desktop, and containerized cloud deployment.

## Requirements / 运行环境

- **Node.js**: `^24.22.3 || >=26.13.1`
- **Package Manager**: `pnpm@11.28.5`
- **Upstream Runtime**: DeepSeek Harness (`DSH`) `0.3.0-rc.5` (Cordis `4.2.1`, React `19.3.1`, Electron `44.11.5`)

## Default Execution Scope & Safety Notice / 默认执行权限说明

> **Important**: Out of the box (unless explicitly overridden in settings or your profile patch), `apsis-task` / `apsis-creator` presets default to local full access (`sandboxMode: "danger-full-access"`, `approvalPolicy: "never"`) so Apsis does not silently rewrite Windows directory ACLs.  
> **Directory isolation (`--mode clean` / `dev` / `prod` / `custom`) isolates Apsis's own data, memory, and configuration directories (`DSH_HOME` / `DSH_AGENTS_HOME`) — it is NOT an OS command or filesystem sandbox.** You can switch to stricter confirmation or workspace-scoped policies anytime in Settings or the session permission shield.

## Quick Start / 常用命令

```bash
pnpm install        # Install workspace dependencies
pnpm build          # Build all Node + browser packages
pnpm typecheck      # Run workspace type checks
pnpm test           # Run full unit & regression test suite
pnpm dev            # Launch isolated dev host (~/.apsis-dev, port 3180)
pnpm dev:clean      # Launch clean ephemeral data-dir host
pnpm dev:desktop    # Launch Electron desktop shell (dev mode by default)
```

## Environment Isolation / 目录隔离说明

Apsis enforces strict `DSH_HOME` separation so your personal upstream `~/.dsh` directory is never touched:

- **`DSH_HOME`** (4 modes):
  - `prod`: `~/.apsis` (port `3181` with busy fallback; overrideable via `--home`)
  - `dev`: `~/.apsis-dev` (port `3180`; overrideable via `--home`)
  - `clean`: ephemeral temporary directory (`apsis-clean-*`, ephemeral port `0`)
  - `custom`: explicit `--home <dir>` (ephemeral port `0` unless `--port` is specified)
  - Pointing any mode or symlink target to `~/.dsh` is hard-blocked at startup.
- **`DSH_AGENTS_HOME`**: Shares standard `~/.agents` (global skills) in `prod` / `dev` / `custom` modes by default (`APSIS_ISOLATE_AGENTS=1` or `--isolate-agents` to isolate), and is strictly isolated inside `<temp>/.agents` in `clean` mode.
- **Desktop Global Hotkey**: Mode-dependent defaults — `prod`: `Alt+Shift+S`; `dev` & `custom`: `Alt+Shift+D`; `clean`: disabled by default (override via `--hotkey <accelerator>` or disable via `--no-hotkey`).

## Workspace Structure / 仓库结构

- `apps/host` — Isolated local profile launcher (`DSH_HOME` & `DSH_AGENTS_HOME` multi-environment separation)
- `apps/desktop` — Cross-platform Electron desktop shell
- `packages/bundle-app` (`@apsis-ai/bundle-app`) — Core profile composition (`cordis.patch.yml`) & `apsis-chat` / `apsis-task` / `apsis-creator` presets
- `packages/core-infra` (`@apsis-ai/core-infra`) — Foreground-yielding background scheduler, auxiliary model slots, usage ledger, auto session title, history lookup & multiplexed SSE hub (`/api/apsis/stream`)
- `packages/llm-pi` (`@apsis-ai/llm-pi`) — Multi-provider LLM adapter replacing upstream default adapters (Gemini, OpenAI, Anthropic, DeepSeek, OpenRouter, custom OpenAI-compatible & catalog cache)
- `packages/memory` (`@apsis-ai/memory`) — Plaintext-first long-term memory plugin with worker-thread hybrid recall, `Dreaming`, tombstones & curated growth proposals
- `packages/agent-profile` (`@apsis-ai/agent-profile`) — Agent profile registry, dual-track persona binding, mode/handoff flows & built-in `apsis-doc` skill
- `packages/web-providers` (`@apsis-ai/web-providers`) — Multi-source & native-grounding `ctx.web` search providers with `apsis-auto` router
- `packages/group-chat` (`@apsis-ai/group-chat`) — Multi-agent living-room group chat (v1)
- `packages/browser` (`@apsis-ai/browser`) — Local Chrome/Edge CDP automation with human handoff, live preview & security guards
- `packages/triggers` (`@apsis-ai/triggers`) — Local automation engine (schedules, heartbeats, script probes, file watches, webhooks & presence return)
- `packages/btw` (`@apsis-ai/btw`) — Zero-KV-cache-break ephemeral side-question (`/btw`) branches with one-click promotion
- `packages/ui-shell` (`@apsis-ai/ui-shell`) — Root-slot takeover custom UI shell (Scheme B: Home, Single Chat, Living-Room Group Chat, 3D Star Atlas, Memory & Settings, with one-click escape back to native UI)

## License

[MIT](./LICENSE)
