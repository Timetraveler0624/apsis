# Apsis · 星回

**Apsis** is an open-source, modular AI Agent Harness built on the [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) and Cordis microkernel ecosystem.

**Apsis（星回）** 是基于开源 DeepSeek Harness (`DSH`) 与 Cordis 微内核构建的模块化通用 AI Agent Harness。

## Highlights / 核心特性

- **Plugin-First Microkernel**: Non-invasive monorepo architecture (`@apsis-ai/*`) strictly decoupled via Cordis services and standard `DSH` bundles.
- **Plaintext-First Long-Term Memory**: Markdown-native source of truth (`$DSH_HOME/memory/`) with externalized worker-thread SQLite FTS5 + local ONNX multilingual vector indexing, offline `Dreaming` consolidation, tombstones, and bidirectional growth cards.
- **Multi-Agent Profiles & Session-Start Mode Locking**: Immutable `agentId` profiles supporting managed `SOUL.md` or external Markdown personas, session-locked `apsis-chat` / `apsis-task` / `apsis-creator` presets (preserving 100% KV Cache & signed thinking blocks), in-session `/plan`, one-click task handoff (`handoffToTaskSession`), and conversational customization via built-in `apsis-doc`.
- **Multi-Provider & Native Model Web Search**: Unified `ctx.web` search routing (`apsis-auto`) spanning DeepSeek search, stateless Route-A native grounding (Gemini, OpenAI, Claude API-key-only, OpenRouter citations), and third-party engines (Bocha, Tavily, Brave, SearXNG) alongside local free `web_fetch`.
- **Living-Room Group Chat (v1)**: Multi-agent group conversation with pure-function per-speaker perspective projection, strict cross-agent private memory isolation, neutral third-party compaction, mention + judge relay routing, and instant human-interruption braking.
- **Cross-Platform Ready**: Designed from day one for Windows, macOS, Linux desktop, and containerized cloud deployment.

## Requirements / 运行环境

- **Node.js**: `^24.22.3 || >=26.13.1`
- **Package Manager**: `pnpm@11.28.5`
- **Upstream Runtime**: DeepSeek Harness (`DSH`) `0.3.0-rc.5` (Cordis `4.2.1`, React `19.3`, Electron `44.11.5`)

## Quick Start / 常用命令

```bash
pnpm install        # Install workspace dependencies
pnpm build          # Build all Node + browser packages
pnpm typecheck      # Run workspace type checks
pnpm test           # Run full unit & regression test suite
pnpm dev            # Launch isolated dev host (~/.apsis-dev, port 3180)
pnpm dev:clean      # Launch clean ephemeral sandbox host
pnpm dev:desktop    # Launch Electron desktop shell
```

## Environment Isolation / 目录隔离说明

Apsis enforces strict `DSH_HOME` separation so your personal upstream `~/.dsh` directory is never touched:

- **`DSH_HOME`**: `~/.apsis-dev` (`dev` mode) or an ephemeral temp sandbox (`clean` mode). Pointing to `~/.dsh` is hard-blocked.
- **`DSH_AGENTS_HOME`**: Shares standard `~/.agents` (read-only global skills) in `dev` mode by default (`APSIS_ISOLATE_AGENTS=1` or `--isolate-agents` to isolate), and is strictly isolated inside `<sandbox>/.agents` in `clean` mode.
- **Desktop Global Hotkey**: Defaults to `Alt+Shift+S` (override via `--hotkey <accelerator>` or disable via `--no-hotkey`).

## Workspace Structure / 仓库结构

- `apps/host` — Isolated local profile launcher (`DSH_HOME` & `DSH_AGENTS_HOME` multi-environment separation)
- `apps/desktop` — Cross-platform Electron desktop shell
- `packages/bundle-app` (`@apsis-ai/bundle-app`) — Core profile composition (`cordis.patch.yml`) & `apsis-chat` / `apsis-task` / `apsis-creator` presets
- `packages/core-infra` (`@apsis-ai/core-infra`) — Foreground-yielding background scheduler, auxiliary model slots, usage ledger & multiplexed SSE hub (`/api/apsis/stream`)
- `packages/memory` (`@apsis-ai/memory`) — Plaintext-first long-term memory plugin with worker-thread hybrid recall & `Dreaming`
- `packages/agent-profile` (`@apsis-ai/agent-profile`) — Agent profile registry, dual-track persona binding, mode/handoff flows & built-in `apsis-doc` skill
- `packages/web-providers` (`@apsis-ai/web-providers`) — Multi-source & native-grounding `ctx.web` search providers with `apsis-auto` router
- `packages/group-chat` (`@apsis-ai/group-chat`) — Multi-agent living-room group chat (v1)
- `packages/ui-shell` (`@apsis-ai/ui-shell`) — Root-slot takeover custom UI shell (Scheme B; Phase 4 in progress)

## License

[MIT](./LICENSE)
