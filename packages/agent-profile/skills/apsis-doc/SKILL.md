---
name: apsis-doc
description: Use whenever a task asks about Apsis (星回) architecture, @apsis-ai/* runtime services, Agent profiles, external Markdown personas, long-term memory layout, memory-trace.jsonl diagnostics, local memory health audits or index rebuilds, Chat/Task/Creator session modes, or when the user asks to configure or troubleshoot MCP servers (stdio, streamable-http, remote OAuth via mcp-remote, ${credential:REF}), external coding subagents (Codex, Claude Code, ACP, subagent model allowlist), auto-detected LSP code intelligence, or custom presets and local bundles. Loading this skill grants no permission to mutate files unless requested by the user.
---

# Apsis Customization, Configuration & Architecture Guide

Use this skill alongside `dsh-doc` whenever answering questions about **Apsis**, troubleshooting runtime capabilities, or helping the user configure MCP servers, external coding subagents, LSP servers, Agent profiles, or custom session presets.

Everything in this skill — including the YAML AST helper script `scripts/apsis-config-helper.mjs` — runs **on demand** so idle chat sessions pay zero extra tool-schema tokens.

In a packaged desktop session, if the reported skill path contains an `app.asar` directory segment, use the sibling `app.asar.unpacked` segment for the helper's physical path. Both system Node and the bundled interpreter can run that copy.

## Golden Safety Rules for Conversational Customization

1. **Inspect Live Runtime First (Match Active Session Mode)**:
   - Both `apsis-creator` (Creator Mode) and `apsis-task` (Task Mode) mount `tool-cordis`, exposing the unified **`cordis_inspect`** tool (omit `query` to list active providers such as `apsisCoreInfra`, `apsisMemory`, `apsisAgentProfile`, `apsisWebProviders`, `apsisGroupChat`, `ApsisLspAuto`, `mcpManager`, `agentPresets`, `web`, and `tools`; pass `query` to inspect live state, Config schemas, and active preset rows instead of guessing or scanning `node_modules`).
   - Also verify static profile overrides with `scripts/apsis-config-helper.mjs`, check live status cards in **Settings → System** (Auto LSP) or **Settings → MCP Servers** (or **Workshop → Automations** for background triggers), and confirm end-to-end availability with a lightweight real tool call (`mcp list` alone reflects static config only).
2. **Choose the Right Mutation Mechanism (Custom Bundles vs. Managed Profile Settings vs. Native UI Settings)**:
   - **Never raw-edit core `@apsis-ai/bundle-app` files or naively overwrite `$DSH_HOME/profiles/apsis/cordis.patch.yml`**. In Cordis YAML patches, `- id: <rowId>` replaces that row's **entire** `config` object (never a partial merge), and naive overwrites destroy comments, sibling rows, and `!!js` expressions.
   - **Custom mode presets & local plugins**: author as isolated local bundles inside `$DSH_HOME/profiles/apsis/custom-bundles/<bundle-id>/` and install/enable them via `plugin_manager` (`action: install_bundle`). See `references/custom-presets-and-bundles.md`.
   - **Managed profile settings** (`mcp-manager`, `apsis-lsp-auto`, and user-added `dsh-subagent-acp` pairs): live in `$DSH_HOME/profiles/apsis/cordis.patch.yml` and MUST be updated via safe YAML AST merge using `scripts/apsis-config-helper.mjs` (which acquires the shared `<profileDir>/package.json.lock` writer lock, preserves comments, unrelated rows, and `!!js` scalar tags, creates an atomic `.bak` backup, and writes atomically).
   - **Subagent model-selection allowlist** (`subagent-model-selection-settings`): configure directly through the native UI at **Workshop → Plugins → Subagents** (`工坊 → 插件 → 子智能体`) rather than `apsis-config-helper.mjs`.
3. **Rely on Automatic Hot-Reload — Never Drive GUI Automation**:
   - `@deepseek-ai/dsh-hmr` watches `$DSH_HOME/profiles/apsis/cordis.patch.yml` and hot-reloads changes automatically (including `mcp-manager` updates syncing live to **Settings → MCP Servers**, `apsis-lsp-auto` toggles, and `dsh-subagent-acp` entries).
   - **Never** use browser automation, desktop UI scripting, screenshots, or synthetic mouse clicks to configure Apsis settings when the helper script or `plugin_manager` can apply the change directly.
4. **Back Up Custom Bundles Safely Before Risky Edits**:
   - Before modifying an existing bundle directory under `$DSH_HOME/profiles/apsis/custom-bundles/<bundle-id>/`, keep a clean copy outside the bundle directory (or commit changes in Git) so you can restore files cleanly if a change breaks activation.
   - Use `plugin_manager` to manage bundle lifecycle (`install_bundle` for initial registration; `set_bundle` with `enabled: false` to disable; `remove_bundle` to uninstall). Note that re-running `install_bundle` on an already-registered bundle returns `already-installed` — update files in place and reload, or remove before reinstalling.
5. **Never Touch Upstream `~/.dsh` (Strict `$DSH_HOME` Isolation)**:
   - Apsis isolates `$DSH_HOME` by default (`~/.apsis-dev` in dev, `~/.apsis` in production). **Never** read from or write to `~/.dsh`.
   - Inside an Apsis session, `$DSH_HOME` is already set automatically — omit `--home` when running `scripts/apsis-config-helper.mjs` so you target the active profile. Pass `--home <dir>` only for intentional cross-profile administration outside an Apsis session; the script fails closed if the target or any ancestor/symlink resolves to or inside `~/.dsh`.
6. **Respect Session-Start Preset Locking & Never Commit Plaintext Secrets**:
   - Session presets (`apsis-chat`, `apsis-task`, `apsis-creator`, `custom-*`) lock once the first turn begins to preserve 100% Prefix KV Cache and Anthropic signed `thinking` blocks. Remind the user to open a new session after installing or updating a preset bundle.
   - Never write plaintext API keys or bearer tokens into `cordis.patch.yml`; use `${credential:REF}` for MCP servers and guide the user to store the secret in **Settings → MCP Servers**.

## Reference Documents & Helper Script in This Skill

Resolve paths relative to this skill's base directory reported by the `skill` tool:

| Topic | File |
|---|---|
| `@apsis-ai/*` package topology, Cordis services, presets, and `$DSH_HOME` storage layout | `references/architecture-and-services.md` |
| Local plaintext memory layout, external `index.sqlite` cache, `memory-trace.jsonl` schema, and Task-mode health audit / rebuild runbook | `references/memory-diagnostics.md` |
| Configuring MCP servers (`stdio`, `streamable-http`, remote OAuth via `mcp-remote`) and `${credential:REF}` templates | `references/mcp-and-credentials.md` |
| Built-in subagents, Codex / Claude Code experimental subagents, generic ACP subagents, and auto-detected PATH LSP | `references/subagents-and-lsp.md` |
| Step-by-step recipe to create, install, verify, and roll back custom mode presets & local bundles | `references/custom-presets-and-bundles.md` |
| Safe YAML AST CLI (`validate`, `mcp`, `acp`, `lsp`) with `.bak` backup, `--dry-run`, `--json`, and `~/.dsh` guard | `scripts/apsis-config-helper.mjs` |
