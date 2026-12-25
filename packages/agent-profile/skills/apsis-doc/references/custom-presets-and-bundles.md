# Authoring, Installing & Rolling Back Custom Mode Presets in Apsis

When the user asks in natural language to create or tweak a custom session mode (for example, *"Create a Literature Review mode with web search, PDF reading, and file read-only access, no shell commands"*), follow this exact workflow:

## Step 1: Inspect Existing Presets & Available Plugins

1. Load `dsh-doc` (`references/compositions.md` and `references/packages.md`) if you need exact upstream `@deepseek-ai/dsh-*` plugin options.
2. Call `cordis_inspect` (omit `query` to list providers; pass `query` to inspect live state and Config schemas) before writing YAML.

## Step 2: Prepare & Back Up Before Editing an Existing Custom Bundle

Choose a clean kebab-case `bundleId` such as `custom-lit-review`.
Target directory: `$DSH_HOME/profiles/apsis/custom-bundles/<bundleId>/`.

If that directory already exists, save a backup copy outside the bundle directory (or commit the directory to Git) before overwriting any files so you can cleanly revert if needed.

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

> Note: `@apsis-ai/agent-profile` automatically replaces `persona.config.prefix` with the bound Agent's own `SOUL.md` or linked external `.md` persona **only** when `prefix` is an **exact match** for the built-in boilerplate string (for example `You are a helpful AI assistant powered by the {{model}} model.` or `You are a helpful AI assistant.`, after trimming whitespace) — arbitrary strings that merely start with `You are a helpful AI assistant` are NOT replaced. If you write a custom domain-specific prefix, `@apsis-ai/agent-profile` preserves both the Agent's persona and your custom instructions.

## Step 4: Install & Verify via `plugin_manager`

1. For a brand-new bundle, call `plugin_manager` with `action: "install_bundle"` and `target` set to the absolute `<bundleDir>` path (requires user approval unless Full Access is active).
   - If the bundle package is **already registered**, `install_bundle` returns `already-installed`; update the files in place and let HMR / Host reload pick them up, or run `remove_bundle` first when switching bundle versions/names.
2. Call `plugin_manager` `list_plugins` to confirm `preset-custom-lit-review` activated cleanly with no `broken` diagnostics.
3. Tell the user they can now open a new session and select `custom-lit-review` (or run `/mode custom-lit-review` before sending the first message).

## Step 5: Rollback, Disable or Remove When Needed

If a custom bundle fails activation or the user wants to undo a customization:
1. **Restore previous files in place**: copy back your prior backup/Git revision into `$DSH_HOME/profiles/apsis/custom-bundles/<bundleId>/` and reload the Host (if the bundle is still registered, you do not need to re-run `install_bundle`), **or**
2. **Disable or remove cleanly via `plugin_manager`**:
   - Disable: `{ "action": "set_bundle", "target": "<bundle-package-name>", "enabled": false }`
   - Remove: `{ "action": "remove_bundle", "target": "<bundle-package-name>" }`
   Built-in presets (`apsis-chat`, `apsis-task`, `apsis-creator`) remain untouched at all times.
