---
name: apsis-doc
description: Use whenever a task asks about Apsis (星回) architecture, @apsis-ai/* runtime services, Agent profiles, external Markdown personas, long-term memory contracts, Chat/Task/Creator session modes, or when the user asks you to customize Apsis presets, tools, or local bundles conversationally. Loading this skill grants no permission to mutate files unless requested by the user.
---

# Apsis Customization & Architecture Guide

Use this skill alongside `dsh-doc` whenever answering questions about **Apsis** or helping the user customize modes, tool combinations, Agent profiles, or local plugins.

## Golden Safety Rules for Conversational Customization

1. **Inspect Live Runtime First**:
   - In `apsis-creator` (Creator Mode), call `cordis_inspect_list` and `cordis_inspect_query` to inspect exact mounted services (`apsisCoreInfra`, `apsisMemory`, `apsisAgentProfile`, `apsisWebProviders`, `apsisGroupChat`, `agentPresets`, `web`, `tools`), Config schemas, and active preset rows instead of guessing or scanning entire `node_modules`.
2. **Never Raw-Edit Core `@apsis-ai/bundle-app` Files or Active Profile `cordis.patch.yml` Directly**:
   - In Cordis YAML patches, `- id: <rowId>` replaces the **entire** `config` object (never a partial merge).
   - Always author user customizations as isolated local bundles inside `$DSH_HOME/profiles/apsis/custom-bundles/<bundle-id>/` and install/enable them via `plugin_manager` (`action: install_bundle`).
3. **Always Snapshot Before Mutating Custom Bundles**:
   - Backups must be registered in `$DSH_HOME/profiles/apsis/.custom-bundle-backups/index.json` so `rollback_custom_bundle` can discover and restore them (do **not** manually copy directories outside the index).
   - Note that `POST /api/apsis/agents/actions` (`{ "action": "backup_custom_bundle", "bundleId": "<bundle-id>" }`) requires Host authentication and cannot be called unauthenticated by the model directly; ask the user to trigger a backup in the Apsis UI / via an authenticated request (or invoke `apsisAgentProfile.createCustomBundleBackup` from trusted host code) before overwriting an existing custom bundle.
4. **Never Touch Upstream `~/.dsh`**:
   - Apsis strictly isolates `$DSH_HOME` (default `~/.apsis-dev` in dev, dedicated app profile in production). Never read from or write to `~/.dsh`.
5. **Respect Session-Start Preset Locking**:
   - Session presets (`apsis-chat`, `apsis-task`, `apsis-creator`, `custom-*`) lock once the first turn begins to preserve 100% Prefix KV Cache and Anthropic signed `thinking` blocks. After installing or updating a preset bundle, remind the user to open a new session to use the updated preset.

## Reference Documents in This Skill

Read the reference files below (resolved relative to this skill's base directory reported by the `skill` tool) as needed:

| Topic | File |
|---|---|
| `@apsis-ai/*` package topology, Cordis services, HTTP/SSE bus (`/api/apsis/stream`), and storage layout | `references/architecture-and-services.md` |
| Step-by-step recipe to create, install, verify, and roll back custom mode presets & local bundles | `references/custom-presets-and-bundles.md` |
