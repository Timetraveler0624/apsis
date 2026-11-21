# Authoring, Installing & Rolling Back Custom Mode Presets in Apsis

When the user asks in natural language to create or tweak a custom session mode (for example, *"Create a Literature Review mode with web search, PDF reading, and file read-only access, no shell commands"*), follow this exact workflow:

## Step 1: Inspect Existing Presets & Available Plugins

1. Load `dsh-doc` (`references/compositions.md` and `references/packages.md`) if you need exact upstream `@deepseek-ai/dsh-*` plugin options.
2. Call `cordis_inspect_list` / `cordis_inspect_query` (when in `apsis-creator`) to verify plugin `Config` schemas before writing YAML.

## Step 2: Snapshot Before Editing an Existing Custom Bundle

Choose a clean kebab-case `bundleId` such as `custom-lit-review`.
Target directory: `$DSH_HOME/profiles/apsis/custom-bundles/<bundleId>/`.

If that directory already exists, make sure a registered backup is recorded BEFORE overwriting any file. Backups MUST go through `apsisAgentProfile.createCustomBundleBackup('<bundleId>', 'Before updating preset')` or the user's authenticated Apsis UI / `POST /api/apsis/agents/actions` (`{ "action": "backup_custom_bundle", "bundleId": "<bundleId>" }`) so the entry is indexed in `$DSH_HOME/profiles/apsis/.custom-bundle-backups/index.json` (manual directory copies are NOT tracked in `index.json` and cannot be restored by `rollback_custom_bundle`). Note that `/api/apsis/agents/actions` requires Host authentication, so the AI cannot call it directly without user credentials—remind the user to snapshot in the UI first if needed.

## Step 3: Write the Minimal Two-File Bundle

### 1. `<bundleDir>/package.json`

```json
{
  "name": "@local/apsis-custom-lit-review",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "dsh": {
    "bundle": {
      "patch": "./cordis.patch.yml"
    }
  }
}
```

### 2. `<bundleDir>/cordis.patch.yml`

Always declare a standalone `- insert:` preset with a `custom-*` `id` rather than mutating `preset-apsis-chat` or `preset-apsis-task`:

```yaml
- insert:
    - id: preset-custom-lit-review
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: custom-lit-review
        name: Literature Review / 文献精读模式
        description: Web search, webpage fetch, and read-only workspace inspection without shell or file writes.
        order: 10
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: You are a helpful AI assistant powered by the {{model}} model.
          - id: time-context
            name: '@deepseek-ai/dsh-time-context'
          - id: tool-fs
            name: '@deepseek-ai/dsh-tool-fs'
            config:
              read: true
              readImage: true
              write: false
              edit: false
              applyPatch: false
          - id: tool-fs-search
            name: '@deepseek-ai/dsh-tool-fs-search'
          - id: compaction
            name: cordis:group
            group: true
            isolate:
              compaction: true
            config:
              - id: compaction-basic
                name: '@deepseek-ai/dsh-compaction-basic'
              - id: command-compact
                name: '@deepseek-ai/dsh-command-compact'
          - id: tool-ask-user
            name: '@deepseek-ai/dsh-tool-ask-user'
          - id: tool-web
            name: '@deepseek-ai/dsh-tool-web'
            config:
              fetch: true
              searchTimeoutMs: 60000
          - id: present
            name: '@deepseek-ai/dsh-tool-present'
```

> Note: When `persona.config.prefix` starts with `You are a helpful AI assistant`, `@apsis-ai/agent-profile` automatically replaces that generic line with the bound Agent's own `SOUL.md` or linked external `.md` persona! If you write a custom domain-specific prefix, `@apsis-ai/agent-profile` preserves both the Agent's persona and your custom instructions.

## Step 4: Install & Verify via `plugin_manager`

1. Call `plugin_manager` with `action: "install_bundle"` and `target` set to the absolute `<bundleDir>` path (requires user approval unless Full Access is active).
2. Call `plugin_manager` `list_plugins` to confirm `preset-custom-lit-review` activated cleanly with no `broken` diagnostics.
3. Tell the user they can now open a new session and select `custom-lit-review` (or run `/mode custom-lit-review` before sending the first message).

## Step 5: Rollback When Needed

If a custom bundle fails activation or the user wants to undo a customization:
1. Ask the user to restore the prior indexed snapshot (`rollback_custom_bundle` via the Apsis UI or authenticated `POST /api/apsis/agents/actions`) and re-run `plugin_manager` `install_bundle`, **or**
2. Disable or remove the bundle cleanly via `plugin_manager`:
   - Disable: `{ "action": "set_bundle", "target": "<bundle-package-name>", "enabled": false }`
   - Remove: `{ "action": "remove_bundle", "target": "<bundle-package-name>" }`
   Built-in presets (`apsis-chat`, `apsis-task`, `apsis-creator`) remain untouched at all times.
