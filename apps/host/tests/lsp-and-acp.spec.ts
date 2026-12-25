import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, type Plugin } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'

const requireFromHost = createRequire(import.meta.url)
const bundlePkgPath = requireFromHost.resolve('@apsis-ai/bundle-app/package.json')
const requireFromBundle = createRequire(bundlePkgPath)
const basePkgPath = requireFromHost.resolve('@deepseek-ai/dsh-base/package.json')
const requireFromBase = createRequire(basePkgPath)

async function importResolved<T>(resolver: NodeRequire, specifier: string): Promise<T> {
  return (await import(pathToFileURL(resolver.resolve(specifier)).href)) as T
}

function readJsonLines(filePath: string): Array<Record<string, unknown>> {
  if (!existsSync(filePath)) return []
  return readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

async function waitForLogEvents(
  filePath: string,
  predicate: (events: Array<Record<string, unknown>>) => boolean,
  timeoutMs = 2_000,
): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + timeoutMs
  let events = readJsonLines(filePath)
  while (!predicate(events) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20))
    events = readJsonLines(filePath)
  }
  return events
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    return code === 'EPERM'
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return !isProcessAlive(pid)
}

function createMockLspServerSource(lifecycleLogPath: string): string {
  return `
import { appendFileSync } from 'node:fs'

const logPath = ${JSON.stringify(lifecycleLogPath)}
const log = (entry) => {
  appendFileSync(logPath, JSON.stringify(entry) + '\\n', 'utf8')
}

log({ event: 'spawn', pid: process.pid, argv: process.argv.slice(2) })

let buffer = Buffer.alloc(0)
let shuttingDown = false

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  const header = Buffer.from('Content-Length: ' + String(body.length) + '\\r\\n\\r\\n', 'ascii')
  process.stdout.write(Buffer.concat([header, body]))
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return
  const { id, method, params } = msg

  if (method === 'initialize') {
    log({ event: 'initialize', rootUri: params?.rootUri ?? null })
    send({
      jsonrpc: '2.0',
      id,
      result: {
        capabilities: {
          textDocumentSync: 1,
          definitionProvider: true,
          hoverProvider: true,
          referencesProvider: true,
        },
      },
    })
    return
  }

  if (method === 'initialized') {
    log({ event: 'initialized' })
    return
  }

  if (method === 'textDocument/didOpen') {
    log({
      event: 'didOpen',
      uri: params?.textDocument?.uri,
      languageId: params?.textDocument?.languageId,
    })
    return
  }

  if (method === 'textDocument/didClose') {
    log({ event: 'didClose', uri: params?.textDocument?.uri })
    return
  }

  if (method === 'textDocument/definition') {
    log({
      event: 'definition',
      uri: params?.textDocument?.uri,
      position: params?.position,
    })
    send({
      jsonrpc: '2.0',
      id,
      result: [
        {
          uri: params.textDocument.uri,
          range: {
            start: { line: 0, character: 16 },
            end: { line: 0, character: 21 },
          },
        },
      ],
    })
    return
  }

  if (method === 'textDocument/hover') {
    log({
      event: 'hover',
      uri: params?.textDocument?.uri,
      position: params?.position,
    })
    send({
      jsonrpc: '2.0',
      id,
      result: {
        contents: {
          kind: 'markdown',
          value: '\`\`\`ts\\nfunction greet(name: string): string\\n\`\`\`',
        },
        range: {
          start: { line: 0, character: 16 },
          end: { line: 0, character: 21 },
        },
      },
    })
    return
  }

  if (method === 'shutdown') {
    shuttingDown = true
    log({ event: 'shutdown', pid: process.pid })
    send({ jsonrpc: '2.0', id, result: null })
    return
  }

  if (method === 'exit') {
    log({ event: 'exit', pid: process.pid })
    process.exit(shuttingDown ? 0 : 1)
  }
}

process.stdin.on('data', (chunk) => {
  buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
  for (;;) {
    const sep = buffer.indexOf('\\r\\n\\r\\n')
    if (sep < 0) break
    const header = buffer.subarray(0, sep).toString('ascii')
    const match = /content-length\\s*:\\s*(\\d+)/i.exec(header)
    if (!match) break
    const length = Number(match[1])
    const bodyStart = sep + 4
    const bodyEnd = bodyStart + length
    if (buffer.length < bodyEnd) break
    const body = buffer.subarray(bodyStart, bodyEnd).toString('utf8')
    buffer = buffer.subarray(bodyEnd)
    handleMessage(JSON.parse(body))
  }
})

process.stdin.on('end', () => {
  log({ event: 'stdin-end', pid: process.pid })
  process.exit(0)
})
`
}

