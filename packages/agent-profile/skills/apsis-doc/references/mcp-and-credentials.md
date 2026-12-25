# MCP Servers & Credential Templates in Apsis

Apsis mounts `@deepseek-ai/dsh-mcp-manager` at the Host root as `id: mcp-manager` (with `inject: [credentials]`). User-configured MCP servers live in `$DSH_HOME/profiles/apsis/cordis.patch.yml`.

Because `@deepseek-ai/dsh-hmr` watches `$DSH_HOME/profiles/apsis/cordis.patch.yml`, any valid edit reconciles the live MCP fleet automatically and syncs immediately to **Settings → MCP Servers** — **no Host restart and no GUI automation required**.

---

## 1. Exact `id: mcp-manager` Schema

Each key under `servers` is the server's local namespace (`serverName`). Its exposed model-facing tools are named `mcp__<serverName>__<rawName>`.

```yaml
- id: mcp-manager
  config:
    servers:
      my-stdio-mcp:
        transport: stdio
        command: npx
        args: ['-y', '@example/mcp-server']
        env:
          API_TOKEN: '${credential:MY_SERVICE_TOKEN}'
        cwd: ''
        enabled: true
        startupTimeoutMs: 30000
        toolCallTimeoutMs: 60000
        closeTimeoutMs: 5000
        reconnect:
          enabled: true
          initialDelayMs: 500
          maxDelayMs: 30000
          maxAttempts: 10

      my-remote-mcp:
        transport: streamable-http
        url: https://mcp.example.com/mcp
        headers:
          Authorization: 'Bearer ${credential:MY_REMOTE_MCP_TOKEN}'
        toolLoading: eager
        enabled: true

      my-native-oauth-mcp:
        transport: streamable-http
        url: https://oauth-mcp.example.com/mcp
        oauth:
          credentialKey: mcp-client/my-native-oauth-mcp
          scope: read:all
          requestTimeoutMs: 10000
          authorizationTimeoutMs: 600000
        toolLoading: on-demand
        enabled: true
```

| Field | Scope | Default | Notes |
|---|---|---|---|
| `transport` | Required | — | `'stdio'` or `'streamable-http'`. |
| `command` | `stdio` only | Required | Executable path or `PATH` command (launched without a shell). |
| `args` | `stdio` only | `[]` | Argument string array passed directly to `command`. |
| `env` | `stdio` only | `{}` | Extra environment variables merged over the credential-scrubbed parent env (`KEY`/`PASSWORD`/`SECRET`/`TOKEN` and `DSH_*` are scrubbed from ambient env first). |
| `cwd` | `stdio` only | `''` | Optional working directory for the child process. |
| `url` | `streamable-http` only | Required | `http://` or `https://` endpoint URL (supports `${credential:REF}` templates). |
| `headers` | `streamable-http` only | `{}` | Static HTTP request headers (values support `${credential:REF}` templates). Cannot set a static `Authorization` header when `oauth` is configured. |
| `oauth` | `streamable-http` only | — | Native DSH `0.3.0-rc.5` OAuth 2.1 config object: `{ credentialKey: string, clientId?: string, scope?: string, requestTimeoutMs?: number, authorizationTimeoutMs?: number }`. Mutually exclusive with a static `Authorization` header. |
| `toolLoading` | Shared | `'eager'` | `'eager'` registers tools into every turn's tool list immediately; `'on-demand'` defers loading the server's tools until an agent explicitly requests them. |
| `enabled` | Shared | `true` | Setting `false` unmounts the live instance while keeping the entry configured and probeable. |
| `startupTimeoutMs` | Shared | `30000` | Positive integer `<= 2147483647` (ms) covering template resolution, connection, and initial tool sync. |
| `toolCallTimeoutMs` | Shared | `60000` (client default) | Optional per-tool-call timeout override (ms), positive integer `<= 2147483647`. |
| `closeTimeoutMs` | Shared | `5000` (client default) | Optional transport closure / cleanup budget (ms), positive integer `<= 2147483647`. |
| `reconnect` | Shared | `{ enabled: true, initialDelayMs: 500, maxDelayMs: 30000, maxAttempts: 10 }` | Bounded exponential backoff policy (`initialDelayMs <= maxDelayMs`, positive integer `maxAttempts >= 1`). |

---

## 2. Validation Rules (Enforced by `dsh-mcp-manager` & `apsis-config-helper.mjs`)

- **Server Name & Key Safety**: must match `/^[A-Za-z0-9_-]{1,32}$/`. Forbidden keys (`__proto__` and `__jsExpr` — which Cordis Loader evaluates as executable JS) are strictly rejected across server names, `env`, `headers`, and nested objects (matching Settings → MCP Servers and `dsh-mcp-manager`).
- **Mutually Exclusive Transport & Auth Fields**:
  - `transport: stdio` requires a non-empty `command` and **forbids** `url`, `headers`, and `oauth`.
  - `transport: streamable-http` requires a non-empty `url` and **forbids** `command`, `args`, `env`, and `cwd`.
  - `oauth` (when set on `streamable-http`) requires a non-empty `credentialKey` (no whitespace) and **forbids** combining with a static `Authorization` header (case-insensitive).
