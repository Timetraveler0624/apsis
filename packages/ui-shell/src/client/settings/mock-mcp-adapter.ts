import type { HostObservable } from '../chat/apsis-stores.js'
import type { MockSettingsScenario } from './types.js'
import {
  extractMcpCredentialRefsFromDraft,
  MCP_CREDENTIAL_REF_PATTERN,
  MCP_DEFAULT_RECONNECT,
  MCP_DEFAULT_STARTUP_TIMEOUT_MS,
  McpRemoteError,
  normalizeAndValidateMcpDraft,
  sanitizeMcpDiagnosticText,
  type SettingsMcpCredentialStatus,
  type SettingsMcpProbeResult,
  type SettingsMcpReconnectConfig,
  type SettingsMcpSectionAdapter,
  type SettingsMcpServerConfig,
  type SettingsMcpServerDraft,
  type SettingsMcpServerRow,
  type SettingsMcpState,
  type SettingsMcpTransport,
} from './mcp-adapter.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function defineOwn<V>(target: Record<string, V>, key: string, value: V): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

function createNullProtoRecord<V>(): Record<string, V> {
  return Object.create(null) as Record<string, V>
}

interface ObservableBox<T> {
  readonly observable: HostObservable<T>
  get(): T
  set(next: T): void
  update(updater: (prev: T) => T): void
  clear(): void
}

