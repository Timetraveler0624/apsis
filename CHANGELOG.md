# Changelog / 更新日志

All notable changes to **Apsis (星回)** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.1] - 2026-12-31

### Fixed

- **Star Atlas ↔ Focus Composer Detachment**: Parked the hidden main conversation's effects with React `<Activity>` while 3D Star Atlas is active and released the Atlas floating window's embedded composer in the same commit when expanding back to Focus, preventing DSH's shared per-session Lexical editor from detaching (overlapping placeholder, Enter inserting newlines, disabled send button).
- **R2 Mirror Upload Resilience**: Added automatic 3-attempt retry around multipart `aws s3 cp` uploads in `sync-r2.yml` to recover cleanly from transient Cloudflare R2 `InvalidPart` errors during release mirroring.

## [0.2.0] - 2026-12-31

### Added

- **3D Star Atlas Full Cosmos Upgrade**:
  - **Procedural Coast-Night-Lights Planets**: Offscreen progressive GPU-baked `1024×512` shared terrain with deterministic world-locked longitude and axial tilt per session ID (returning to an old or restored conversation keeps the exact same coastline). Distant disks render crisp terminators and thin atmospheric limbs with zero texture reads; zoomed-in planets progressively reveal oceans, terrain relief, clouds, and warm coastline city lights.
  - **True 3D Lighting & Perspective Volume**: Replaced fixed frontal fill lighting with real 3D camera-space starlight (and dynamic accretion-disk lighting in the Black Hole archive) so transiting planets reveal dark night sides with glowing coasts and crisp backlit blue atmospheric rims. Removed fixed `112/44 px` planet radius caps in favor of smooth viewport-safe perspective scaling, paired with depth-first solid-disk hit testing and subtle dark HUD label keylines for legibility over bright stars.
  - **Galaxy Skybox, Volumetric Stars & Black Hole Polish**: Added a shared `256×256` RGBA8 procedural field powering tilted Milky Way dust lanes and temperature-tinted star clusters (zero extra per-frame sky cost across all 10 themes), boiling photospheric granulation, flare filaments, Eddington limb darkening, and soft chromospheric coronae on volumetric stars, plus refined Black Hole relativistic Doppler beaming and sharp photon rings with zero extra raymarch steps.
- **First-Time User Experience & DeepSeek Balance Recovery**:
  - **Friendlier Zero-Model Onboarding**: Highlights **DeepSeek Account** one-click sign-in as the recommended path with a `deepseek HARNESS` sign-in notice, collapses API Key / local Ollama options by default (auto-expanding when account sign-in is unavailable), and adds an inline "What's an API key?" documentation link.
  - **Guided First Chat**: Lands confirmed first-time users (verified across the full session corpus so returning users' modes and history stay untouched) in lightweight Chat mode with three click-to-prefill daily starter prompts.
  - **Official DeepSeek Balance Recovery**: Strictly binds insufficient-balance guidance to verified official DeepSeek routes and HTTP `402` quota errors (zero false positives on third-party relays), preserves the user's message, and offers **Top up**, **Resend** (cleanly folding empty failed attempts with serialized concurrency guards), and **Switch model** actions.
- **Release & Governance Tooling**: Added `scripts/bump-version.mjs` (`pnpm run bump-version` / `--check` with automated tests) to keep all 18 release version references synchronized, added community governance files (`CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, Issue/PR templates), and wired `verify-docs-truth` into CI.

### Changed

- **Star Atlas Cold-Start Speedup (~89%)**: Queued core WebGL2 shader links concurrently and unified procedural 3D noise lookups into a shared texture, cutting cold-start Star Atlas first-paint submission latency from `2,162 ms` to `234 ms` (median on Windows/ANGLE D3D11) while lowering close-up star and Black Hole GPU frame times.

### Fixed

- **Star Atlas Floating Windows & `/btw` Blank Transcripts**: Fixed missing chat messages inside non-primary Star Atlas single-chat floating windows and embedded `/btw` panes under DSH `0.3.0` by retaining `facets: { conversation: true }` and releasing stale session references across client rebinds.
- **Archived Preview & Atlas Bridge Message Filtering**: Unified non-human `user/message` source filtering (`user-message-source.ts`) so injected internal context (`skill-catalog`, `time-context`, `apsis:memory-recall-redacted`, etc.) no longer appears as user messages while preserving identical user-typed text and legacy sourceless records.
- **Artifact Canvas `<base` Sanitization Bug**: Switched HTML/SVG navigation-tag removal in `sandbox-builder.ts` to AST offset slicing via `parse5`, preventing JavaScript `<base` comparisons (such as `j<base-1.2*u`) from blanking interactive artifacts while keeping strict CSP and `<base>` / `<meta http-equiv="refresh">` guards intact.
- **Runtime Version Parity & Windows Single-Instance GPU Cache**: Wired `@apsis-ai/core-infra` snapshot/feedback runtime versions and `@apsis-ai/web-providers` User-Agent directly to package manifests so they never drift behind the desktop version; exited duplicate Windows secondary launches immediately via `app.exit(0)` after waking the primary instance to avoid Chromium GPU disk-cache contention logs.

## [0.1.0] - 2026-12-27

First public release of **Apsis (星回)**.

### Added

- **Plaintext-First Long-Term Memory & Narrative Journal**: Markdown source of truth (`$DSH_HOME/memory/`) with externalized worker-thread SQLite FTS5 + local multilingual ONNX hybrid recall (`huggingface.co` / `hf-mirror.com` automatic failover and `<5ms` FTS5 fallback), 30-minute idle background Dreaming consolidation, two-step forgetting tombstones, and chronological daily journals.
- **Independent Partners & Multi-Partner Lounge**: Immutable `agentId` partner profiles (managed `SOUL.md` with version history or external Markdown files), user identities, idle-memory recovery, and multi-partner Lounge rooms with strict cross-agent private memory isolation.
- **Custom Rain-Night UI Shell & 3D Star Atlas**: Scheme B root-slot takeover UI (`@apsis-ai/ui-shell`) with 10 dark themes, adaptive high-refresh rain-night window, 3D Star Atlas global session view, `/btw` zero-KV-cache-break side questions, prompt editing with turn branching, large media streaming playback, and reversible one-click escape back to the native DSH interface (`/ui-mode`).
- **Extensible Local Agent Workflows**: Session-locked `apsis-chat`, `apsis-task`, and `apsis-creator` modes; multi-provider LLM adapter (`@apsis-ai/llm-pi`) + DeepSeek account login; unified `apsis-auto` web search grounding; visual MCP server & isolated `${credential:REF}` management; zero-config PATH Auto LSP; Agent Team & pre-wired ACP subagent support; background automation triggers; standalone CDP browser tool with human handoff; Artifact Canvas; and transparent `/feedback`.
- **Self-Contained Desktop Installers & Dual-Source Updates**: Zero-dependency Windows (NSIS), macOS (arm64 + x64 DMG/ZIP), and Linux (`AppImage`) installers bundling Electron's embedded Node.js runtime and private `pnpm`, with unified dual-source auto-updates (China R2 mirror + GitHub Releases) and dual SHA-512 verification.
- **Bilingual Website, Docs & LLM Index**: Official website and Simplified Chinese / English documentation at `https://apsis.dangolab.com` with Pagefind offline search and `/llms.txt` / `/llms-full.txt`.