- **Tool Loading Mode**:
  - `toolLoading` must be `'eager'` or `'on-demand'` (default `'eager'`).
- **Template Syntax (`${credential:REF}`)**:
  - Allowed in `command`, `args`, `env` values, `cwd`, `url`, and `headers` values.
  - `REF` must match `/^[A-Za-z_][A-Za-z0-9_]*$/`.
  - Any malformed `${...}` occurrence (e.g. `${API_KEY}`, `${credential:bad-name}`, `${credential:123}`) or unclosed `${credential:` sequence is rejected fail-loud at write time.
- **Endpoint URL Validation (`streamable-http`)**:
  - Must use `http:` or `https:` (or be a standalone `${credential:REF}` / leading `${credential:BASE}/mcp` / port `https://mcp.example.com:${credential:PORT}/mcp` template). Non-HTTP schemes (`file:`, `ftp:`, `javascript:`) are rejected.
- **Timeout Bounds**:
  - `startupTimeoutMs`, `toolCallTimeoutMs`, and `closeTimeoutMs` must be positive integers `<= 2147483647` (`MAX_TIMER_DELAY_MS`).

---

## 3. Credential Safety & `waiting-credentials` Lifecycle

1. **Never write plaintext secrets into `cordis.patch.yml`**:
   - Store references using `${credential:REF}` (for example `Authorization: 'Bearer ${credential:MY_REMOTE_MCP_TOKEN}'` or `API_KEY: '${credential:MY_SERVICE_KEY}'`).
   - `apsis-config-helper.mjs` automatically warns if an `env` or `header` value looks like a plaintext bearer token or API key, and redacts raw non-template auth values in `mcp list`.
2. **How the user saves the secret**:
   - After adding the server entry, guide the user to open **Settings → MCP Servers** in Apsis, locate the referenced credential badge (`MY_REMOTE_MCP_TOKEN`), and save the secret value (stored in `$DSH_HOME/.credentials.yaml`, never injected globally into child process environments).
3. **`waiting-credentials` & automatic retry**:
   - When a referenced credential is not configured yet, `dsh-mcp-client` does **not** crash-loop or exhaust its reconnect budget; it enters `state: 'waiting-credentials'` and listens for `credentials/reference-updated`.
   - As soon as the user saves (or later rotates) the credential in Settings, the server automatically resolves the template, connects, and syncs its tools.
   - All error diagnostics and tool failure messages automatically redact resolved secret values to `[redacted]`.

---

## 4. Remote OAuth 2.1 MCP Servers (Native `streamable-http` & `mcp-remote` Fallback)

Starting in DSH `0.3.0-rc.5`, `dsh-mcp-client` and `dsh-mcp-manager` natively support **OAuth 2.1 browser authorization** on `streamable-http` servers (managed alongside `dsh-mcp-account` in Settings / Connectors, with authorization attempts, token refresh, sign-out, and retry handled on the Host). Native OAuth cannot be combined with a static `Authorization` header on the same server entry.

When a remote MCP endpoint requires a custom `mcp-remote` CLI bridge or cannot use the built-in OAuth flow directly, the `stdio` `mcp-remote` bridge remains available as a fallback:

1. Configure it as a **`stdio` server** backed by `mcp-remote` with a generous startup timeout (`--startup-timeout-ms 60000` is recommended because first-run `npx` cold start plus interactive browser sign-in frequently exceeds the default `30000` ms):
   - `command: npx`
   - `args: ['-y', 'mcp-remote', 'https://mcp.example.com/mcp']`
   - `startupTimeoutMs: 60000`
   - (Alternatively, resolve a local `node` executable + pre-installed `mcp-remote` CLI entrypoint path to eliminate `npx` cold-start overhead.)
2. On first connection, `mcp-remote` opens the browser for OAuth 2.1 authorization and stores refresh tokens under `~/.mcp-auth`, handling token refresh transparently across restarts.
3. Use `scripts/apsis-config-helper.mjs mcp upsert-oauth-bridge --startup-timeout-ms 60000` (example below) to write this entry cleanly.
4. **Switching from `mcp-remote` to Native OAuth**: Keep the exact same `serverName` and replace the entry with a `streamable-http` configuration (`mcp upsert --replace --transport streamable-http --url <https-url> ...`, without a static `Authorization` header) so every exposed tool retains its `mcp__<serverName>__*` prefix without breaking existing prompts or workflows.

---

## 5. Three-Step Live Online Verification (`mcp list` Is Static-Only)

> **Important**: `node "$HELPER" --json mcp list` reads `$DSH_HOME/profiles/apsis/cordis.patch.yml` only. It proves a server is **statically configured**, **not** that the server process is running, authenticated, or exposing tools.