function createMockAcpServerSource(lifecycleLogPath: string): string {
  return `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const logPath = ${JSON.stringify(lifecycleLogPath)}
const log = (entry) => {
  appendFileSync(logPath, JSON.stringify(entry) + '\\n', 'utf8')
}

log({ event: 'spawn', pid: process.pid })

const send = (msg) => {
  process.stdout.write(JSON.stringify(msg) + '\\n')
}

let pendingPermissionPrompt = null
const sessionId = 'mock-acp-session-1'

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', (rawLine) => {
  const trimmed = rawLine.trim()
  if (!trimmed) return
  const msg = JSON.parse(trimmed)

  // Client response to our server->client session/request_permission request
  if (msg.id === 'perm-req-1' && !msg.method) {
    const outcome = msg.result?.outcome ?? { outcome: 'unknown' }
    log({ event: 'permission_response', outcome })
    if (pendingPermissionPrompt) {
      const { promptReqId, promptText } = pendingPermissionPrompt
      pendingPermissionPrompt = null
      const summary =
        outcome.outcome === 'selected'
          ? 'selected:' + String(outcome.optionId)
          : String(outcome.outcome)
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'ACP mock answer [permission=' + summary + '] prompt=' + promptText,
            },
          },
        },
      })
      send({
        jsonrpc: '2.0',
        id: promptReqId,
        result: { stopReason: 'end_turn' },
      })
    }
    return
  }

  if (msg.method === 'initialize') {
    log({ event: 'initialize', protocolVersion: msg.params?.protocolVersion })
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? 1,
        agentCapabilities: {},
      },
    })
    return
  }

  if (msg.method === 'session/new') {
    log({ event: 'session/new', cwd: msg.params?.cwd ?? null })
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId },
    })
    return
  }

  if (msg.method === 'session/prompt') {
    const promptText = Array.isArray(msg.params?.prompt)
      ? msg.params.prompt.map((b) => (b && b.type === 'text' ? b.text : '')).join('')
      : ''
    log({ event: 'session/prompt', promptText })
    pendingPermissionPrompt = { promptReqId: msg.id, promptText }
    send({
      jsonrpc: '2.0',
      id: 'perm-req-1',
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: {
          toolCallId: 'tool-call-1',
          title: 'Run workspace verification command',
          kind: 'execute',
        },
        options: [
          { optionId: 'opt-allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'opt-reject-once', name: 'Reject once', kind: 'reject_once' },
        ],
      },
    })
    return
  }
})

rl.on('close', () => {
  log({ event: 'eof-exit', pid: process.pid })
  process.exit(0)
})
`
}

function getProcessPathKey(): string {
  if (process.platform !== 'win32') return 'PATH'
  return Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH'
}

