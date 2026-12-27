# Apsis · 星回

**Apsis** is an open-source, modular AI Agent Harness built on the [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) and Cordis microkernel ecosystem.

**Apsis（星回）** 是基于开源 DeepSeek Harness (`DSH`) 与 Cordis 微内核构建的模块化通用 AI Agent Harness。

[Website 官网](https://apsis.dangolab.com) · [Documentation 中文文档](https://apsis.dangolab.com/docs/) · [English Docs](https://apsis.dangolab.com/en/docs/) · [Releases 下载](https://github.com/Timetraveler0624/apsis/releases/latest) · [llms.txt](https://apsis.dangolab.com/llms.txt)

## Highlights / 核心特性

- **Plugin-First Microkernel**: Non-invasive monorepo architecture (`@apsis-ai/*`) strictly decoupled via Cordis services and standard `DSH` bundles.
- **Plaintext-First Long-Term Memory**: Markdown-native source of truth (`$DSH_HOME/memory/`) with externalized worker-thread SQLite FTS5 + local ONNX multilingual vector indexing, offline `Dreaming` consolidation, tombstones, and curated one-way growth proposals (user-approved).
- **Multi-Agent Profiles & Session-Start Mode Locking**: Immutable `agentId` profiles supporting managed `SOUL.md` or external Markdown personas, session-locked `apsis-chat` / `apsis-task` / `apsis-creator` presets (stable session-level prefix configuration & signed thinking blocks), in-session `/plan`, one-click task handoff (`handoffToTaskSession`), and conversational customization via built-in `apsis-doc`.
- **Multi-Provider & Native Model Web Search**: Unified `ctx.web` search routing (`apsis-auto`) spanning DeepSeek search, stateless Route-A native grounding (Gemini, OpenAI, Claude API-key-only, OpenRouter citations), and third-party engines (Bocha, Tavily, Brave, SearXNG) alongside local free `web_fetch`.
- **Living-Room Group Chat (v1)**: Multi-agent group conversation with pure-function per-speaker perspective projection, strict cross-agent private memory isolation, neutral third-party compaction, mention + judge relay routing, and instant human-interruption braking.
- **Cross-Platform Ready**: Designed from day one for Windows, macOS, Linux desktop, and containerized cloud deployment.

## Development Requirements / 开发环境

Desktop installers bundle Electron's built-in Node.js runtime and a private copy of `pnpm` for plugin management — end users do **not** need Node.js, `pnpm`, or `tsx` installed.

正式桌面端安装包内置 Electron 自带 Node.js 运行时与私有 `pnpm`，普通用户无需预装 Node.js、`pnpm` 或 `tsx` 即可直接启动并安装工坊插件。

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

## Desktop Packaging / 桌面端打包

Run `pnpm install --frozen-lockfile` at the repository root on the target OS. Use `pnpm package:dir` followed by `pnpm smoke:packaged` to build and verify the unpacked app under a stripped `PATH` (no global Node.js or `pnpm`, validating native modules and offline plugin installation).

在目标操作系统下于仓库根目录执行 `pnpm install --frozen-lockfile` 后，可按需打出免依赖桌面端安装包，并通过 `pnpm smoke:packaged` 在剥离 `PATH`（零全局 Node / pnpm）环境下校验冷启、原生模块与离线插件安装。

| Command | Output in `apps/desktop/release/` |
| --- | --- |
| `pnpm package:win` | Windows x64 NSIS installer & `.blockmap`（Windows 安装包与增量差分索引） |
| `pnpm package:mac` | macOS arm64 & x64 `.dmg` / `.zip`（Intel Mac 自动锁定 `onnxruntime-node@1.23.2`） |
| `pnpm package:linux` | Linux x64 `AppImage` |

- `pnpm build && pnpm prepare:runtime` stages the standalone runtime into `apps/desktop/.packaging/<platform>-<arch>/` and validates singletons, patches, native targets, and Windows path lengths before packaging.
- Packaged Host workers and the `dsh` launcher use Electron's embedded Node to read `app.asar/host`. Native executables, shared libraries, icons and the standalone configuration skill have physical copies in `app.asar.unpacked`. The private package manager and its launchers live in `resources/runtime`.
- Development defaults to system Node.js. Set `APSIS_USE_EMBEDDED_NODE=1` to exercise embedded Node or `APSIS_NODE_BINARY` to select an external interpreter during development. Set `APSIS_BUNDLED_PNPM_ENTRY` and `APSIS_BUNDLED_NODE_BIN_DIR` to test a staged package manager.

### Desktop updates / 桌面更新

Packaged production sessions check for updates after 30 seconds and every four hours using a single unified binary with dual trusted sources: GitHub Releases and the Cloudflare R2 mirror (`https://dl.dangolab.com/apsis/`). In `Auto` mode (default), Chinese locales prefer the mirror and non-Chinese locales prefer GitHub, automatically failing over to the other source on error or timeout. Settings → System controls automatic checks, manual checks, and source selection (`Auto` / `Mirror` / `GitHub`). Downloads are verified in the background, and restarting from the update card installs them safely. Builds that cannot self-update open the matching trusted HTTPS download URL on request. Development, clean, custom and smoke sessions do not check for releases.

正式版采用统一单包内置双可信源（GitHub Releases 与国内镜像 `https://dl.dangolab.com/apsis/`），默认「自动」按系统语言择优并在失败或超时时互为热备。可在「设置 → 系统 → 应用更新」管理自动检查、手动检查与更新源（自动 / 国内镜像 / GitHub）。点「稍后」会收起提示，仍可从左轨重新打开。覆盖安装和静默更新保留用户数据。手动卸载时，删除正式版数据的选项默认关闭。工作区、开发版和外部链接目标保留。

- Keep installers, `.blockmap` files and `latest*.yml` manifests together for each release. Setting `APSIS_UPDATE_FEED_URL` at build time to a custom non-official HTTPS directory overrides the built-in dual sources for self-hosted builds. Do not include credentials, query strings or fragments.
- Run `pnpm --filter @apsis-ai/desktop run smoke:updates` after `package:win` for a disposable loopback test of the real desktop, UI, dual-source failover, cache integrity and failed-install recovery. The test replaces the final OS installer launch with a controlled failure. The runtime feed override `APSIS_UPDATE_TEST_FEED_URL` is read only with `APSIS_UPDATE_TEST=1` (accepting one loopback URL or a `mirror,github` pair). HTTP is restricted to literal `127.0.0.1` under that test flag.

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
