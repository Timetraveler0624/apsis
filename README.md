<div align="center">

# Apsis

**Local-first, modular AI desktop workspace with plaintext long-term memory, a multi-partner lounge, and a 3D Star Atlas.**

English | [简体中文](./README.zh-CN.md) · [Website](https://apsis.dangolab.com/?lang=en) · [Docs](https://apsis.dangolab.com/en/docs/) · [Download](https://github.com/Timetraveler0624/apsis/releases/latest) · [llms.txt](https://apsis.dangolab.com/llms.txt)

[![Release](https://img.shields.io/github/v/release/Timetraveler0624/apsis?style=flat&color=d8be92)](https://github.com/Timetraveler0624/apsis/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/Timetraveler0624/apsis/ci.yml?branch=main&style=flat&label=CI)](https://github.com/Timetraveler0624/apsis/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-9ccce0?style=flat)](./LICENSE)
[![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux-55697e?style=flat)](https://apsis.dangolab.com/?lang=en#download)

</div>

![Apsis Task mode with a live HTML Artifact Canvas preview running side by side](./site/public/showcase/workspace-task-en.webp)

*Task mode editing a local interactive postcard with live Artifact Canvas preview on the right. Demo conversations in screenshots are played back from an isolated local script rather than a live model benchmark.*

## Why Apsis (and What It Is Not)

Apsis is built on the open-source [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) and Cordis microkernel without hard-forking upstream. Every Apsis feature ships as a decoupled plugin (`@apsis-ai/*`), and the custom desktop shell can be toggled back to the native DSH UI at any time without losing sessions or data.

- **Plaintext memory you own**: Long-term memory and daily journals live as readable Markdown files under your data directory (`~/.apsis/memory/` in production). The SQLite FTS5 + local ONNX vector index stays outside in `cache/` and can be deleted or rebuilt anytime.
- **Bring any provider or run locally**: Connect DeepSeek (account sign-in or API key), OpenAI, Anthropic, Gemini, OpenRouter, custom OpenAI/Anthropic/Google-compatible gateways, or local Ollama. All keys remain on disk locally; telemetry is disabled by default.
- **Explicit boundaries**:
  - Apsis is a local desktop application, not a hosted cloud SaaS.
  - Directory isolation (`prod` / `dev` / `clean` / `custom`) separates Apsis's own data and memory—it is **not** an OS filesystem sandbox. `apsis-task` and `apsis-creator` (which includes Task tools plus plugin authoring) default to `Full access` (`sandboxMode: "danger-full-access"`, `approvalPolicy: "never"`) so Windows directory ACLs are not altered silently; switch the permission shield to `Read-only` or stricter policies anytime.
  - Project status: early public release (`0.x`). Desktop installers are currently unsigned on Windows and macOS; see the [Installation guide](https://apsis.dangolab.com/en/docs/getting-started/install/) for first-launch instructions.

## Quick Start

### Desktop Installers (Recommended)

End users do **not** need Node.js, `pnpm`, or `tsx` installed—each release bundles Electron's embedded Node.js runtime and a private `pnpm` instance for plugin management.

Download from [GitHub Releases](https://github.com/Timetraveler0624/apsis/releases/latest) or the [Website Download Picker](https://apsis.dangolab.com/?lang=en#download) (includes a Cloudflare R2 mirror for faster downloads in China):

| Platform | Artifact | Auto-update |
| :--- | :--- | :--- |
| Windows x64 | `apsis-<ver>-win-x64.exe` | Background differential updates (`.blockmap`) |
| macOS Apple Silicon / Intel | `apsis-<ver>-mac-arm64.dmg` / `apsis-<ver>-mac-x64.dmg` | Release check + trusted HTTPS download link (unsigned) |
| Linux x64 | `apsis-<ver>-linux-x86_64.AppImage` | AppImage update feed |

Production builds check for updates automatically using dual trusted sources (GitHub Releases and `https://dl.dangolab.com/apsis/`), falling back between them on timeout or error. Configure source preference under **Settings → System**.

### Run from Source

Requires **Node.js `^24.22.3 || >=26.13.1`** and **`pnpm@11.28.5`**. Development defaults to an isolated `~/.apsis-dev` data directory and never touches `~/.dsh` or production `~/.apsis`.

```bash
pnpm install
pnpm build
pnpm dev          # Web mode: isolated local host (~/.apsis-dev, http://127.0.0.1:3180)
pnpm dev:desktop  # Desktop mode: launches Electron with its own managed dev host
pnpm test         # Run unit and regression test suites
```

For clean ephemeral runs (`pnpm dev:clean`), desktop packaging (`package:win` / `package:mac` / `package:linux`), and `smoke:packaged`, see [CONTRIBUTING.md](./CONTRIBUTING.md) and the [Data & Storage Reference](https://apsis.dangolab.com/en/docs/reference/data-and-storage/).

## Core Capabilities

### Plaintext-First Long-Term Memory & Daily Journal

Apsis separates per-Partner private memory, cross-Partner Shared Memory, and chronological daily journals (rolling over at 04:00 by default). After a Partner's conversation sits idle for 30 minutes (immediately yielding to foreground chat), background consolidation distills durable preferences and context into Markdown. Recall combines local multilingual ONNX embeddings (`huggingface.co` / `hf-mirror.com` automatic failover) with an instant SQLite FTS5 fallback, shows exact recalled items inline, and supports two-step forgetting backed by anti-resurrection tombstones.

### Independent Partners & Multi-Partner Lounge

Create multiple AI Partners—each with an immutable `agentId`, a managed `SOUL.md` (with 20-version history) or linked external Markdown persona, and an optional per-Partner model. Invite two or more Partners into a **Lounge** room with Contextual, `@Mention only`, or Everyone-replies routing, strict single-pass turn control, instant stop on your next message, and strict per-Partner private memory isolation.

![Multi-Partner Lounge where Lin and Tide reply in turn on a shared postcard](./site/public/showcase/lounge-en.webp)

*Multi-Partner Lounge: each speaker sees only its own private memory projection and never writes group chatter back to private long-term memory.*

### 3D Star Atlas & Multi-Window Canvas

Switch to **Star Atlas** to view every Partner, workspace, Lounge room, and conversation in an interactive 3D starfield. Open multiple sessions simultaneously in draggable, mergeable floating windows, press `Alt+T` to tile and restore layouts, drag planets onto the Archive Black Hole's outer horizon to archive reversibly, or drop into the central singularity to delete internal records and exclusive memories (local folders and source files on disk are never deleted).

![3D Star Atlas displaying sessions orbiting around the Daily Chat system](./site/public/showcase/star-atlas-en.webp)

*3D Star Atlas organized by Partner or workspace, with reversible black-hole archiving and multi-window comparison.*

### Modes, Workbench & Extensibility

- **Session-locked modes**: Choose **Chat** (clean conversation without workspace clutter), **Task** (local files, terminal, diffs, and tools), or **Creator** (Task tools plus the plugin market and custom preset authoring) before turn one to preserve prompt prefix caching. Hand off a Chat thread to Task anytime via `/mode task`.
- **Clean long-thread workflows**: Ask `/btw` side questions without breaking KV cache, edit prompts safely (re-running in place only on the latest idle turn when no file/shell side-effect tools ran, and auto-forking on earlier turns or side-effect turns), switch persistent turn versions, play local audio and video attachments inline up to 100 MiB (9 formats), and submit redacted diagnostics via `/feedback`.
- **Developer & automation stack**: Visual **MCP server** management with isolated `${credential:REF}` storage, zero-config PATH **Auto LSP**, **Agent Team** and pre-wired **ACP** subagent support, lazy-launched local **CDP browser** tool with user takeover, background **Triggers** (schedules, heartbeats, script probes, file watches, webhooks), and built-in `apsis-doc` self-documentation so an AI Partner can configure Apsis for you.

## Architecture & Isolation

Apsis runs as a lightweight monorepo of 11 modular `@apsis-ai/*` plugins plus `apps/host` and `apps/desktop` on top of **DSH `0.3.0-rc.5`** (`Cordis 4.2.1`, `React 19.3.1`, `Electron 44.11.5`).

```text
+-------------------------------------------------------------------+
|  apps/desktop (Electron shell, tray, global hotkey, dual updater) |
+-------------------------------------------------------------------+
|  apps/host (DSH_HOME isolation: prod / dev / clean / custom)      |
|    |-- Composition: bundle-app                                    |
|    |-- Core services: core-infra, llm-pi, memory, agent-profile   |
|    |-- Collaboration & tools: group-chat, btw, triggers,          |
|    |                          web-providers, browser              |
|    +-- Presentation: ui-shell (root-slot takeover, reversible)    |
+-------------------------------------------------------------------+
|  Local Disk: ~/.apsis/memory/ (Markdown truth) | cache/ (indexes) |
+-------------------------------------------------------------------+
```

- **Strict directory separation**: `prod` uses `~/.apsis` (port `3181`, hotkey `Alt+Shift+S`), `dev` uses `~/.apsis-dev` (port `3180`, hotkey `Alt+Shift+D`), `clean` uses an ephemeral temp directory, and pointing any mode or symlink to `~/.dsh` is hard-blocked at startup.
- **Reversible UI**: Disable `@apsis-ai/ui-shell` from **Settings → System** (or `/ui-mode`) to return to the native DSH interface with zero residual state.

## Documentation & Governance

| Resource | Link |
| :--- | :--- |
| Website & Downloads | [apsis.dangolab.com](https://apsis.dangolab.com/?lang=en) |
| Documentation (English / 简体中文) | [English Docs](https://apsis.dangolab.com/en/docs/) · [中文文档](https://apsis.dangolab.com/docs/) |
| Key Guides | [Connect First Model](https://apsis.dangolab.com/en/docs/getting-started/first-model/) · [Memory & Journal](https://apsis.dangolab.com/en/docs/guides/memory-and-journal/) · [Lounge & Star Atlas](https://apsis.dangolab.com/en/docs/guides/lounge-and-atlas/) · [Privacy & Security](https://apsis.dangolab.com/en/docs/reference/privacy-and-security/) |
| Machine-Readable Index | [llms.txt](https://apsis.dangolab.com/llms.txt) · [en/llms-full.txt](https://apsis.dangolab.com/en/llms-full.txt) |
| Project Governance | [CONTRIBUTING.md](./CONTRIBUTING.md) · [SECURITY.md](./SECURITY.md) · [CHANGELOG.md](./CHANGELOG.md) · [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) |

## License

Released under the [MIT License](./LICENSE). Third-party attributions are listed in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