describe('Track 1 & Track 2 End-to-End Subprocess Integration (Auto-Detect PATH LSP + Pre-Wired ACP)', () => {
  const tempDirs: string[] = []
  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it(
    'auto-detects a real stdio mock LSP server on PATH, spawns lazily on first lsp tool query, serves goToDefinition + hover, and tears down cleanly',
    async () => {
      const sandbox = makeTempDir('apsis-lsp-e2e-')
      const fakeBinDir = join(sandbox, 'bin')
      const workspaceDir = join(sandbox, 'workspace')
      const srcDir = join(workspaceDir, 'src')
      mkdirSync(fakeBinDir, { recursive: true })
      mkdirSync(srcDir, { recursive: true })

      const sampleFile = join(srcDir, 'sample.ts')
      writeFileSync(
        sampleFile,
        [
          'export function greet(name: string): string {',
          '  return `Hello, ${name}`',
          '}',
          '',
          'export const message = greet("Apsis")',
          '',
        ].join('\n'),
        'utf8',
      )

      const lifecycleLogPath = join(sandbox, 'lsp-lifecycle.jsonl')
      const mockServerScript = join(sandbox, 'mock-lsp-server.mjs')
      writeFileSync(mockServerScript, createMockLspServerSource(lifecycleLogPath), 'utf8')

      if (process.platform === 'win32') {
        const cmdWrapper = join(fakeBinDir, 'vtsls.cmd')
        writeFileSync(
          cmdWrapper,
          `@echo off\r\n"${process.execPath}" "${mockServerScript}" %*\r\n`,
          'utf8',
        )
      } else {
        const shWrapper = join(fakeBinDir, 'vtsls')
        writeFileSync(
          shWrapper,
          `#!/bin/sh\nexec "${process.execPath}" "${mockServerScript}" "$@"\n`,
          'utf8',
        )
        chmodSync(shWrapper, 0o755)
      }

      const pathKey = getProcessPathKey()
      const originalPath = process.env[pathKey]
      const systemDir =
        process.platform === 'win32' && process.env.ComSpec ? dirname(process.env.ComSpec) : ''
      process.env[pathKey] =
        process.platform === 'win32' && systemDir
          ? `${fakeBinDir};${systemDir}`
          : fakeBinDir

      const ctx = new Context()
      let spawnedPid: number | undefined

      try {
        const fsLocalMod = await importResolved<{ default: Plugin<unknown> }>(
          requireFromBase,
          '@deepseek-ai/dsh-fs-local',
        )
        const subprocessLocalMod = await importResolved<{ default: Plugin<unknown> }>(
          requireFromBase,
          '@deepseek-ai/dsh-subprocess-local',
        )
        const sessionPersistenceMod = await importResolved<Plugin<unknown>>(
          requireFromBase,
          '@deepseek-ai/dsh-session-persistence-jsonl',
        )
        const sessionDataPersistedMod = await importResolved<{ default: Plugin<unknown> }>(
          requireFromBase,
          '@deepseek-ai/dsh-session-data-persisted',
        )
        const projectionMod = await importResolved<{ default: Plugin<unknown> }>(
          requireFromBase,
          '@deepseek-ai/dsh-session-projection',
        )
        const toolsMod = await importResolved<{ default: Plugin<unknown> }>(
          requireFromBase,
          '@deepseek-ai/dsh-tools',
        )
        const nativeToolRegistryMod = await importResolved<Plugin<unknown>>(
          requireFromBase,
          '@deepseek-ai/dsh-tool-registry-native',
        )
        const systemPromptMod = await importResolved<{ default: Plugin<unknown> }>(
          requireFromBase,
          '@deepseek-ai/dsh-system-prompt',
        )
        const lspMod = await importResolved<{ default: Plugin<unknown> }>(
          requireFromBundle,
          '@deepseek-ai/dsh-lsp',
        )
        const toolLspMod = await importResolved<Plugin<unknown>>(
          requireFromBundle,
          '@deepseek-ai/dsh-tool-lsp',
        )
        const lspAutoMod = await importResolved<{ default: Plugin<unknown> }>(
          requireFromBundle,
          '@apsis-ai/core-infra/lsp-auto',
        )

        await ctx.plugin(fsLocalMod.default)
        await ctx.plugin(subprocessLocalMod.default)
        await ctx.plugin(sessionPersistenceMod, { root: join(sandbox, 'lsp-sessions') })
        await ctx.plugin(sessionDataPersistedMod.default)
        await ctx.plugin(projectionMod.default)
        await ctx.plugin(systemPromptMod.default)
        await ctx.plugin(toolsMod.default)
        await ctx.plugin(nativeToolRegistryMod)
        ctx.provide('workingDirectory', {
          async ensure() {
            return workspaceDir
          },
        } as never)
        await ctx.plugin(lspMod.default)
        await ctx.plugin(toolLspMod)
        await ctx.plugin(lspAutoMod.default)

        const lspAutoSvc = (ctx as unknown as {
          apsisLspAuto: {
            ready(): Promise<{
              settled: boolean
              activeCount: number
              servers: Array<{
                id: string
                status: string
                command?: string
                executable?: string
                args?: readonly string[]
              }>
            }>
          }
        }).apsisLspAuto

        const snap = await lspAutoSvc.ready()
        expect(snap.settled).toBe(true)
        expect(snap.activeCount).toBe(1)
        const tsServer = snap.servers.find(s => s.id === 'typescript')
        expect(tsServer).toMatchObject({
          id: 'typescript',
          status: 'active',
          command: 'vtsls',
          args: ['--stdio'],
        })
        expect(tsServer?.executable?.toLowerCase()).toContain(fakeBinDir.toLowerCase())

        // Strictly lazy: zero LSP processes spawned before the first query.
        expect(existsSync(lifecycleLogPath)).toBe(false)

        const toolsSvc = (ctx as unknown as {
          tools: {
            get(name: string): {
              name: string
              execute(
                args: Record<string, unknown>,
                exec: { agent: unknown; signal: AbortSignal },
              ): Promise<unknown>
              output: {
                render(args: unknown, value: unknown): Array<{ type: string; text?: string }>
              }
            } | undefined
          }
        }).tools
        const lspTool = toolsSvc.get('lsp')
        expect(lspTool).toBeDefined()

        const fakeAgent = { id: 'lsp-e2e-agent' }
        const signal = new AbortController().signal

        // 1. goToDefinition (1-based line 5, char 24 -> 0-based line 4, char 23)
        const defArgs = {
          operation: 'goToDefinition',
          file_path: 'src/sample.ts',
          line: 5,
          character: 24,
        }
        const defResult = (await lspTool!.execute(defArgs, { agent: fakeAgent, signal })) as {
          kind: string
          locations: Array<{ uri: string; range: { start: { line: number; character: number } } }>
        }
        expect(defResult.kind).toBe('locations')
        expect(defResult.locations).toHaveLength(1)
        expect(defResult.locations[0]!.range.start).toEqual({ line: 0, character: 16 })
        const defRendered = lspTool!.output.render(defArgs, defResult)
        expect(defRendered[0]?.text).toContain('src/sample.ts:1:17')

        // 2. hover on the same workspace -> must reuse the single pooled server process
        const hoverArgs = {
          operation: 'hover',
          file_path: 'src/sample.ts',
          line: 5,
          character: 24,
        }
        const hoverResult = (await lspTool!.execute(hoverArgs, { agent: fakeAgent, signal })) as {
          kind: string
          hover: { contents: string } | null
        }
        expect(hoverResult.kind).toBe('hover')
        expect(hoverResult.hover?.contents).toContain('function greet(name: string): string')
        const hoverRendered = lspTool!.output.render(hoverArgs, hoverResult)
        expect(hoverRendered[0]?.text).toContain('function greet(name: string): string')

        // Poll boundedly for asynchronous child processing of the second `textDocument/didClose` notification (R1-#17).
        const preDisposeEvents = await waitForLogEvents(
          lifecycleLogPath,
          events => events.filter(e => e.event === 'didClose').length >= 2,
          2_000,
        )
        const spawnEvents = preDisposeEvents.filter(e => e.event === 'spawn')
        expect(spawnEvents).toHaveLength(1)
        expect(spawnEvents[0]!.argv).toEqual(['--stdio'])
        spawnedPid = spawnEvents[0]!.pid as number
        expect(preDisposeEvents.some(e => e.event === 'didOpen' && e.languageId === 'typescript')).toBe(
          true,
        )
        expect(
          preDisposeEvents.some(
            e =>
              e.event === 'definition' &&
              (e.position as { line?: number; character?: number } | undefined)?.line === 4 &&
              (e.position as { line?: number; character?: number } | undefined)?.character === 23,
          ),
        ).toBe(true)
        expect(preDisposeEvents.filter(e => e.event === 'didClose')).toHaveLength(2)

        // 3. Dispose context -> must gracefully shut down & terminate the LSP subprocess
        await ctx.fiber.dispose()

        if (spawnedPid !== undefined) {
          expect(await waitForProcessExit(spawnedPid)).toBe(true)
        }
        const postDisposeEvents = await waitForLogEvents(
          lifecycleLogPath,
          events =>
            events.some(e => e.event === 'shutdown') && events.some(e => e.event === 'exit'),
          2_000,
        )
        expect(postDisposeEvents.some(e => e.event === 'shutdown')).toBe(true)
        expect(postDisposeEvents.some(e => e.event === 'exit')).toBe(true)
        expect(postDisposeEvents.filter(e => e.event === 'didClose')).toHaveLength(2)
      } finally {
        if (ctx.fiber.uid !== null) {
          await ctx.fiber.dispose()
        }
        if (originalPath === undefined) delete process.env[pathKey]
        else process.env[pathKey] = originalPath
      }
    },
    30_000,
  )

  it('pre-wires @deepseek-ai/dsh-subagent-acp cleanly in @apsis-ai/bundle-app while mounting 0 ACP tools by default', async () => {
    const resolvedPath = requireFromBundle.resolve('@deepseek-ai/dsh-subagent-acp')
    expect(existsSync(resolvedPath)).toBe(true)

    const acpPlugin = await importResolved<Record<string, unknown>>(
      requireFromBundle,
      '@deepseek-ai/dsh-subagent-acp',
    )
    expect(acpPlugin.name).toBe('subagent-acp')
    expect(acpPlugin.inject).toEqual(['subagents', 'subprocess'])
    expect(typeof acpPlugin.apply).toBe('function')
    // Upstream postmortem invariant: named exports only (no default export dropping inject).
    expect(acpPlugin.default).toBeUndefined()

    const bundleDir = dirname(bundlePkgPath)
    for (const relPath of [
      'cordis.patch.yml',
      'presets/apsis-chat.patch.yml',
      'presets/apsis-task.patch.yml',
      'presets/apsis-creator.patch.yml',
      'presets/apsis.patch.yml',
    ]) {
      const yaml = readFileSync(join(bundleDir, relPath), 'utf8')
      expect(yaml, `${relPath} must not mount dsh-subagent-acp by default`).not.toMatch(
        /^\s*name:\s*['"]?@deepseek-ai\/dsh-subagent-acp['"]?\s*$/m,
      )
      expect(yaml, `${relPath} must not declare subagent_acp tool by default`).not.toMatch(
        /^\s*toolName:\s*subagent_acp\b/m,
      )
    }
  })

  it(
    'runs real @deepseek-ai/dsh-subagent-acp + @deepseek-ai/dsh-tool-subagent (provider: acp, maxDepth: provider-managed) with mock ACP NDJSON server for both reject and allow policies and clean teardown',
    async () => {
      const sandbox = makeTempDir('apsis-acp-e2e-')
      const workspaceDir = join(sandbox, 'workspace')
      mkdirSync(workspaceDir, { recursive: true })

      const subprocessLocalMod = await importResolved<{ default: Plugin<unknown> }>(
        requireFromBase,
        '@deepseek-ai/dsh-subprocess-local',
      )
      const sessionMod = await importResolved<{
        SessionId: (id: string) => string
      }>(requireFromBase, '@deepseek-ai/dsh-session')
      const sessionStoreMod = await importResolved<{
        SessionStore: Plugin<unknown>
      }>(requireFromBase, '@deepseek-ai/dsh-session-store')
      const sessionPersistenceMod = await importResolved<Plugin<unknown>>(
        requireFromBase,
        '@deepseek-ai/dsh-session-persistence-jsonl',
      )
      const sessionDataPersistedMod = await importResolved<{ default: Plugin<unknown> }>(
        requireFromBase,
        '@deepseek-ai/dsh-session-data-persisted',
      )
      const projectionMod = await importResolved<{ default: Plugin<unknown> }>(
        requireFromBase,
        '@deepseek-ai/dsh-session-projection',
      )
      const toolsMod = await importResolved<{ default: Plugin<unknown> }>(
        requireFromBase,
        '@deepseek-ai/dsh-tools',
      )
      const nativeToolRegistryMod = await importResolved<Plugin<unknown>>(
        requireFromBase,
        '@deepseek-ai/dsh-tool-registry-native',
      )
      const systemPromptMod = await importResolved<{ default: Plugin<unknown> }>(
        requireFromBase,
        '@deepseek-ai/dsh-system-prompt',
      )
      const subagentMod = await importResolved<{ default: Plugin<unknown> }>(
        requireFromBase,
        '@deepseek-ai/dsh-subagent',
      )
      const acpMod = await importResolved<Plugin<unknown>>(
        requireFromBundle,
        '@deepseek-ai/dsh-subagent-acp',
      )
      const toolSubagentMod = await importResolved<Plugin<unknown>>(
        requireFromBase,
        '@deepseek-ai/dsh-tool-subagent',
      )

      const runScenario = async (permission: 'reject' | 'allow') => {
        const lifecycleLogPath = join(sandbox, `acp-${permission}.jsonl`)
        const sessionsRoot = join(sandbox, `sessions-${permission}`)
        const mockAcpScript = join(sandbox, `mock-acp-${permission}.mjs`)
        writeFileSync(mockAcpScript, createMockAcpServerSource(lifecycleLogPath), 'utf8')

        const ctx = new Context()
        let detachParentSession: (() => void) | undefined
        let parentData: { close(): Promise<void> } | undefined
        try {
          await ctx.plugin(subprocessLocalMod.default)
          await ctx.plugin(sessionPersistenceMod, { root: sessionsRoot })
          await ctx.plugin(sessionDataPersistedMod.default)
          await ctx.plugin(sessionStoreMod.SessionStore)
          await ctx.plugin(projectionMod.default)
          await ctx.plugin(systemPromptMod.default)
          await ctx.plugin(toolsMod.default)
          await ctx.plugin(nativeToolRegistryMod)

          const sessionDataSvc = (ctx as unknown as {
            sessionData: {
              create(id: string, meta?: { cwd?: string }): Promise<{ close(): Promise<void> }>
            }
          }).sessionData
          const sessionsSvc = (ctx as unknown as {
            sessions: {
              prepare(data: unknown, opts: { mode: 'create' | 'restore' }): {
                id: string
                header: { id: string; origin?: string }
                isOwnSeq(seq: number): boolean
              }
              enter(session: unknown): () => void
              announce(session: unknown): void
            }
          }).sessions
          parentData = await sessionDataSvc.create(
            sessionMod.SessionId(`acp-parent-${permission}`),
            { cwd: workspaceDir },
          )
          const parentSession = sessionsSvc.prepare(parentData, { mode: 'create' })
          detachParentSession = sessionsSvc.enter(parentSession)
          sessionsSvc.announce(parentSession)

          const deliveredMessages: Array<{ channel: string; message: unknown }> = []
          const fakeParentAgent = {
            id: parentSession.id,
            session: parentSession,
            options: {},
            status: 'idle' as const,
            model: {
              current: () => ({}),
            },
            ctx,
            steer(message: unknown) {
              deliveredMessages.push({ channel: 'steer', message })
            },
            followup(message: unknown) {
              deliveredMessages.push({ channel: 'followup', message })
            },
            inject(message: unknown) {
              deliveredMessages.push({ channel: 'inject', message })
            },
          }

          ctx.provide('workingDirectory', {
            async ensure() {
              return workspaceDir
            },
          } as never)
          ctx.provide('agents', {
            get(id: string) {
              return id === fakeParentAgent.id ? fakeParentAgent : undefined
            },
            list() {
              return [fakeParentAgent]
            },
          } as never)

          await ctx.plugin(subagentMod.default)

          const acpFork = ctx.plugin(acpMod, {
            providerName: 'acp',
            command: process.execPath,
            args: [mockAcpScript],
            permission,
            disposeEofGraceMs: 2_000,
            disposeGraceMs: 1_000,
          })
          await acpFork

          // Verify fail-loud guard when numeric maxDepth is mistakenly passed to depthLimit:false ACP provider
          if (permission === 'reject') {
            await expect(
              ctx.plugin(toolSubagentMod, {
                provider: 'acp',
                toolName: 'subagent_acp_invalid_depth',
                maxDepth: 1,
              }),
            ).rejects.toThrow(/provider-managed/i)
          }

          const toolFork = ctx.plugin(toolSubagentMod, {
            provider: 'acp',
            toolName: 'subagent_acp',
            maxDepth: 'provider-managed',
          })
          await toolFork

          const toolsSvc = (ctx as unknown as {
            tools: {
              get(name: string): {
                name: string
                execute(
                  args: Record<string, unknown>,
                  exec: { agent: unknown; signal: AbortSignal },
                ): Promise<{ kind: string; name: string }>
              } | undefined
            }
          }).tools

          const acpTool = toolsSvc.get('subagent_acp')
          expect(acpTool).toBeDefined()

          const endEventPromise = new Promise<{
            stopReason: string
            lastAssistantMessage?: Array<{ type: string; text?: string }>
          }>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timed out waiting for subagent/end')), 15_000)
            timer.unref?.()
            ctx.on('subagent/end' as never, ((info: {
              stopReason: string
              lastAssistantMessage?: Array<{ type: string; text?: string }>
            }) => {
              clearTimeout(timer)
              resolve(info)
            }) as never)
          })

          const activationResult = await acpTool!.execute(
            {
              description: `Verify ACP ${permission}`,
              name: `acp-${permission}`,
              prompt: `check-${permission}`,
            },
            {
              agent: fakeParentAgent,
              signal: new AbortController().signal,
            },
          )
          expect(activationResult).toEqual({
            kind: 'activation',
            name: `acp-${permission}`,
          })

          const endInfo = await endEventPromise
          expect(endInfo.stopReason).toBe('completed')

          const expectedPermissionTag =
            permission === 'allow' ? 'permission=selected:opt-allow-once' : 'permission=cancelled'
          const assistantText = (endInfo.lastAssistantMessage ?? [])
            .map(b => b.text ?? '')
            .join('')
          expect(assistantText).toContain(expectedPermissionTag)
          expect(assistantText).toContain(`prompt=check-${permission}`)

          // Verify settlement notice was delivered to parent agent inbox
          expect(deliveredMessages.length).toBeGreaterThanOrEqual(1)
          const deliveredText = JSON.stringify(deliveredMessages)
          expect(deliveredText).toContain(expectedPermissionTag)

          // Verify real ACP subprocess lifecycle & clean EOF teardown
          const events = readJsonLines(lifecycleLogPath)
          const spawnEvent = events.find(e => e.event === 'spawn')
          expect(spawnEvent).toBeDefined()
          expect(events.some(e => e.event === 'initialize')).toBe(true)
          expect(events.some(e => e.event === 'session/new' && e.cwd === workspaceDir)).toBe(true)
          expect(events.some(e => e.event === 'session/prompt')).toBe(true)
          const permEvent = events.find(e => e.event === 'permission_response') as
            | { outcome?: { outcome?: string; optionId?: string } }
            | undefined
          if (permission === 'allow') {
            expect(permEvent?.outcome).toEqual({
              outcome: 'selected',
              optionId: 'opt-allow-once',
            })
          } else {
            expect(permEvent?.outcome).toEqual({ outcome: 'cancelled' })
          }
          expect(events.some(e => e.event === 'eof-exit')).toBe(true)

          const childPid = spawnEvent!.pid as number
          expect(await waitForProcessExit(childPid)).toBe(true)

          // Unmount tool + ACP provider and verify clean removal
          await toolFork.dispose()
          await acpFork.dispose()
          expect(toolsSvc.get('subagent_acp')).toBeUndefined()
          const subagentsSvc = (ctx as unknown as {
            subagents: { getProvider(name: string): unknown }
          }).subagents
          expect(subagentsSvc.getProvider('acp')).toBeUndefined()
        } finally {
          detachParentSession?.()
          await parentData?.close().catch(() => {})
          await ctx.fiber.dispose()
        }
      }

      await runScenario('reject')
      await runScenario('allow')
    },
    40_000,
  )

  it(
    'reserves extensions accurately against real Cordis Loader nested groups (disabled parent group & dynamic !!js child, R3-#13)',
    async () => {
      const appBootPkgPath = requireFromHost.resolve('@deepseek-ai/dsh-app-boot/package.json')
      const requireFromAppBoot = createRequire(appBootPkgPath)
      const loaderMod = await importResolved<{
        default: Plugin
        Group: unknown
      }>(requireFromAppBoot, '@deepseek-ai/cordis-plugin-loader')
      const lspMod = await importResolved<{ default: Plugin }>(
        requireFromBundle,
        '@deepseek-ai/dsh-lsp',
      )
      const lspAutoMod = await importResolved<{
        default: Plugin
        collectManualLspExtensions: (ctx: Context) => ReadonlyMap<string, string>
      }>(requireFromBundle, '@apsis-ai/core-infra/lsp-auto')

      const runWithRealLoader = async (
        entries: ReadonlyArray<Record<string, unknown>>,
        resolveImpl: (command: string) => Promise<string>,
      ) => {
        const ctx = new Context()
        ctx.baseUrl = pathToFileURL(bundlePkgPath).href
        const loggerErrors: unknown[][] = []
        try {
          ctx.provide('logger' as never, {
            info() {},
            debug() {},
            warn() {},
            error(...args: unknown[]) {
              loggerErrors.push(args)
            },
          } as never)
          ctx.provide('fs' as never, {} as never)
          ctx.provide('subprocess' as never, {
            resolveExecutable: (command: string) => resolveImpl(command),
            spawn() {
              throw new Error('spawn should stay lazy')
            },
          } as never)
          await ctx.plugin(lspMod.default)
          await ctx.plugin(loaderMod.default)

          const loader = (
            ctx as unknown as {
              loader: {
                builtins: Record<string, unknown>
                create(options: Record<string, unknown>): Promise<unknown>
                await(): Promise<void>
              }
            }
          ).loader
          loader.builtins.group = loaderMod.Group

          // Launch all top-level entries concurrently so slow manual resolution truly races auto!
          await Promise.all(entries.map(entry => loader.create(entry)))
          await loader.await()

          const reserved = lspAutoMod.collectManualLspExtensions(ctx)
          const apsisLspAuto = (
            ctx as unknown as {
              apsisLspAuto: {
                ready(): Promise<{
                  servers: ReadonlyArray<{ id: string; status: string; reason?: string }>
                }>
              }
            }
          ).apsisLspAuto
          const snap = await apsisLspAuto.ready()
          let tsOwnedAfterBoot = false
          try {
            const disposeProbe = (
              ctx as unknown as {
                lsp: {
                  registerProvider(provider: {
                    id: string
                    extensionToLanguage: Record<string, string>
                    query(): Promise<unknown>
                  }): () => void
                }
              }
            ).lsp.registerProvider({
              id: 'probe-ts-ownership',
              extensionToLanguage: { '.ts': 'typescript' },
              async query() {
                return { kind: 'hover', hover: null }
              },
            })
            disposeProbe()
          } catch (error: unknown) {
            if ((error as { code?: string })?.code === 'LSP_CONFLICT') {
              tsOwnedAfterBoot = true
            }
          }
          return { reserved, snap, loggerErrors, tsOwnedAfterBoot }
        } finally {
          await ctx.fiber.dispose()
        }
      }

      // Case 1: Disabled parent group containing a manual `.ts` child must NOT suppress auto TypeScript.
      const disabledGroupRes = await runWithRealLoader(
        [
          {
            id: 'disabled-parent-group',
            name: 'cordis:group',
            group: true,
            disabled: true,
            config: [
              {
                id: 'manual-nested-ts',
                name: '@deepseek-ai/dsh-lsp-stdio',
                config: {
                  servers: {
                    'manual-ts': {
                      command: 'custom-ts-lsp',
                      extensionToLanguage: { '.ts': 'typescript' },
                    },
                  },
                },
              },
            ],
          },
          {
            id: 'apsis-lsp-auto',
            name: '@apsis-ai/core-infra/lsp-auto',
            config: { probeTimeoutMs: 50 },
          },
        ],
        async command => {
          if (command === 'vtsls' || command === '/opt/bin/vtsls') return '/opt/bin/vtsls'
          throw new Error(`not found: ${command}`)
        },
      )
      expect(disabledGroupRes.reserved.size).toBe(0)
      expect(
        disabledGroupRes.snap.servers.find(s => s.id === 'typescript')?.status,
      ).toBe('active')

      // Case 2: Active nested group with dynamic `!!js` `extensionToLanguage` + 130ms manual resolver
      // vs 25ms probeTimeoutMs must reserve `.ts` (never `.__jsexpr`) and let manual win cleanly.
      const dynamicNestedRes = await runWithRealLoader(
        [
          {
            id: 'active-parent-group',
            name: 'cordis:group',
            group: true,
            config: [
              {
                id: 'manual-dynamic-ts',
                name: '@deepseek-ai/dsh-lsp-stdio',
                config: {
                  servers: {
                    'dynamic-ts': {
                      command: 'slow-manual-ts',
                      extensionToLanguage: { __jsExpr: "({ '.ts': 'typescript' })" },
                    },
                  },
                },
              },
            ],
          },
          {
            id: 'apsis-lsp-auto',
            name: '@apsis-ai/core-infra/lsp-auto',
            config: { probeTimeoutMs: 25 },
          },
        ],
        async command => {
          if (command === 'slow-manual-ts' || command === '/opt/custom/slow-manual-ts') {
            await new Promise(resolve => setTimeout(resolve, 130))
            return '/opt/custom/slow-manual-ts'
          }
          if (command === 'vtsls' || command === '/opt/bin/vtsls') return '/opt/bin/vtsls'
          if (
            command === 'basedpyright-langserver' ||
            command === '/opt/bin/basedpyright-langserver'
          ) {
            return '/opt/bin/basedpyright-langserver'
          }
          throw new Error(`not found: ${command}`)
        },
      )
      expect(dynamicNestedRes.reserved.has('.__jsexpr')).toBe(false)
      expect(dynamicNestedRes.reserved.get('.ts')).toBe('manual-dynamic-ts:dynamic-ts')
      expect(
        dynamicNestedRes.snap.servers.find(s => s.id === 'typescript')?.status,
      ).toBe('conflict')
      expect(
        dynamicNestedRes.snap.servers.find(s => s.id === 'python')?.status,
      ).toBe('active')
      expect(dynamicNestedRes.tsOwnedAfterBoot).toBe(true)
      expect(dynamicNestedRes.loggerErrors).toHaveLength(0)
    },
    20_000,
  )
})