Always verify a newly added or edited MCP server across three steps:

1. **Static config & schema check**: run `node "$HELPER" --json validate` and `node "$HELPER" --json mcp list` to verify the YAML AST, transport fields, and `${credential:REF}` syntax.
2. **Live runtime connection & probe check**:
   - In **Settings → MCP Servers** (`设置 → MCP`), confirm the server card transitions to **`Connected`** (showing its discovered tool count rather than `waiting-credentials`, `reconnecting`, or `failed`), or click **Test / Probe** to run a live handshake.
   - In `apsis-task` or `apsis-creator`, you can also inspect live server states via `cordis_inspect` querying `mcpManager`.
3. **End-to-end tool call check**: start a fresh session (or refresh the tool catalog if the server just came online) and execute one lightweight read-only `mcp__<serverName>__*` tool call to verify real end-to-end availability.

---

## 6. `mcp-manager` vs. Static `dsh-mcp-client` Bundles

| Mechanism | Visibility in Settings → MCP Servers | Hot-Reload | When to Choose |
|---|---|---|---|
| `id: mcp-manager` in `$DSH_HOME/profiles/apsis/cordis.patch.yml` (via `apsis-config-helper.mjs`) | **Yes** — full status stream, probe, restart, enable/disable toggle, and `${credential:REF}` management | **Yes** (via `dsh-hmr`) | **Default choice** for user-added global MCP servers (`stdio`, `streamable-http`, `mcp-remote` OAuth bridges). |
| Static `@deepseek-ai/dsh-mcp-client` row inside a local bundle (`plugin_manager`) | **No** — not listed or governed by Settings → MCP Servers (only surfaces as a `serverName` collision if reused) | Via `plugin_manager` | Only when an MCP server must be scoped exclusively to a **single custom agent preset** rather than the whole Host. |

---

## 7. Safe CLI Recipes (`scripts/apsis-config-helper.mjs`)

Inside an Apsis session, `$DSH_HOME` is already set to the active isolated profile — **omit `--home`** in normal commands so you always target the running profile. Pass `--home <path>` **only** for intentional cross-profile administration outside an Apsis session (and never `~/.dsh`, which the helper refuses fail-closed).

- Updates merge only explicitly supplied flags into the existing AST node (preserving `enabled`, `toolLoading`, `oauth`, `reconnect`, timeouts, untouched `env`/`headers`, and comments). Pass `--replace` to overwrite an entire server entry (required when switching `transport`; compatible existing `toolLoading` and `oauth` are preserved unless explicitly replaced or cleared via `--clear-oauth`), or `--clear-env` / `--clear-header` / `--clear-oauth` to clear existing sections.
- Pass `--dry-run` for a redacted, target-only preview with zero disk writes (unrelated servers and secrets are never printed), and `--json` for structured output.
- To pass a literal argument value that matches a helper option (for example `--dry-run`), use inline syntax: `--arg=--dry-run`.

Let `HELPER` be `<apsis-doc-skill-dir>/scripts/apsis-config-helper.mjs`:

```bash
# 1. Validate existing cordis.patch.yml
node "$HELPER" --json validate

# 2. List statically configured MCP servers (static config only — does not probe live runtime status; secrets are redacted)
node "$HELPER" --json mcp list

# 3. Add/update a stdio MCP server with a credential reference (preserves sibling servers & comments)
node "$HELPER" --json mcp upsert \
  --name my-stdio-mcp \
  --transport stdio \
  --command npx \
  --arg -y \
  --arg @example/mcp-server \
  --env 'SERVICE_API_KEY=${credential:MY_SERVICE_KEY}' \
  --startup-timeout-ms 30000

# 4. Add/update a static-header streamable-http MCP server
node "$HELPER" --json mcp upsert \
  --name my-remote-mcp \
  --transport streamable-http \
  --url https://mcp.example.com/mcp \
  --header 'Authorization=Bearer ${credential:MY_REMOTE_MCP_TOKEN}'

# 5. Add/update a native OAuth 2.1 streamable-http MCP server with on-demand tool loading
node "$HELPER" --json mcp upsert \
  --name my-native-oauth-mcp \
  --transport streamable-http \
  --url https://oauth-mcp.example.com/mcp \
  --oauth-credential-key mcp-client/my-native-oauth-mcp \
  --oauth-scope read:all \
  --tool-loading on-demand

# 6. Add/update a remote OAuth 2.1 MCP server via mcp-remote bridge (60s startup budget for first browser sign-in)
node "$HELPER" --json mcp upsert-oauth-bridge \
  --name my-oauth-mcp \
  --url https://oauth-mcp.example.com/mcp \
  --startup-timeout-ms 60000

# 7. Remove a single server without touching siblings or unrelated rows
node "$HELPER" --json mcp remove --name my-remote-mcp
```
