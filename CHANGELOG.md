# Changelog / 更新日志

All notable changes to **Apsis (星回)** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- Upgrade 3D Star Atlas galaxy skybox, volumetric stars, and Black Hole rendering while cutting cold-start first-paint latency by ~89% (`2,162 ms → 234 ms` median): introduce a shared `256×256` RGBA8 procedural field (`atlasStellarField.ts`), render multi-scale tilted Milky Way dust lanes and temperature-tinted star clusters (zero extra per-frame sky cost), upgrade stars to boiling photospheric granulation, flare filaments, Eddington limb darkening, and soft chromospheric coronae, refine Black Hole relativistic Doppler beaming and sharp photon rings without increasing raymarch steps, queue core shader links concurrently, and shrink gzipped client JS by `124 B`.
- Fix 3D Star Atlas planet lighting, perspective volume, and label legibility: compute true 3D view-space lighting (revealing night-side coastline lights and crisp backlit atmospheric limbs during star transits, and dynamic accretion-disk lighting in the Black Hole archive), remove fixed `112/44 px` planet radius caps with smooth viewport-safe scaling, upgrade world-locked procedural terrain to `1024×512`, refine depth-first disk hit testing, and add subtle dark keylines to HUD labels over bright stars.
- Fix blank chat transcripts inside 3D Star Atlas floating windows and `/btw` embedded panes under DSH `0.3.0` by retaining the `conversation` facet (`facets: { conversation: true }`), and unify non-human `user/message` source filtering across archived previews and Atlas fallback bridges so injected context (`skill-catalog`, `time-context`, etc.) never renders as user messages.
- Upgrade 3D Star Atlas session planets with procedural coast-night-lights rendering: render crisp day/night terminators and atmospheric blue limbs at distance, progressively reveal terrain relief, clouds, and warm coastline city lights when zoomed in, and derive a stable longitude and axial tilt per session ID via offscreen progressive GPU baking (`+4.15 KiB` gzipped client JS, zero steady-state frame regression).
- Improve first-time onboarding: highlight DeepSeek Account one-click sign-in as the recommended path with a HARNESS sign-in notice, collapse API Key / local Ollama options by default (auto-expanding when account sign-in is unavailable), and add an inline "What's an API key?" docs link.
- Add dedicated DeepSeek official insufficient-balance recovery: bind guidance strictly to verified official DeepSeek routes and HTTP 402 quota errors (without falsely triggering on third-party relays), preserve the user's message, and provide Top up, Resend (folding empty failed attempts cleanly), and Switch model actions.
- Land confirmed first-time users in Chat mode after initial model setup with three click-to-prefill daily starter prompts (without altering returning users' saved mode or history).
- Fix Artifact Canvas HTML/SVG sanitization falsely stripping JavaScript `<base` comparisons (e.g. `j<base-1.2*u`) by switching navigation-tag removal to AST offset slicing with `parse5` while preserving strict CSP and `<base>` / `<meta http-equiv="refresh">` guards.
- Add community governance files (`CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, Issue/PR templates) and wire `verify-docs-truth` into CI.

## [0.1.0] - 2026-12-27

First public release of **Apsis (星回)**.

### Added

- **Plaintext-First Long-Term Memory & Narrative Journal**: Markdown source of truth (`$DSH_HOME/memory/`) with externalized worker-thread SQLite FTS5 + local multilingual ONNX hybrid recall (`huggingface.co` / `hf-mirror.com` automatic failover and `<5ms` FTS5 fallback), 30-minute idle background Dreaming consolidation, two-step forgetting tombstones, and chronological daily journals.
- **Independent Partners & Multi-Partner Lounge**: Immutable `agentId` partner profiles (managed `SOUL.md` with version history or external Markdown files), user identities, idle-memory recovery, and multi-partner Lounge rooms with strict cross-agent private memory isolation.
- **Custom Rain-Night UI Shell & 3D Star Atlas**: Scheme B root-slot takeover UI (`@apsis-ai/ui-shell`) with 10 dark themes, adaptive high-refresh rain-night window, 3D Star Atlas global session view, `/btw` zero-KV-cache-break side questions, prompt editing with turn branching, large media streaming playback, and reversible one-click escape back to the native DSH interface (`/ui-mode`).
- **Extensible Local Agent Workflows**: Session-locked `apsis-chat`, `apsis-task`, and `apsis-creator` modes; multi-provider LLM adapter (`@apsis-ai/llm-pi`) + DeepSeek account login; unified `apsis-auto` web search grounding; visual MCP server & isolated `${credential:REF}` management; zero-config PATH Auto LSP; Agent Team & pre-wired ACP subagent support; background automation triggers; standalone CDP browser tool with human handoff; Artifact Canvas; and transparent `/feedback`.
- **Self-Contained Desktop Installers & Dual-Source Updates**: Zero-dependency Windows (NSIS), macOS (arm64 + x64 DMG/ZIP), and Linux (`AppImage`) installers bundling Electron's embedded Node.js runtime and private `pnpm`, with unified dual-source auto-updates (China R2 mirror + GitHub Releases) and dual SHA-512 verification.
- **Bilingual Website, Docs & LLM Index**: Official website and Simplified Chinese / English documentation at `https://apsis.dangolab.com` with Pagefind offline search and `/llms.txt` / `/llms-full.txt`.