function createBox<T>(initial: T): ObservableBox<T> {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    observable: {
      getSnapshot: () => value,
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    get: () => value,
    set(next) {
      if (Object.is(value, next)) return
      value = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
    update(updater) {
      const next = updater(value)
      if (Object.is(value, next)) return
      value = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
    clear() {
      listeners.clear()
    },
  }
}

function parseStringRecord(raw: unknown): Readonly<Record<string, string>> {
  const out = createNullProtoRecord<string>()
  if (!isRecord(raw)) return out
  for (const key of Object.keys(raw)) {
    const val = raw[key]
    if (typeof val === 'string') {
      defineOwn(out, key, val)
    } else if (typeof val === 'number' || typeof val === 'boolean') {
      defineOwn(out, key, String(val))
    }
  }
  return out
}

function parseServerConfig(raw: unknown): SettingsMcpServerConfig {
  const rec = isRecord(raw) ? raw : {}
  const transport: SettingsMcpTransport =
    rec.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
  const reconnectRaw = isRecord(rec.reconnect) ? rec.reconnect : {}
  const reconnect: SettingsMcpReconnectConfig = {
    enabled:
      typeof reconnectRaw.enabled === 'boolean'
        ? reconnectRaw.enabled
        : MCP_DEFAULT_RECONNECT.enabled,
    initialDelayMs:
      typeof reconnectRaw.initialDelayMs === 'number' && Number.isFinite(reconnectRaw.initialDelayMs)
        ? reconnectRaw.initialDelayMs
        : MCP_DEFAULT_RECONNECT.initialDelayMs,
    maxDelayMs:
      typeof reconnectRaw.maxDelayMs === 'number' && Number.isFinite(reconnectRaw.maxDelayMs)
        ? reconnectRaw.maxDelayMs
        : MCP_DEFAULT_RECONNECT.maxDelayMs,
    maxAttempts:
      typeof reconnectRaw.maxAttempts === 'number' && Number.isFinite(reconnectRaw.maxAttempts)
        ? reconnectRaw.maxAttempts
        : MCP_DEFAULT_RECONNECT.maxAttempts,
  }
  return {
    transport,
    command: typeof rec.command === 'string' ? rec.command : '',
    args: Array.isArray(rec.args) ? rec.args.map(item => String(item)) : [],
    env: parseStringRecord(rec.env),
    cwd: typeof rec.cwd === 'string' ? rec.cwd : '',
    url: typeof rec.url === 'string' ? rec.url : '',
    headers: parseStringRecord(rec.headers),
    enabled: typeof rec.enabled === 'boolean' ? rec.enabled : true,
    startupTimeoutMs:
      typeof rec.startupTimeoutMs === 'number' && Number.isFinite(rec.startupTimeoutMs)
        ? rec.startupTimeoutMs
        : MCP_DEFAULT_STARTUP_TIMEOUT_MS,
    ...(typeof rec.toolCallTimeoutMs === 'number' && Number.isFinite(rec.toolCallTimeoutMs)
      ? { toolCallTimeoutMs: rec.toolCallTimeoutMs }
      : {}),
    ...(typeof rec.closeTimeoutMs === 'number' && Number.isFinite(rec.closeTimeoutMs)
      ? { closeTimeoutMs: rec.closeTimeoutMs }
      : {}),
    reconnect,
  }
}

function sanitizeProbeResult(result: SettingsMcpProbeResult): SettingsMcpProbeResult {
  const sanitizedCleanup =
    result.cleanupError !== undefined
      ? sanitizeMcpDiagnosticText(result.cleanupError)
      : undefined
  if (result.ok) {
    const sanitizedServerInfo = result.serverInfo
      ? {
          name: sanitizeMcpDiagnosticText(result.serverInfo.name),
          version: sanitizeMcpDiagnosticText(result.serverInfo.version),
        }
      : undefined
    const sanitizedToolNames = result.toolNames.map(tool => sanitizeMcpDiagnosticText(tool))
    return {
      ...result,
      ...(sanitizedServerInfo ? { serverInfo: sanitizedServerInfo } : {}),
      toolNames: sanitizedToolNames,
      ...(sanitizedCleanup !== undefined ? { cleanupError: sanitizedCleanup } : {}),
    }
  }
  return {
    ...result,
    message: sanitizeMcpDiagnosticText(result.message),
    ...(sanitizedCleanup !== undefined ? { cleanupError: sanitizedCleanup } : {}),
  }
}

// ---------------------------------------------------------------------------
// Mock MCP Settings Adapter (Showcase / Testing only — excluded from prod entry)
// ---------------------------------------------------------------------------

export function createMockMcpSettingsAdapter(
  scenario: MockSettingsScenario = 'default',
): SettingsMcpSectionAdapter {
  let revision = 1
  let refreshSuccessSeq = scenario === 'default' ? 1 : 0
  const writingCredentialRefs = new Set<string>()
  const credentials = new Map<string, SettingsMcpCredentialStatus>([
    [
      'GITHUB_TOKEN',
      {
        ref: 'GITHUB_TOKEN',
        status: 'ready',
        configured: false,
        writable: true,
      },
    ],
  ])

  const buildCredRecord = (): Readonly<Record<string, SettingsMcpCredentialStatus>> => {
    const out = createNullProtoRecord<SettingsMcpCredentialStatus>()
    for (const [ref, status] of credentials.entries()) {
      defineOwn(out, ref, status)
    }
    return out
  }

  const initialServers: SettingsMcpServerRow[] =
    scenario === 'loading' || scenario === 'error'
      ? []
      : [
          {
            name: 'filesystem',
            source: 'user',
            configured: true,
            editable: true,
            removable: true,
            resettable: false,
            enabled: true,
            transport: 'stdio',
            config: {
              transport: 'stdio',
              command: 'npx',
              args: ['-y', '@modelcontextprotocol/server-filesystem', '/workspace'],
              env: createNullProtoRecord<string>(),
              cwd: '/workspace',
              url: '',
              headers: createNullProtoRecord<string>(),
              enabled: true,
              startupTimeoutMs: MCP_DEFAULT_STARTUP_TIMEOUT_MS,
              reconnect: MCP_DEFAULT_RECONNECT,
            },
            status: {
              state: 'connected',
              toolCount: 11,
              connectedAt: Date.now() - 120_000,
            },
            referencedCredentials: [],
            revision,
            probing: false,
            busy: false,
          },
          {
            name: 'github',
            source: 'user',
            configured: true,
            editable: true,
            removable: true,
            resettable: false,
            enabled: true,
            transport: 'streamable-http',
            config: {
              transport: 'streamable-http',
              command: '',
              args: [],
              env: createNullProtoRecord<string>(),
              cwd: '',
              url: 'https://api.githubcopilot.com/mcp/',
              headers: parseStringRecord({
                Authorization: 'Bearer ${credential:GITHUB_TOKEN}',
              }),
              enabled: true,
              startupTimeoutMs: MCP_DEFAULT_STARTUP_TIMEOUT_MS,
              reconnect: MCP_DEFAULT_RECONNECT,
            },
            status: {
              state: 'waiting-credentials',
              lastError: 'credential "GITHUB_TOKEN" is not configured',
            },
            referencedCredentials: ['GITHUB_TOKEN'],
            revision,
            probing: false,
            busy: false,
          },
          {
            name: 'builtin-docs',
            source: 'plugin',
            configured: true,
            editable: false,
            removable: false,
            resettable: false,
            enabled: true,
            status: {
              state: 'connected',
              toolCount: 3,
              connectedAt: Date.now() - 600_000,
            },
            referencedCredentials: [],
            probing: false,
            busy: false,
          },
        ]

  const stateBox = createBox<SettingsMcpState>({
    available: true,
    status: scenario === 'loading' ? 'loading' : scenario === 'error' ? 'error' : 'ready',
    writable: true,
    streamConnected: scenario !== 'error',
    streamStatus: scenario === 'error' ? 'ended' : 'connected',
    streamError: null,
    error: scenario === 'error' ? 'Failed to reach MCP manager service' : null,
    credentialError: null,
    revision,
    refreshSuccessSeq,
    busyCredentialRefs: [],
    servers: initialServers,
    credentials: buildCredRecord(),
  })

  const refresh = async (): Promise<void> => {
    refreshSuccessSeq += 1
    stateBox.update(prev => ({
      ...prev,
      status: 'ready',
      streamConnected: true,
      streamStatus: 'connected',
      streamError: null,
      error: null,
      refreshSuccessSeq,
      busyCredentialRefs: [...writingCredentialRefs],
      credentials: buildCredRecord(),
    }))
  }

  const saveServer = async (
    name: string,
    draft: SettingsMcpServerDraft,
    opts?: { readonly isNew?: boolean; readonly expectedRevision?: number },
  ): Promise<void> => {
    const clean = normalizeAndValidateMcpDraft(name, draft)
    const prev = stateBox.get()
    const existing = prev.servers.find(s => s.name === name)
    if (opts?.isNew && existing) {
      throw new Error(`Server "${name}" already exists`)
    }
    if (existing && !existing.editable) {
      throw new Error(`Server "${name}" is read-only and cannot be edited`)
    }
    const parsedConfig = parseServerConfig(clean)
    const refs = extractMcpCredentialRefsFromDraft(parsedConfig)
    for (const ref of refs) {
      if (!credentials.has(ref)) {
        credentials.set(ref, { ref, status: 'ready', configured: false, writable: true })
      }
    }
    const missingRef = refs.find(ref => !credentials.get(ref)?.configured)
    revision += 1
    const nextRow: SettingsMcpServerRow = {
      name,
      source: existing?.source === 'base' ? 'override' : (existing?.source ?? 'user'),
      configured: true,
      editable: true,
      removable: existing ? existing.removable : true,
      resettable: existing ? existing.source === 'base' || existing.resettable : false,
      enabled: parsedConfig.enabled,
      transport: parsedConfig.transport,
      config: parsedConfig,
      status: !parsedConfig.enabled
        ? { state: 'disabled' }
        : missingRef
          ? {
              state: 'waiting-credentials',
              lastError: `credential "${missingRef}" is not configured`,
            }
          : { state: 'connected', toolCount: 4, connectedAt: Date.now() },
      referencedCredentials: refs,
      revision,
      probing: false,
      busy: false,
    }
    const nextServers = existing
      ? prev.servers.map(s => (s.name === name ? nextRow : { ...s, revision }))
      : [...prev.servers.map(s => ({ ...s, revision })), nextRow]
    stateBox.set({
      ...prev,
      status: 'ready',
      error: null,
      revision,
      servers: nextServers,
      credentials: buildCredRecord(),
    })
  }

  const toggleServer = async (name: string, enabled: boolean): Promise<void> => {
    revision += 1
    stateBox.update(prev => ({
      ...prev,
      revision,
      servers: prev.servers.map(s => {
        if (s.name !== name || !s.config) return { ...s, revision }
        const { latestProbe: _dropped, ...rest } = s
        return {
          ...rest,
          enabled,
          config: { ...s.config, enabled },
          status: enabled
            ? { state: 'connected', toolCount: 4, connectedAt: Date.now() }
            : { state: 'disabled' },
          revision,
        }
      }),
    }))
  }

  const removeOrResetServer = async (
    name: string,
    expectedRevision?: number,
  ): Promise<void> => {
    const existing = stateBox.get().servers.find(s => s.name === name)
    if (existing && !existing.removable && !existing.resettable) {
      throw new Error(`Server "${name}" cannot be removed or reset`)
    }
    if (expectedRevision !== undefined && expectedRevision !== revision) {
      throw new McpRemoteError('Revision mismatch', 'settings/conflict', {
        refreshSucceeded: true,
        refreshedRevision: revision,
      })
    }
    revision += 1
    stateBox.update(prev => ({
      ...prev,
      revision,
      servers: prev.servers
        .filter(s => s.name !== name)
        .map(s => ({ ...s, revision })),
    }))
  }

  const restartServer = async (name: string): Promise<void> => {
    stateBox.update(prev => ({
      ...prev,
      servers: prev.servers.map(s =>
        s.name === name && s.enabled
          ? {
              ...s,
              status: { state: 'connected', toolCount: 6, connectedAt: Date.now() },
            }
          : s,
      ),
    }))
  }

  const probeServer = async (name: string): Promise<SettingsMcpProbeResult> => {
    const row = stateBox.get().servers.find(s => s.name === name)
    const missing = row?.referencedCredentials.find(ref => !credentials.get(ref)?.configured)
    const result: SettingsMcpProbeResult = sanitizeProbeResult(
      missing
        ? {
            ok: false,
            stage: 'connect',
            message: `credential "${missing}" is not configured`,
            durationMs: 18,
            closeConfirmed: true,
          }
        : {
            ok: true,
            serverInfo: { name, version: '1.0.0' },
            toolNames: ['read_file', 'list_directory', 'search_files'],
            truncated: false,
            durationMs: 42,
            closeConfirmed: true,
          },
    )
    stateBox.update(prev => ({
      ...prev,
      servers: prev.servers.map(s => (s.name === name ? { ...s, latestProbe: result } : s)),
    }))
    return result
  }

  const clearProbeResult = (name: string): void => {
    stateBox.update(prev => ({
      ...prev,
      servers: prev.servers.map(s => {
        if (s.name !== name || !s.latestProbe) return s
        const { latestProbe: _removed, ...rest } = s
        return rest
      }),
    }))
  }

  const describeCredentials = async (refs: readonly string[]): Promise<void> => {
    let changed = false
    for (const ref of refs) {
      if (MCP_CREDENTIAL_REF_PATTERN.test(ref) && !credentials.has(ref)) {
        credentials.set(ref, { ref, status: 'ready', configured: false, writable: true })
        changed = true
      }
    }
    if (changed) {
      stateBox.update(prev => ({ ...prev, credentials: buildCredRecord() }))
    }
  }

  const setCredential = async (ref: string, value: string): Promise<void> => {
    if (!MCP_CREDENTIAL_REF_PATTERN.test(ref)) {
      throw new Error(`Invalid credential reference "${ref}"`)
    }
    if (writingCredentialRefs.has(ref)) {
      throw new Error(`Credential "${ref}" update is already in progress`)
    }
    writingCredentialRefs.add(ref)
    try {
      const masked = value.length <= 4 ? '••••' : `${value.slice(0, 3)}••••`
      credentials.set(ref, {
        ref,
        status: 'ready',
        configured: true,
        source: 'file',
        writable: true,
        masked,
      })
      stateBox.update(prev => ({
        ...prev,
        busyCredentialRefs: [...writingCredentialRefs].filter(r => r !== ref),
        credentials: buildCredRecord(),
        servers: prev.servers.map(s => {
          if (s.source === 'plugin') {
            const { latestProbe: _dropped, ...rest } = s
            return rest
          }
          if (!s.referencedCredentials.includes(ref)) return s
          const { latestProbe: _dropped, ...rest } = s
          if (!s.enabled) return rest
          const stillMissing = s.referencedCredentials.some(r => !credentials.get(r)?.configured)
          if (stillMissing) return rest
          return {
            ...rest,
            status: { state: 'connected', toolCount: 5, connectedAt: Date.now() },
          }
        }),
      }))
    } finally {
      writingCredentialRefs.delete(ref)
    }
  }

  const unsetCredential = async (ref: string): Promise<void> => {
    if (writingCredentialRefs.has(ref)) {
      throw new Error(`Credential "${ref}" update is already in progress`)
    }
    writingCredentialRefs.add(ref)
    try {
      credentials.set(ref, { ref, status: 'ready', configured: false, writable: true })
      stateBox.update(prev => ({
        ...prev,
        busyCredentialRefs: [...writingCredentialRefs].filter(r => r !== ref),
        credentials: buildCredRecord(),
        servers: prev.servers.map(s => {
          if (s.source === 'plugin') {
            const { latestProbe: _dropped, ...rest } = s
            return rest
          }
          if (!s.referencedCredentials.includes(ref)) return s
          const { latestProbe: _dropped, ...rest } = s
          if (!s.enabled) return rest
          return {
            ...rest,
            status: {
              state: 'waiting-credentials',
              lastError: `credential "${ref}" is not configured`,
            },
          }
        }),
      }))
    } finally {
      writingCredentialRefs.delete(ref)
    }
  }

  const dispose = (): void => {
    stateBox.clear()
  }

  return {
    state: stateBox.observable,
    refresh,
    saveServer,
    toggleServer,
    removeOrResetServer,
    restartServer,
    probeServer,
    clearProbeResult,
    describeCredentials,
    setCredential,
    unsetCredential,
    dispose,
  }
}
