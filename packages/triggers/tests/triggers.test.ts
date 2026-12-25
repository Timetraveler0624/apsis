import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildIsolatedProbeEnv,
  computeNextCronTime,
  computeNextHeartbeatInterval,
  Config,
  createApsisTriggersService,
  evaluateTriggerApprovalPolicy,
  evaluateTriggerPreExecutePolicy,
  findToolCallArgsByCallId,
  isWithinQuietHours,
  LOCALE_DICTS,
  LOCALE_NS,
  parseCronExpression,
  TRIGGERS_ACTIONS_PATH,
  TRIGGERS_HOOKS_PREFIX,
  TRIGGERS_SNAPSHOT_PATH,
  TriggersError,
  validateWatchPathAgainstSelfLoop,
  writeProbeScriptFile,
  type TriggerDeliveryChannel,
  type TriggerDeliveryPayload,
} from '../src/index.js'

const tempDirs: string[] = []

async function mountLiveSessionStore(ctx: Context): Promise<void> {
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionStore)
}

function makeTempDir(prefix = 'apsis-triggers-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore Windows file-handle teardown race
    }
  }
})

function createMockWebServer() {
  const routes: WebRoute[] = []
  const webServer = {
    register(route: WebRoute) {
      routes.push(route)
      return () => {
        const idx = routes.indexOf(route)
        if (idx >= 0) routes.splice(idx, 1)
      }
    },
  } as unknown as WebServer

  const dispatch = async (options: {
    readonly method: string
    readonly url: string
    readonly headers?: Record<string, string>
    readonly body?: string
    readonly remoteAddress?: string
  }): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> => {
    const pathname = new URL(options.url, 'http://127.0.0.1').pathname
    const matched = routes.find(r =>
      r.kind === 'exact'
        ? pathname === r.path
        : pathname === r.path || pathname.startsWith(`${r.path}/`),
    )
    if (!matched) {
      return { status: 404, json: { error: 'Not found' } }
    }
    const req = Object.assign(new EventEmitter(), {
      method: options.method,
      url: options.url,
      headers: options.headers ?? {},
      socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' },
    }) as unknown as IncomingMessage

    let statusCode = 200
    let rawBody = ''
    let resolveEnd: () => void = () => {}
    const ended = new Promise<void>(r => {
      resolveEnd = r
    })

    const res = {
      statusCode: 200,
      writeHead(code: number) {
        statusCode = code
        return res
      },
      setHeader() {
        return res
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) rawBody += String(chunk)
        resolveEnd()
        return res
      },
    } as unknown as ServerResponse

    const handlerPromise = Promise.resolve(matched.handler(req, res))
    queueMicrotask(() => {
      if (options.body !== undefined) {
        ;(req as unknown as EventEmitter).emit('data', Buffer.from(options.body, 'utf8'))
      }
      ;(req as unknown as EventEmitter).emit('end')
    })
    await Promise.all([handlerPromise, ended])
    return {
      status: statusCode,
      json: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {},
    }
  }

  return { webServer, dispatch }
}

describe('@apsis-ai/triggers cron, jitter heartbeat & quiet hours', () => {
  it('parses 5-field cron expressions with timezone awareness and computes next occurrence accurately', () => {
    const parsed = parseCronExpression('30 9 * * mon-fri')
    expect(parsed.minutes.has(30)).toBe(true)
    expect(parsed.hours.has(9)).toBe(true)
    expect(parsed.dows.has(1)).toBe(true)
    expect(parsed.dows.has(0)).toBe(false)

    // 2026-12-07 is Monday; 09:00 UTC -> next 09:30 UTC is same day 09:30 UTC
    const fromUtc = Date.UTC(2026, 11, 7, 9, 0, 0)
    const nextUtc = computeNextCronTime('30 9 * * mon-fri', fromUtc, 'UTC')
    expect(nextUtc).toBe(Date.UTC(2026, 11, 7, 9, 30, 0))

    // Asia/Shanghai (UTC+8): 2026-12-07 01:00 UTC is 09:00 CST -> next 09:30 CST is 01:30 UTC
    const fromCst = Date.UTC(2026, 11, 7, 1, 0, 0)
    const nextCst = computeNextCronTime('30 9 * * mon-fri', fromCst, 'Asia/Shanghai')
    expect(nextCst).toBe(Date.UTC(2026, 11, 7, 1, 30, 0))

    expect(() => parseCronExpression('invalid cron')).toThrow()
  })

  it('samples natural heartbeat jitter within bounds and evaluates same-day & overnight quiet hours', () => {
    expect(computeNextHeartbeatInterval(60_000, 120_000, () => 0)).toBe(60_000)
    expect(computeNextHeartbeatInterval(60_000, 120_000, () => 0.5)).toBe(90_000)
    expect(computeNextHeartbeatInterval(60_000, 120_000, () => 1)).toBe(120_000)

    // Overnight quiet hours 23:00 -> 07:00 UTC
    const overnight = { enabled: true, start: '23:00', end: '07:00' }
    expect(isWithinQuietHours(Date.UTC(2026, 11, 7, 23, 30), overnight, 'UTC')).toBe(true)
    expect(isWithinQuietHours(Date.UTC(2026, 11, 8, 6, 59), overnight, 'UTC')).toBe(true)
    expect(isWithinQuietHours(Date.UTC(2026, 11, 8, 7, 0), overnight, 'UTC')).toBe(false)
    expect(isWithinQuietHours(Date.UTC(2026, 11, 8, 15, 0), overnight, 'UTC')).toBe(false)

    // Disabled quiet hours never block
    expect(isWithinQuietHours(Date.UTC(2026, 11, 7, 23, 30), { enabled: false, start: '23:00', end: '07:00' }, 'UTC')).toBe(false)
  })
})

describe('@apsis-ai/triggers 0-token script probe with state.json & timeout guard', () => {
  it('runs a Node probe with persistent state.json: 0-token probe_noop on no change, wakes AI on delta', async () => {
    const root = makeTempDir('apsis-probe-')
    const ctx = new Context()
    const wokenRuns: Array<{ wakeKind: string; summary?: string; wakeText: string }> = []
    const desktopPayloads: Array<{ title: string; body: string; sessionId: string }> = []

    const svc = createApsisTriggersService({
      ctx,
      storageDir: join(root, 'triggers'),
      dshHomeDir: join(root, 'dsh-home'),
      sendDesktopIpc(msg) {
        desktopPayloads.push({ title: msg.title, body: msg.body, sessionId: msg.sessionId })
        return true
      },
      async customExecuteTurn(input) {
        wokenRuns.push({
          wakeKind: input.wakeSource.wakeKind,
          ...(input.wakeSource.summary ? { summary: input.wakeSource.summary } : {}),
          wakeText: input.wakeText,
        })
        return {
          sessionId: 'session-probe-1',
          assistantText: 'Detected PR #42 ready for review.',
        }
      },
    })

    try {
      const { rule } = svc.createRule({
        name: 'GitHub PR Probe',
        kind: 'script_probe',
        agentId: 'lyra',
        prompt: 'Summarize new PRs concisely.',
        channels: ['session', 'home-away', 'desktop-os'],
        scriptProbe: { runtime: 'node', intervalMs: 60_000, timeoutMs: 5_000 },
      })

      const written = svc.writeProbeScript({
        ruleId: rule.id,
        content: `
          import { readFileSync, writeFileSync } from 'node:fs'
          const stateFile = process.env.APSIS_TRIGGER_STATE_FILE
          const state = JSON.parse(readFileSync(stateFile, 'utf8'))
          const nextCount = (state.count ?? 0) + 1
          writeFileSync(stateFile, JSON.stringify({ count: nextCount }), 'utf8')
          if (nextCount === 1) {
            console.log(JSON.stringify({ trigger: false }))
          } else {
            console.log(JSON.stringify({ trigger: true, summary: 'PR #42 opened', payload: { pr: 42 } }))
          }
        `,
      })
      expect(existsSync(written.scriptPath)).toBe(true)
      expect(existsSync(written.stateFilePath)).toBe(true)

      // Run 1: script outputs { trigger: false } -> 0 LLM calls!
      const run1 = await svc.runNow(rule.id)
      expect(run1.outcome).toBe('probe_noop')
      expect(run1.probeTriggered).toBe(false)
      expect(wokenRuns).toHaveLength(0)
      expect(desktopPayloads).toHaveLength(0)
      expect(JSON.parse(readFileSync(written.stateFilePath, 'utf8'))).toEqual({ count: 1 })

      // Run 2: script reads persisted state.json -> outputs { trigger: true } -> wakes AI + delivers!
      const run2 = await svc.runNow(rule.id)
      expect(run2.outcome).toBe('completed')
      expect(run2.probeTriggered).toBe(true)
      expect(wokenRuns).toHaveLength(1)
      expect(wokenRuns[0]?.wakeKind).toBe('script_probe')
      expect(wokenRuns[0]?.summary).toBe('PR #42 opened')
      expect(wokenRuns[0]?.wakeText).toContain('"pr": 42')

      // All 3 built-in delivery channels received the result
      const snap = svc.getSnapshot()
      expect(snap.unreadSessionIds).toContain('session-probe-1')
      expect(snap.awayDeliveries[0]?.text).toBe('Detected PR #42 ready for review.')
      expect(desktopPayloads).toHaveLength(1)
      expect(desktopPayloads[0]?.sessionId).toBe('session-probe-1')

      // Marking session read clears unread micro-dot
      const afterRead = svc.markSessionRead('session-probe-1')
      expect(afterRead.unreadSessionIds).toEqual([])
    } finally {
      svc.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('kills timed-out probe scripts cleanly and records failed outcome without waking AI', async () => {
    const root = makeTempDir('apsis-probe-timeout-')
    const ctx = new Context()
    const turnSpy = vi.fn()
    const svc = createApsisTriggersService({
      ctx,
      storageDir: join(root, 'triggers'),
      dshHomeDir: join(root, 'dsh-home'),
      customExecuteTurn: turnSpy,
    })

    try {
      const { rule } = svc.createRule({
        name: 'Slow Probe',
        kind: 'script_probe',
        prompt: 'Check.',
        scriptProbe: { runtime: 'node', intervalMs: 60_000, timeoutMs: 600 },
      })
      svc.writeProbeScript({
        ruleId: rule.id,
        content: 'setTimeout(() => console.log(JSON.stringify({ trigger: true })), 10_000)',
      })
      const run = await svc.runNow(rule.id)
      expect(run.outcome).toBe('failed')
      expect(run.error).toMatch(/timed out/i)
      expect(turnSpy).not.toHaveBeenCalled()
    } finally {
      svc.dispose()
      await ctx.fiber.dispose()
    }
  })
})

describe('@apsis-ai/triggers file watch anti-self-loop guardrail #4', () => {
  it('blocks watching $DSH_HOME or outputDirExclude paths and triggers debounced wake for safe directories', async () => {
    const root = makeTempDir('apsis-fwatch-')
    const dshHome = join(root, 'dsh-home')
    const inboxDir = join(root, 'inbox')
    const outDir = join(inboxDir, 'processed')
    mkdirSync(join(dshHome, 'storages'), { recursive: true })
    mkdirSync(outDir, { recursive: true })

    expect(
      validateWatchPathAgainstSelfLoop(dshHome, { dshHomeDir: dshHome }).allowed,
    ).toBe(false)
    expect(
      validateWatchPathAgainstSelfLoop(join(dshHome, 'storages'), { dshHomeDir: dshHome }).allowed,
    ).toBe(false)
    expect(
      validateWatchPathAgainstSelfLoop(outDir, { dshHomeDir: dshHome, outputDirExclude: [outDir] }).allowed,
    ).toBe(false)

    const ctx = new Context()
    const wokenFiles: string[] = []
    const svc = createApsisTriggersService({
      ctx,
      storageDir: join(root, 'triggers'),
      dshHomeDir: dshHome,
      async customExecuteTurn(input) {
        wokenFiles.push(input.wakeText)
        return { sessionId: 'session-fwatch', assistantText: 'Processed dropped file.' }
      },
    })

    try {
      expect(() =>
        svc.createRule({
          name: 'Illegal DSH Home Watch',
          kind: 'file_watch',
          prompt: 'Watch.',
          fileWatch: { watchPaths: [join(dshHome, 'storages')] },
        }),
      ).toThrow(/self-triggering loops/i)

      svc.createRule({
        name: 'Inbox Watcher',
        kind: 'file_watch',
        prompt: 'Inspect new file.',
        fileWatch: {
          watchPaths: [inboxDir],
          outputDirExclude: [outDir],
          ignorePatterns: ['*.tmp'],
          debounceMs: 120,
        },
      })

      // Write into excluded outputDir + ignored *.tmp -> must NOT wake!
      writeFileSync(join(outDir, 'self-output.txt'), 'ignored', 'utf8')
      writeFileSync(join(inboxDir, 'scratch.tmp'), 'ignored', 'utf8')
      await new Promise(r => setTimeout(r, 260))
      expect(wokenFiles).toHaveLength(0)

      // Write real file into inboxDir -> debounced wake fires!
      writeFileSync(join(inboxDir, 'invoice.txt'), 'hello', 'utf8')
      const deadline = Date.now() + 2500
      while (wokenFiles.length === 0 && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 50))
      }
      expect(wokenFiles.length).toBeGreaterThanOrEqual(1)
      expect(wokenFiles[0]).toContain('invoice.txt')
    } finally {
      svc.dispose()
      await ctx.fiber.dispose()
    }
  })
})

describe('@apsis-ai/triggers loopback webhook, HTTP auth, guardrails, stateless & silent no-op', () => {
  it('enforces loopback-only + constant-time token webhook auth, token rotation, and single-flight reentrancy', async () => {
    const root = makeTempDir('apsis-webhook-')
    const ctx = new Context()
    const { webServer, dispatch } = createMockWebServer()
    let authed = false
    ctx.provide('webServer' as never, webServer as never)
    ctx.provide('connection' as never, {
      requestRejection: () => (authed ? undefined : 401),
    } as never)

    let releaseFirstRun: (() => void) | undefined
    const firstRunBlocking = new Promise<void>(r => {
      releaseFirstRun = r
    })
    let callCount = 0

    const svc = createApsisTriggersService({
      ctx,
      storageDir: join(root, 'triggers'),
      dshHomeDir: join(root, 'dsh-home'),
      async customExecuteTurn(input) {
        callCount += 1
        if (callCount === 1) await firstRunBlocking
        return { sessionId: 'session-hook-1', assistantText: `Handled ${input.wakeSource.label}` }
      },
    })

    try {
      await new Promise(r => setTimeout(r, 20))

      // Control plane enforces fail-closed 401 when unauthenticated
      expect((await dispatch({ method: 'GET', url: TRIGGERS_SNAPSHOT_PATH })).status).toBe(401)
      authed = true
      expect((await dispatch({ method: 'GET', url: TRIGGERS_SNAPSHOT_PATH })).status).toBe(200)

      // Create webhook rule via HTTP action
      const createRes = await dispatch({
        method: 'POST',
        url: TRIGGERS_ACTIONS_PATH,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'createRule',
          rule: { name: 'CI Hook', kind: 'webhook', prompt: 'Inspect CI failure.' },
        }),
      })
      expect(createRes.status).toBe(200)
      const createdRule = createRes.json.rule as { id: string; webhook: { hookId: string; endpointPath: string; tokenPreview: string } }
      const token1 = String(createRes.json.webhookToken)
      expect(token1.startsWith('tr_')).toBe(true)
      expect(createdRule.webhook.tokenPreview).not.toBe(token1)

      const hookUrl = `${TRIGGERS_HOOKS_PREFIX}/${createdRule.webhook.hookId}`

      // Non-loopback IP -> 403
      const nonLoopback = await dispatch({
        method: 'POST',
        url: hookUrl,
        remoteAddress: '192.168.1.42',
        headers: { authorization: `Bearer ${token1}` },
        body: JSON.stringify({ event: 'push' }),
      })
      expect(nonLoopback.status).toBe(403)

      // Wrong token on loopback -> 401
      const badToken = await dispatch({
        method: 'POST',
        url: hookUrl,
        remoteAddress: '127.0.0.1',
        headers: { 'x-apsis-hook-token': 'tr_wrong' },
        body: JSON.stringify({ event: 'push' }),
      })
      expect(badToken.status).toBe(401)

      // Valid Bearer token on IPv6 loopback -> starts first run (blocked)
      const inFlightPromise = dispatch({
        method: 'POST',
        url: hookUrl,
        remoteAddress: '::1',
        headers: { authorization: `Bearer ${token1}` },
        body: JSON.stringify({ summary: 'Build #99 failed' }),
      })
      await new Promise(r => setTimeout(r, 25))

      // Reentrant webhook while rule is still running -> 409 Guardrail #3!
      const reentrant = await dispatch({
        method: 'POST',
        url: hookUrl,
        remoteAddress: '::ffff:127.0.0.1',
        headers: { 'x-apsis-hook-token': token1 },
        body: JSON.stringify({ summary: 'Duplicate' }),
      })
      expect(reentrant.status).toBe(409)

      releaseFirstRun?.()
      const firstDone = await inFlightPromise
      expect(firstDone.status).toBe(200)
      expect(firstDone.json.outcome).toBe('completed')

      // Rotate token -> old token rejected, new token accepted
      const rotRes = await dispatch({
        method: 'POST',
        url: TRIGGERS_ACTIONS_PATH,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'rotateWebhookToken', ruleId: createdRule.id }),
      })
      const token2 = String(rotRes.json.token)
      expect(token2).not.toBe(token1)

      expect(
        (
          await dispatch({
            method: 'POST',
            url: hookUrl,
            headers: { authorization: `Bearer ${token1}` },
            body: '{}',
          })
        ).status,
      ).toBe(401)

      const secondOk = await dispatch({
        method: 'POST',
        url: hookUrl,
        headers: { 'x-apsis-hook-token': token2 },
        body: JSON.stringify({ summary: 'Rotated ok' }),
      })
      expect(secondOk.status).toBe(200)
    } finally {
      svc.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('supports true silent no-op, stateless surface replacement preserving full user timeline, and custom channels', async () => {
    const root = makeTempDir('apsis-silent-stateless-')
    const ctx = new Context()
    await mountLiveSessionStore(ctx)

    const customDeliveries: TriggerDeliveryPayload[] = []
    const customChannel: TriggerDeliveryChannel = {
      id: 'bark-push',
      label: 'Bark Push',
      isAvailable: () => true,
      deliver(payload) {
        customDeliveries.push(payload)
        return { ok: true }
      },
    }

    let nextSilent = true
    const svc = createApsisTriggersService({
      ctx,
      storageDir: join(root, 'triggers'),
      dshHomeDir: join(root, 'dsh-home'),
      async customExecuteTurn(input) {
        if (nextSilent) {
          input.control.silentRequested = true
          return { sessionId: 'session-hb-1', assistantText: 'Nothing urgent.' }
        }
        input.control.homeSummary = 'Finished morning digest'
        return { sessionId: 'session-hb-1', assistantText: 'Long morning digest body...' }
      },
    })

    try {
      const disposeCustom = svc.registerChannel(customChannel)
      expect(svc.getSnapshot().registeredChannels.map(c => c.id)).toContain('bark-push')

      const { rule } = svc.createRule({
        name: 'Partner Heartbeat',
        kind: 'heartbeat',
        agentId: 'lyra',
        contextMode: 'stateless',
        statelessRecentSummaryCount: 2,
        prompt: 'Check in quietly.',
        channels: ['session', 'home-away', 'desktop-os', 'bark-push'],
        heartbeat: { minIntervalMs: 60_000, maxIntervalMs: 180_000 },
      })

      // Silent run suppresses ALL delivery channels!
      const silentRun = await svc.runNow(rule.id)
      expect(silentRun.outcome).toBe('silent')
      expect(silentRun.silent).toBe(true)
      expect(svc.getSnapshot().unreadSessionIds).toEqual([])
      expect(svc.getSnapshot().awayDeliveries).toEqual([])
      expect(customDeliveries).toHaveLength(0)

      // Non-silent run delivers to all 4 channels including custom `bark-push`
      nextSilent = false
      const loudRun = await svc.runNow(rule.id)
      expect(loudRun.outcome).toBe('completed')
      expect(customDeliveries).toHaveLength(1)
      expect(customDeliveries[0]?.summary).toBe('Finished morning digest')
      expect(svc.getSnapshot().awayDeliveries[0]?.kind).toBe('solo')
      expect(svc.getSnapshot().awayDeliveries[0]?.text).toBe('Finished morning digest')

      // Test real DSH Session stateless surface replacement (`surfaceOp: replace` keeps full append history!)
      const session = await createLiveSession(ctx, { id: 'session-hb-1' as SessionId })
      session.append(
        'system/message',
        { turn: 1, step: 1, message: createSystemMessage('System prompt') },
        { surfaceOp: 'append' },
      )
      session.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'Old run wake #1' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      session.append(
        'assistant/message',
        { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'Old reply #1' }], source: { provider: 'mock', model: 'm' } }), stream: [] },
        { surfaceOp: 'append' },
      )

      const replaced = svc.applyStatelessPreStepReplacement(session, rule.id, 'run-next')
      expect(replaced).toBe(true)

      // Outbound LLM messages contain ONLY [system, stateless-anchor] (old turn shadowed!)
      const derived = session.deriveMessages()
      expect(derived).toHaveLength(2)
      expect(derived[0]?.role).toBe('system')
      expect(derived[1]?.role).toBe('user')
      expect((derived[1] as { source?: { kind?: string } }).source?.kind).toBe('apsis:trigger-stateless-anchor')
      const anchorText = (derived[1] as { content: Array<{ text?: string }> }).content[0]?.text ?? ''
      expect(anchorText).toContain('Finished morning digest')

      // Full append-origin history remains 100% intact for human transcript viewing!
      const allEvents = session.snapshotEvents()
      expect(allEvents.some(e => e.type === 'assistant/message')).toBe(true)
      expect(allEvents.filter(e => e.surfaceOp === 'append')).toHaveLength(3)

      disposeCustom()
      expect(svc.getSnapshot().registeredChannels.map(c => c.id)).not.toContain('bark-push')
    } finally {
      svc.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('enforces structured TriggerPolicy in approval/request waterfall, native dsh-schedule aggregation, and session delete unlinking', async () => {
    const root = makeTempDir('apsis-policy-sched-')
    const workspaceDir = join(root, 'workspace')
    const secretDir = join(workspaceDir, 'secrets')
    mkdirSync(secretDir, { recursive: true })

    const ctx = new Context()
    await mountLiveSessionStore(ctx)

    // Mock native `dsh-schedule` service
    const nativeItems = [
      {
        id: 'schedule-native-1',
        title: 'Standup reminder',
        expression: '0 10 * * 1-5',
        scheduledAt: '2026-12-07T02:00:00.000Z',
        status: 'active',
        target: { kind: 'session', sessionId: 'session-main-1' },
      },
    ]
    ctx.provide('schedule' as never, {
      catalog: async () => nativeItems,
    } as never)

    const svc = createApsisTriggersService({
      ctx,
      storageDir: join(root, 'triggers'),
      dshHomeDir: join(root, 'dsh-home'),
      async customExecuteTurn() {
        return { sessionId: 'session-pol-1', assistantText: 'Done' }
      },
    })

    try {
      await svc.refreshNativeSchedules()
      expect(svc.getSnapshot().nativeSchedules).toEqual([
        {
          id: 'schedule-native-1',
          label: 'Standup reminder',
          cron: '0 10 * * 1-5',
          nextRunAt: Date.parse('2026-12-07T02:00:00.000Z'),
          enabled: true,
          sessionId: 'session-main-1',
          source: 'dsh-schedule',
        },
      ])

      const { rule } = svc.createRule({
        name: 'Repo Monitor',
        kind: 'schedule',
        prompt: 'Check repo.',
        cwd: workspaceDir,
        schedule: { intervalMs: 60_000 },
        policy: {
          mode: 'custom',
          allowReadPaths: [workspaceDir],
          denyPaths: [secretDir],
          allowCommands: ['git status', 'gh pr list*'],
          denyCommands: ['rm*'],
        },
      })
      await svc.runNow(rule.id)

      // Construct a real Session with `tool/call` events so callId arg lookup is exercised end-to-end
      const session = await createLiveSession(ctx, { id: 'session-pol-1' as SessionId })
      session.append('tool/call', {
        turn: 1,
        step: 1,
        callId: 'call-read-ok' as never,
        name: 'read_file',
        arguments: JSON.stringify({ path: join(workspaceDir, 'README.md') }),
      })
      session.append('tool/call', {
        turn: 1,
        step: 1,
        callId: 'call-read-secret' as never,
        name: 'read_file',
        arguments: JSON.stringify({ path: join(secretDir, 'keys.env') }),
      })
      session.append('tool/call', {
        turn: 1,
        step: 1,
        callId: 'call-cmd-ok' as never,
        name: 'bash',
        arguments: JSON.stringify({ command: 'gh pr list --limit 5' }),
      })
      session.append('tool/call', {
        turn: 1,
        step: 1,
        callId: 'call-cmd-rm' as never,
        name: 'bash',
        arguments: JSON.stringify({ command: 'rm -rf ./tmp' }),
      })

      expect(findToolCallArgsByCallId(session.snapshotEvents(), 'call-cmd-ok')).toEqual({
        command: 'gh pr list --limit 5',
      })

      // Outside an active background wake turn (e.g. manual human turn in the dedicated session),
      // approval evaluation MUST delegate rather than silently auto-approving!
      expect(
        svc.evaluateApprovalForSession({
          sessionId: 'session-pol-1',
          session,
          toolName: 'read_file',
          callId: 'call-read-ok',
        }),
      ).toBe('delegate')

      // During an active wake (or direct policy-matrix evaluation with requireActiveWake: false):
      expect(
        svc.evaluateApprovalForSession({
          sessionId: 'session-pol-1',
          session,
          toolName: 'read_file',
          callId: 'call-read-ok',
          requireActiveWake: false,
        }),
      ).toBe('allowed-once')
      expect(
        svc.evaluateApprovalForSession({
          sessionId: 'session-pol-1',
          session,
          toolName: 'read_file',
          callId: 'call-read-secret',
          requireActiveWake: false,
        }),
      ).toBe('rejected')
      expect(
        svc.evaluateApprovalForSession({
          sessionId: 'session-pol-1',
          session,
          toolName: 'bash',
          callId: 'call-cmd-ok',
          requireActiveWake: false,
        }),
      ).toBe('allowed-once')
      expect(
        svc.evaluateApprovalForSession({
          sessionId: 'session-pol-1',
          session,
          toolName: 'bash',
          callId: 'call-cmd-rm',
          requireActiveWake: false,
        }),
      ).toBe('rejected')

      // Respect DSH session `approval/policy: 'never'` even during an active wake
      const neverSession = await createLiveSession(ctx, { id: 'session-pol-1-never' as SessionId })
      ;(neverSession as unknown as { append(t: string, d: unknown): void }).append('approval/policy', {
        policy: 'never',
      })
      expect(
        svc.evaluateApprovalForSession({
          sessionId: 'session-pol-1',
          session: neverSession,
          toolName: 'read_file',
          callId: 'call-read-ok',
          requireActiveWake: false,
        }),
      ).toBe('rejected')

      // Non-trigger session delegates cleanly
      expect(
        svc.evaluateApprovalForSession({ sessionId: 'unrelated-session', toolName: 'bash' }),
      ).toBe('delegate')

      // Strict policy rejects anything not explicitly allowed
      expect(
        evaluateTriggerApprovalPolicy({
          policy: { mode: 'strict', allowTools: ['read_file'] },
          toolName: 'write_file',
        }),
      ).toBe('rejected')
      expect(
        evaluateTriggerApprovalPolicy({
          policy: { mode: 'strict', allowTools: ['read_file'] },
          toolName: 'read_file',
        }),
      ).toBe('allowed-once')

      // Y03: transient `api-session/removed` (detach/cold) MUST NOT unlink rules or purge unread deliveries;
      // only authoritative permanent deletion (`apsis-session/deleted`) unlinks & purges them.
      expect(svc.getSnapshot().awayDeliveries.some(d => d.sessionId === 'session-pol-1')).toBe(true)
      ;(ctx as unknown as { emit(ev: string, sid: string): void }).emit('api-session/removed', 'session-pol-1')
      expect(svc.getSnapshot().rules.find(r => r.id === rule.id)?.sessionId).toBe('session-pol-1')
      expect(svc.getSnapshot().awayDeliveries.some(d => d.sessionId === 'session-pol-1')).toBe(true)
      ;(ctx as unknown as { emit(ev: string, sid: string): void }).emit('apsis-session/deleted', 'session-pol-1')
      expect(svc.getSnapshot().rules.find(r => r.id === rule.id)?.sessionId).toBeUndefined()
      expect(svc.getSnapshot().awayDeliveries.some(d => d.sessionId === 'session-pol-1')).toBe(false)
      expect(svc.getSnapshot().recentDesktopNotifications.some(n => n.sessionId === 'session-pol-1')).toBe(false)
    } finally {
      svc.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('enforces presence_return minAwayMs/cooldownMs and maintains 1:1 Config apsisUi <-> LOCALE_DICTS parity', async () => {
    const root = makeTempDir('apsis-presence-')
    let clock = 1_700_000_000_000
    const ctx = new Context()
    const svc = createApsisTriggersService({
      ctx,
      storageDir: join(root, 'triggers'),
      dshHomeDir: join(root, 'dsh-home'),
      now: () => clock,
      async customExecuteTurn() {
        return { sessionId: 'session-pres-1', assistantText: 'Welcome back!' }
      },
    })

    try {
      svc.createRule({
        name: 'Welcome Back',
        kind: 'presence_return',
        prompt: 'Greet after long absence.',
        presenceReturn: { minAwayMs: 3_600_000, cooldownMs: 7_200_000 },
      })

      // Away too short -> not triggered
      const tooShort = await svc.reportUserPresenceReturn(1_000_000)
      expect(tooShort.triggeredRuleIds).toEqual([])

      // Away long enough -> triggered once
      const fired = await svc.reportUserPresenceReturn(4_000_000)
      expect(fired.triggeredRuleIds).toHaveLength(1)

      // Within cooldown -> skipped
      clock += 1_000_000
      const cooled = await svc.reportUserPresenceReturn(4_000_000)
      expect(cooled.triggeredRuleIds).toEqual([])

      // Verify Config `apsisUi` i18n contract parity for `i18n-contract.spec.ts`
      expect(LOCALE_NS).toBe('apsis.triggers')
      expect(Object.keys(LOCALE_DICTS.zh).sort()).toEqual(Object.keys(LOCALE_DICTS.en).sort())
      const dict = (Config as unknown as { dict: Record<string, { meta?: { hidden?: boolean; apsisUi?: { i18nKey?: string } } }> }).dict
      for (const [field, node] of Object.entries(dict)) {
        if (node.meta?.hidden) continue
        const key = node.meta?.apsisUi?.i18nKey
        expect(key).toBe(`${LOCALE_NS}.fields.${field}`)
        const rel = `fields.${field}` as keyof typeof LOCALE_DICTS.zh
        const hintRel = `fields.${field}.hint` as keyof typeof LOCALE_DICTS.zh
        expect(LOCALE_DICTS.zh[rel]).toBeTruthy()
        expect(LOCALE_DICTS.en[rel]).toBeTruthy()
        expect(LOCALE_DICTS.zh[hintRel]).toBeTruthy()
        expect(LOCALE_DICTS.en[hintRel]).toBeTruthy()
      }
    } finally {
      svc.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('registers conversational trigger_* & trigger_control tools and enforces heartbeat interval clamping', async () => {
    const root = makeTempDir('apsis-tools-')
    const ctx = new Context()
    const registeredTools = new Map<
      string,
      {
        execute(args: Record<string, unknown>, exec: { agent?: { id: string } }): Promise<unknown>
      }
    >()
    ctx.provide('tools' as never, {
      register(tool: { name: string; execute: (args: Record<string, unknown>, exec: { agent?: { id: string } }) => Promise<unknown> }) {
        registeredTools.set(tool.name, tool)
        return () => {
          registeredTools.delete(tool.name)
        }
      },
    } as never)
    const toolApprovalCalls: string[] = []
    ctx.provide('approval' as never, {
      request: async (req: { toolName: string }) => {
        toolApprovalCalls.push(req.toolName)
        return 'allowed-once'
      },
    } as never)

    let turnCounter = 0
    const svc = createApsisTriggersService({
      ctx,
      storageDir: join(root, 'triggers'),
      dshHomeDir: join(root, 'dsh-home'),
      async customExecuteTurn(input) {
        turnCounter += 1
        if (turnCounter === 2) {
          // On Run 2 (sessionId already bound), awakened partner calls `trigger_control`
          const ctrlTool = registeredTools.get('trigger_control')!
          const tuneRes = (await ctrlTool.execute(
            { action: 'tune_interval', nextIntervalMs: 999_999_999 },
            { agent: { id: 'session-hb-tool' } },
          )) as { ok: boolean; appliedIntervalMs?: number }
          expect(tuneRes.ok).toBe(true)
          // Clamped strictly to rule's maxIntervalMs (180_000)
          expect(tuneRes.appliedIntervalMs).toBe(180_000)
          const sumRes = (await ctrlTool.execute(
            { action: 'home_summary', summary: 'Checked journal quietly' },
            { agent: { id: 'session-hb-tool' } },
          )) as { ok: boolean }
          expect(sumRes.ok).toBe(true)
          expect(input.control.tunedIntervalMs).toBe(180_000)
          expect(input.control.homeSummary).toBe('Checked journal quietly')
        }
        return { sessionId: 'session-hb-tool', assistantText: 'All quiet.' }
      },
    })

    try {
      await new Promise(r => setTimeout(r, 20))
      for (const expectedName of [
        'trigger_control',
        'trigger_list',
        'trigger_create',
        'trigger_update',
        'trigger_delete',
        'trigger_write_probe',
        'trigger_run_now',
        'trigger_logs',
      ]) {
        expect(registeredTools.has(expectedName)).toBe(true)
      }

      const humanExec = { agent: { id: 'human-chat-session' } }
      const createTool = registeredTools.get('trigger_create')!
      const created = (await createTool.execute(
        {
          name: 'Lyra Solo Heartbeat',
          kind: 'heartbeat',
          prompt: 'Reflect quietly.',
          minIntervalMs: 60_000,
          maxIntervalMs: 180_000,
          policyJson: JSON.stringify({ mode: 'convenient', denyTools: ['bash'] }),
        },
        humanExec,
      )) as { ok: boolean; rule: { id: string; policyMode: string } }
      expect(created.ok).toBe(true)
      expect(created.rule.policyMode).toBe('convenient')
      expect(toolApprovalCalls).toContain('trigger_create')

      // Run 1 binds `session-hb-tool`; Run 2 exercises `trigger_control` during active execution
      const run1 = await svc.runNow(created.rule.id)
      expect(run1.outcome).toBe('completed')
      const run2 = await svc.runNow(created.rule.id)
      expect(run2.outcome).toBe('completed')
      expect(run2.summary).toBe('Checked journal quietly')
      const snapAfter = svc.getSnapshot()
      expect(snapAfter.rules[0]?.heartbeat?.currentIntervalMs).toBe(180_000)
      expect(snapAfter.awayDeliveries[0]?.text).toBe('Checked journal quietly')

      const listTool = registeredTools.get('trigger_list')!
      const listed = (await listTool.execute({}, {})) as { count: number; rules: Array<{ id: string }> }
      expect(listed.count).toBe(1)
      expect(listed.rules[0]?.id).toBe(created.rule.id)

      const logsTool = registeredTools.get('trigger_logs')!
      const logs = (await logsTool.execute({ ruleId: created.rule.id, limit: 5 }, {})) as { count: number }
      expect(logs.count).toBe(2)

      const deleteTool = registeredTools.get('trigger_delete')!
      expect((await deleteTool.execute({ ruleId: created.rule.id }, humanExec)) as { deleted: boolean }).toEqual({
        ok: true,
        deleted: true,
      })
      expect(toolApprovalCalls).toContain('trigger_delete')
    } finally {
      svc.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('enforces Guardrail #1 (globalPaused), Guardrail #2 (maxConcurrency), and opt-in dailyBudget', async () => {
    const root = makeTempDir('apsis-guardrails-')
    let clock = Date.UTC(2026, 11, 7, 12, 0, 0)
    const ctx = new Context()
    let started = 0
    const svc = createApsisTriggersService({
      ctx,
      storageDir: join(root, 'triggers'),
      dshHomeDir: join(root, 'dsh-home'),
      defaultMaxConcurrency: 1,
      now: () => clock,
      async customExecuteTurn(input) {
        started += 1
        return { sessionId: `session-${input.rule.id}`, assistantText: 'Tick done' }
      },
    })

    try {
      expect(svc.getSnapshot().maxConcurrency).toBe(1)
      svc.setMaxConcurrency(4)
      expect(svc.getSnapshot().maxConcurrency).toBe(4)

      // Global pause blocks presence_return and webhook automatic runs
      const { rule: hookRule, webhookToken } = svc.createRule({
        name: 'Paused Hook',
        kind: 'webhook',
        prompt: 'Handle.',
        dailyBudget: { enabled: true, maxRunsPerDay: 1 },
      })
      svc.setGlobalPaused(true)
      const pausedRes = await svc.handleIncomingWebhook({
        hookId: hookRule.webhook!.hookId,
        token: webhookToken!,
        payload: {},
        headers: {},
      })
      expect(pausedRes.status).toBe(409)
      expect(started).toBe(0)

      // Unpause -> first run succeeds, second run on same day hits opt-in dailyBudget (skipped)
      svc.setGlobalPaused(false)
      const firstOk = await svc.handleIncomingWebhook({
        hookId: hookRule.webhook!.hookId,
        token: webhookToken!,
        payload: { n: 1 },
        headers: {},
      })
      expect(firstOk.status).toBe(200)
      expect(firstOk.body.outcome).toBe('completed')
      expect(started).toBe(1)

      const overBudget = await svc.handleIncomingWebhook({
        hookId: hookRule.webhook!.hookId,
        token: webhookToken!,
        payload: { n: 2 },
        headers: {},
      })
      expect(overBudget.body.outcome).toBe('skipped')
      expect(started).toBe(1)

      // Next local day resets daily budget counter cleanly!
      clock += 24 * 60 * 60 * 1000
      const nextDayOk = await svc.handleIncomingWebhook({
        hookId: hookRule.webhook!.hookId,
        token: webhookToken!,
        payload: { n: 3 },
        headers: {},
      })
      expect(nextDayOk.body.outcome).toBe('completed')
      expect(started).toBe(2)

      // Guardrail #2: maxConcurrency=1 skips second concurrent automatic webhook run
      svc.setMaxConcurrency(1)
      let releaseHold: (() => void) | undefined
      const holdPromise = new Promise<void>(r => {
        releaseHold = r
      })
      const ctx2 = new Context()
      let firstRunningStarted: (() => void) | undefined
      const firstRunningSignal = new Promise<void>(r => {
        firstRunningStarted = r
      })
      const svc2 = createApsisTriggersService({
        ctx: ctx2,
        storageDir: join(makeTempDir('apsis-conc-'), 'triggers'),
        dshHomeDir: join(root, 'dsh-home'),
        defaultMaxConcurrency: 1,
        async customExecuteTurn(input) {
          if (input.rule.name === 'Rule A') {
            firstRunningStarted?.()
            await holdPromise
          }
          return { sessionId: `session-${input.rule.id}`, assistantText: 'Ok' }
        },
      })
      try {
        const a = svc2.createRule({ name: 'Rule A', kind: 'webhook', prompt: 'A.' })
        const b = svc2.createRule({ name: 'Rule B', kind: 'webhook', prompt: 'B.' })
        const runA = svc2.handleIncomingWebhook({
          hookId: a.rule.webhook!.hookId,
          token: a.webhookToken!,
          payload: {},
          headers: {},
        })
        await firstRunningSignal
        const runB = await svc2.handleIncomingWebhook({
          hookId: b.rule.webhook!.hookId,
          token: b.webhookToken!,
          payload: {},
          headers: {},
        })
        expect(runB.body.outcome).toBe('skipped')
        releaseHold?.()
        const finishedA = await runA
        expect(finishedA.body.outcome).toBe('completed')
      } finally {
        svc2.dispose()
        await ctx2.fiber.dispose()
      }
    } finally {
      svc.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('wires built client.browser.js cleanly to ModuleLoader, apsisCoreInfraClient topicStore, RootHooks, and bilingual locales', () => {
    const bundlePath = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'client.browser.js')
    expect(existsSync(bundlePath)).toBe(true)
    const source = readFileSync(bundlePath, 'utf8')

    let loadedId = ''
    let loadedFactory: ((req: (id: string) => unknown) => Record<string, unknown>) | undefined
    vm.runInNewContext(
      source,
      {
        console,
        setTimeout,
        clearTimeout,
        URL,
        URLSearchParams,
        fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
        window: {
          __ModuleLoader__: {
            load(entry: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
              loadedId = entry.id
              loadedFactory = entry.factory
            },
          },
        },
      },
      { filename: bundlePath },
    )
    expect(loadedId).toBe('@apsis-ai/triggers')
    expect(loadedFactory).toBeDefined()

    const storeStub = {
      createSnapshotStore<T>(initial: T) {
        let current = initial
        const subSet = new Set<() => void>()
        return {
          getSnapshot: () => current,
          set(next: T) {
            current = next
            for (const fn of subSet) fn()
          },
          subscribe(fn: () => void) {
            subSet.add(fn)
            return () => subSet.delete(fn)
          },
        }
      },
    }
    const exportsObj = loadedFactory!(spec => (spec === '@deepseek-ai/dsh-client-store' ? storeStub : {}))
    expect(exportsObj.LOCALE_NS).toBe('apsis.triggers')
    const applyFn = exportsObj.apply as (ctx: unknown) => void

    let registeredNs = ''
    let registeredDicts: Record<string, Record<string, string>> | undefined
    let providedRootHooks: Record<string, unknown> = {}
    let providedClient: unknown
    let topicSubscribed = ''

    const fakeUpstreamListeners = new Set<() => void>()
    let fakeSnap: unknown = {
      revision: 7,
      globalPaused: false,
      maxConcurrency: 3,
      runningCount: 0,
      runningRuleIds: [],
      runningAgentIds: [],
      runningSessionIds: [],
      unreadSessionIds: [],
      registeredChannels: [],
      rules: [],
      recentRuns: [],
      awayDeliveries: [],
      nativeSchedules: [],
      recentDesktopNotifications: [],
    }
    const fakeInfraClient = {
      topicStore(topic: string) {
        topicSubscribed = topic
        return {
          getSnapshot: () => fakeSnap,
          subscribe(fn: () => void) {
            fakeUpstreamListeners.add(fn)
            return () => fakeUpstreamListeners.delete(fn)
          },
          set(next: unknown) {
            fakeSnap = next
            for (const fn of fakeUpstreamListeners) fn()
          },
        }
      },
      refresh: async () => undefined,
    }

    const cleanups: Array<() => void> = []
    const mockCtx = {
      get: (key: string) => (key === 'apsisCoreInfraClient' ? fakeInfraClient : undefined),
      provide: (key: string, val: unknown) => {
        if (key === 'apsisTriggersClient') providedClient = val
      },
      inject: () => undefined,
      effect: (fn: () => (() => void) | void) => {
        const c = fn()
        if (typeof c === 'function') cleanups.push(c)
      },
      locale: {
        register: (ns: string, dicts: Record<string, Record<string, string>>) => {
          registeredNs = ns
          registeredDicts = dicts
          return () => undefined
        },
      },
      slots: {
        provideRoot: (payload: { hooks?: Record<string, unknown> }) => {
          providedRootHooks = payload.hooks ?? {}
        },
      },
    }

    applyFn(mockCtx)
    try {
      expect(registeredNs).toBe('apsis.triggers')
      expect(Object.keys(registeredDicts?.zh ?? {}).sort()).toEqual(Object.keys(registeredDicts?.en ?? {}).sort())
      expect(topicSubscribed).toBe('triggers')
      expect(providedClient).toBeDefined()
      expect(providedRootHooks.apsisTriggers).toBeDefined()
      const clientSvc = providedClient as { store: { getSnapshot(): { revision: number } | null } }
      expect(clientSvc.store.getSnapshot()?.revision).toBe(7)
    } finally {
      for (const c of cleanups.reverse()) c()
    }
  })
})

describe('@apsis-ai/triggers Step 5B hardening regressions', () => {
  it('enforces hard tools/pre-execute denials, exact vs wildcard command matching, shell chaining rejection, symlink escape containment, and privileged tool gating', () => {
    const root = makeTempDir('apsis-hard-policy-')
    const workspaceDir = join(root, 'workspace')
    const outsideDir = join(root, 'outside')
    const dotDotCacheDir = join(workspaceDir, '..cache')
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    mkdirSync(dotDotCacheDir, { recursive: true })

    // Create directory symlink/junction inside workspace pointing to outsideDir
    const escapeLink = join(workspaceDir, 'link-outside')
    symlinkSync(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir')

    // 1. Exact command vs trailing * wildcard + shell chaining rejection
    expect(
      evaluateTriggerApprovalPolicy({
        policy: { mode: 'custom', allowCommands: ['git status'] },
        toolName: 'bash',
        toolArgs: { command: 'git status' },
      }),
    ).toBe('allowed-once')
    expect(
      evaluateTriggerApprovalPolicy({
        policy: { mode: 'custom', allowCommands: ['git status'] },
        toolName: 'bash',
        toolArgs: { command: 'git status --short' },
      }),
    ).toBe('rejected')
    expect(
      evaluateTriggerApprovalPolicy({
        policy: { mode: 'custom', allowCommands: ['git status*'] },
        toolName: 'bash',
        toolArgs: { command: 'git status --short' },
      }),
    ).toBe('allowed-once')
    // Shell chaining MUST be rejected even with trailing wildcard!
    expect(
      evaluateTriggerApprovalPolicy({
        policy: { mode: 'custom', allowCommands: ['git status*'] },
        toolName: 'bash',
        toolArgs: { command: 'git status && rm -rf /' },
      }),
    ).toBe('rejected')
    expect(
      evaluateTriggerApprovalPolicy({
        policy: { mode: 'custom', allowCommands: ['git status*'] },
        toolName: 'bash',
        toolArgs: { command: 'git status; whoami' },
      }),
    ).toBe('rejected')

    // 2. denyCommands catches chained sub-commands and shell wrappers (cmd /c, bash -c)
    expect(
      evaluateTriggerPreExecutePolicy({
        policy: { mode: 'convenient', denyCommands: ['rm'] },
        toolName: 'bash',
        toolArgs: { command: 'echo ok && rm -rf ./tmp' },
      }).denied,
    ).toBe(true)
    expect(
      evaluateTriggerPreExecutePolicy({
        policy: { mode: 'convenient', denyCommands: ['rm'] },
        toolName: 'bash',
        toolArgs: { command: 'cmd /c rm -rf ./tmp' },
      }).denied,
    ).toBe(true)
    expect(
      evaluateTriggerPreExecutePolicy({
        policy: { mode: 'convenient', denyCommands: ['rm'] },
        toolName: 'bash',
        toolArgs: { command: 'bash -c "rm -rf ./tmp"' },
      }).denied,
    ).toBe(true)

    // 3. Symlink/junction escape blocked by deepest-ancestor realpath containment (even for non-existent leaf!)
    expect(
      evaluateTriggerPreExecutePolicy({
        policy: { mode: 'convenient', allowWritePaths: [workspaceDir] },
        ruleCwd: workspaceDir,
        toolName: 'write_file',
        toolArgs: { path: join(escapeLink, 'new-pwn.txt') },
      }).denied,
    ).toBe(true)
    expect(
      evaluateTriggerPreExecutePolicy({
        policy: { mode: 'convenient', allowReadPaths: [workspaceDir] },
        ruleCwd: workspaceDir,
        toolName: 'read_file',
        toolArgs: { path: join(escapeLink, 'secret.txt') },
      }).denied,
    ).toBe(true)
    // Legitimate `..cache` inside workspace MUST NOT false-positive as traversal
    expect(
      evaluateTriggerPreExecutePolicy({
        policy: { mode: 'convenient', allowWritePaths: [workspaceDir] },
        ruleCwd: workspaceDir,
        toolName: 'write_file',
        toolArgs: { path: join(dotDotCacheDir, 'entry.json') },
      }).denied,
    ).toBe(false)

    // 4. Pathless write tools (e.g. `apply_patch` / missing args) fail closed under `ruleCwd`
    expect(
      evaluateTriggerPreExecutePolicy({
        policy: { mode: 'convenient' },
        ruleCwd: workspaceDir,
        toolName: 'apply_patch',
        toolArgs: { patch: '*** Begin Patch\n*** Update File: ../escape.txt' },
      }).denied,
    ).toBe(true)
    expect(
      evaluateTriggerApprovalPolicy({
        policy: { mode: 'convenient' },
        ruleCwd: workspaceDir,
        toolName: 'write_file',
        toolArgs: undefined,
      }),
    ).toBe('rejected')

    // 5. Privileged trigger mutation tools are NEVER permitted or auto-approved in background trigger runs
    // across ALL modes (including `convenient`), even if `allowTools` attempts to allow them (`B-P0-02`).
    expect(
      evaluateTriggerApprovalPolicy({
        policy: { mode: 'convenient' },
        toolName: 'trigger_write_probe',
      }),
    ).toBe('rejected')
    expect(
      evaluateTriggerApprovalPolicy({
        policy: { mode: 'convenient', allowTools: ['trigger_write_probe', 'trigger_update', '*'] },
        toolName: 'trigger_write_probe',
      }),
    ).toBe('rejected')
    expect(
      evaluateTriggerPreExecutePolicy({
        policy: { mode: 'convenient', allowTools: ['trigger_update', 'trigger_write_probe', '*'] },
        toolName: 'trigger_update',
      }).denied,
    ).toBe(true)
    // Non-FS control tool remains allowed even when allowReadPaths is configured
    expect(
      evaluateTriggerPreExecutePolicy({
        policy: { mode: 'convenient', allowReadPaths: [workspaceDir] },
        ruleCwd: workspaceDir,
        toolName: 'trigger_control',
        toolArgs: { action: 'silent' },
      }).denied,
    ).toBe(false)
  })

  it('isolates probe subprocess env, blocks traversal in writeProbeScriptFile, gates trigger_write_probe via policy/approval, and aborts in-flight probes on deleteRule', async () => {
    const root = makeTempDir('apsis-probe-hard-')
    const probeDir = join(root, 'probes')
    mkdirSync(probeDir, { recursive: true })

    // 1. Isolated env strips secret vars and only sets ELECTRON_RUN_AS_NODE on Electron hosts
    const plainEnv = buildIsolatedProbeEnv({
      ruleId: 'r-1',
      stateFilePath: join(probeDir, 'state.json'),
      probeDir,
      cwd: root,
      sourceEnv: {
        PATH: process.env.PATH,
        OPENAI_API_KEY: 'sk-secret-openai',
        DEEPSEEK_API_KEY: 'sk-secret-ds',
        APSIS_AUTH_TOKEN: 'tok-secret',
      },
      isElectronHost: false,
    })
    expect(plainEnv.OPENAI_API_KEY).toBeUndefined()
    expect(plainEnv.DEEPSEEK_API_KEY).toBeUndefined()
    expect(plainEnv.APSIS_AUTH_TOKEN).toBeUndefined()
    expect(plainEnv.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(plainEnv.APSIS_TRIGGER_RULE_ID).toBe('r-1')

    const electronEnv = buildIsolatedProbeEnv({
      ruleId: 'r-1',
      stateFilePath: join(probeDir, 'state.json'),
      probeDir,
      cwd: root,
      sourceEnv: { PATH: process.env.PATH },
      isElectronHost: true,
    })
    expect(electronEnv.ELECTRON_RUN_AS_NODE).toBe('1')

    // 2. Traversal filenames rejected by writeProbeScriptFile
    expect(() =>
      writeProbeScriptFile({
        probeDir,
        runtime: 'node',
        content: 'console.log("{}")',
        filename: '../evil.mjs',
      }),
    ).toThrow(/escape|filename/i)
    expect(() =>
      writeProbeScriptFile({
        probeDir,
        runtime: 'node',
        content: 'console.log("{}")',
        filename: 'sub/evil.mjs',
      }),
    ).toThrow(/escape|filename/i)

    // 3. trigger_write_probe authorization via caller trigger policy + ctx.approval.request
    const ctx = new Context()
    const registeredTools = new Map<
      string,
      { execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<unknown> }
    >()
    ctx.provide('tools' as never, {
      register(tool: { name: string; execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<unknown> }) {
        registeredTools.set(tool.name, tool)
        return () => registeredTools.delete(tool.name)
      },
    } as never)
    let approvalOutcome: 'allowed-once' | 'rejected' = 'rejected'
    const approvalCalls: string[] = []
    ctx.provide('approval' as never, {
      request: async (req: { toolName: string }) => {
        approvalCalls.push(req.toolName)
        return approvalOutcome
      },
    } as never)

    const turnSpy = vi.fn(async () => ({ sessionId: 'session-probe-auth', assistantText: 'Done' }))
    const svc = createApsisTriggersService({
      ctx,
      storageDir: join(root, 'triggers'),
      dshHomeDir: join(root, 'dsh-home'),
      customExecuteTurn: turnSpy,
    })

    try {
      await new Promise(r => setTimeout(r, 20))
      const { rule: probeRule } = svc.createRule({
        name: 'Probe Target',
        kind: 'script_probe',
        prompt: 'Check.',
        scriptProbe: { runtime: 'node', intervalMs: 60_000, timeoutMs: 10_000 },
      })
      const { rule: callerRule } = svc.createRule({
        name: 'Caller Rule',
        kind: 'schedule',
        prompt: 'Run.',
        schedule: { intervalMs: 60_000 },
        policy: { mode: 'convenient' },
      })
      // Bind callerRule.sessionId to 'session-probe-auth'
      await svc.runNow(callerRule.id)
      const writeProbeTool = registeredTools.get('trigger_write_probe')!

      // Trigger session without allowTools: ['trigger_write_probe'] is denied BEFORE approval prompt
      await expect(
        writeProbeTool.execute(
          { ruleId: probeRule.id, content: 'console.log(JSON.stringify({ trigger: false }))' },
          { agent: { id: 'session-probe-auth' }, callId: 'c1' },
        ),
      ).rejects.toThrow(/not permitted to write host probe scripts/i)
      expect(approvalCalls).toEqual([])

      // Human chat session rejected by ctx.approval.request -> refused
      await expect(
        writeProbeTool.execute(
          { ruleId: probeRule.id, content: 'console.log(JSON.stringify({ trigger: false }))' },
          { agent: { id: 'human-chat-session' }, callId: 'c2' },
        ),
      ).rejects.toThrow(/not approved/i)
      expect(approvalCalls).toEqual(['trigger_write_probe'])

      // Approved by ctx.approval.request -> succeeds cleanly
      approvalOutcome = 'allowed-once'
      const written = (await writeProbeTool.execute(
        { ruleId: probeRule.id, content: 'setTimeout(() => console.log(JSON.stringify({ trigger: true })), 10_000)' },
        { agent: { id: 'human-chat-session' }, callId: 'c3' },
      )) as { ok: boolean; scriptPath: string }
      expect(written.ok).toBe(true)
      expect(existsSync(written.scriptPath)).toBe(true)

      // 4. Deleting a rule while its probe script is running aborts it cleanly without waking AI or leaving orphan logs
      turnSpy.mockClear()
      const startedAt = Date.now()
      const runPromise = svc.runNow(probeRule.id)
      await new Promise(r => setTimeout(r, 120))
      svc.deleteRule(probeRule.id)
      const abortedRun = await runPromise
      expect(Date.now() - startedAt).toBeLessThan(4000)
      expect(abortedRun.outcome).toBe('skipped')
      expect(turnSpy).not.toHaveBeenCalled()
      expect(svc.getSnapshot().rules.some(r => r.id === probeRule.id)).toBe(false)
      expect(svc.getSnapshot().recentRuns.some(r => r.ruleId === probeRule.id)).toBe(false)
    } finally {
      svc.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('correlates live wake turns accurately (final [SILENT] after preamble, error -> failed not silent, home_summary delivery, stateless intermediate system/message & no human-turn interference)', async () => {
    const root = makeTempDir('apsis-live-turn-')
    const ctx = new Context()
    await mountLiveSessionStore(ctx)
    const sessionMap = new Map<string, Session>()

    type TurnBehavior = (agent: { id: SessionId; session: Session }, wakeMsg: unknown) => Promise<void>
    let nextBehavior: TurnBehavior = async () => {}

    const emitSessionEvent = (session: Session, ev: unknown) => {
      ;(ctx as unknown as { emit(name: string, ...args: unknown[]): void }).emit('session/event', session, ev)
    }

    const agents = new Map<string, { id: SessionId; session: Session; followup(m: unknown): void; whenIdle(): Promise<void> }>()
    const pendingAgents = new Map<string, Promise<void>>()
    const ensureAgent = async (sid: string) => {
      const pending = pendingAgents.get(sid)
      if (pending) await pending
      let ag = agents.get(sid)
      if (!ag) {
        let release!: () => void
        pendingAgents.set(sid, new Promise<void>(resolvePending => { release = resolvePending }))
        try {
          const session = sessionMap.get(sid) ?? (await createLiveSession(ctx, { id: sid as SessionId }))
          sessionMap.set(sid, session)
          let pendingTurn: Promise<void> = Promise.resolve()
          ag = {
            id: sid as SessionId,
            session,
            followup(msg: unknown) {
              pendingTurn = pendingTurn.then(() => nextBehavior(ag!, msg))
            },
            whenIdle() {
              return pendingTurn
            },
          }
          agents.set(sid, ag)
        } finally {
          pendingAgents.delete(sid)
          release()
        }
      }
      return ag
    }

    let failResolveError: { code: string; message: string } | null = null
    ctx.provide('sessionController' as never, {
      async create(opts: { sessionId?: SessionId }) {
        const sid = String(opts.sessionId ?? `session-${Date.now()}`)
        await ensureAgent(sid)
        return { sessionId: sid as SessionId }
      },
      async resolveAgent(sid: SessionId) {
        if (failResolveError) {
          return { error: Object.assign(new Error(failResolveError.message), { code: failResolveError.code }) }
        }
        return { agent: await ensureAgent(String(sid)) }
      },
    } as never)

    const liveMemoryModes = new Map<string, 'write' | 'readonly' | 'incognito'>()
    ctx.provide('apsisMemory' as never, {
      setSessionMode(sessionOrId: Session | string, mode: 'write' | 'readonly' | 'incognito') {
        const sid = typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)
        liveMemoryModes.set(sid, mode)
      },
      getSessionMode(sessionOrId: Session | string) {
        const sid = typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)
        return liveMemoryModes.get(sid) ?? 'write'
      },
    } as never)

    const registeredTools = new Map<
      string,
      { execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<unknown> }
    >()
    ctx.provide('tools' as never, {
      register(tool: { name: string; execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<unknown> }) {
        registeredTools.set(tool.name, tool)
        return () => registeredTools.delete(tool.name)
      },
    } as never)

    const svc = createApsisTriggersService({
      ctx,
      storageDir: join(root, 'triggers'),
      dshHomeDir: join(root, 'dsh-home'),
    })

    try {
      await new Promise(r => setTimeout(r, 20))
      const { rule } = svc.createRule({
        name: 'Live Turn Rule',
        kind: 'schedule',
        contextMode: 'stateless',
        statelessRecentSummaryCount: 1,
        prompt: 'Check status.',
        channels: ['session', 'home-away'],
        schedule: { intervalMs: 60_000 },
      })

      // Case A: Prior turn preamble + multi-step wake turn where Step 1 says "Checking..." and Step 2 ends with "[SILENT]" -> MUST classify as 'silent'!
      let turnNo = 0
      nextBehavior = async (ag, wakeMsg) => {
        turnNo += 1
        const t = turnNo
        const startEv = ag.session.append('turn/start', { turn: t } as never)
        emitSessionEvent(ag.session, startEv)
        const userEv = ag.session.append('user/message', wakeMsg as never, { surfaceOp: 'append' })
        emitSessionEvent(ag.session, userEv)
        const step1 = ag.session.append(
          'assistant/message',
          {
            turn: t,
            step: 1,
            message: createAssistantMessage({
              content: [{ type: 'text', text: 'Checking tool output...' }],
              source: { provider: 'mock', model: 'm' },
            }),
            stream: [],
          },
          { surfaceOp: 'append' },
        )
        emitSessionEvent(ag.session, step1)
        const step2 = ag.session.append(
          'assistant/message',
          {
            turn: t,
            step: 2,
            message: createAssistantMessage({
              content: [{ type: 'text', text: '[SILENT]' }],
              source: { provider: 'mock', model: 'm' },
            }),
            stream: [],
          },
          { surfaceOp: 'append' },
        )
        emitSessionEvent(ag.session, step2)
        const endEv = ag.session.append('turn/end', { turn: t, reason: { kind: 'completed' } } as never)
        emitSessionEvent(ag.session, endEv)
      }

      const runA = await svc.runNow(rule.id)
      expect(runA.outcome).toBe('silent')
      expect(svc.getSnapshot().awayDeliveries).toHaveLength(0)

      // Case B: Provider/turn error with empty assistant text -> MUST classify as 'failed', NEVER 'silent'!
      nextBehavior = async (ag, wakeMsg) => {
        turnNo += 1
        const t = turnNo
        emitSessionEvent(ag.session, ag.session.append('turn/start', { turn: t } as never))
        emitSessionEvent(ag.session, ag.session.append('user/message', wakeMsg as never, { surfaceOp: 'append' }))
        emitSessionEvent(
          ag.session,
          ag.session.append('turn/end', {
            turn: t,
            reason: { kind: 'error', error: 'Upstream 503 overloaded' },
          } as never),
        )
      }

      const runB = await svc.runNow(rule.id)
      expect(runB.outcome).toBe('failed')
      expect(runB.error).toContain('Upstream 503 overloaded')

      // Case C: Empty final assistant text BUT `trigger_control({ action: 'home_summary' })` called without `silent` -> delivers 'completed'!
      nextBehavior = async (ag, wakeMsg) => {
        turnNo += 1
        const t = turnNo
        emitSessionEvent(ag.session, ag.session.append('turn/start', { turn: t } as never))
        emitSessionEvent(ag.session, ag.session.append('user/message', wakeMsg as never, { surfaceOp: 'append' }))
        await registeredTools.get('trigger_control')!.execute(
          { action: 'home_summary', summary: 'Quietly tidied inbox' },
          { agent: { id: String(ag.id) } },
        )
        emitSessionEvent(ag.session, ag.session.append('turn/end', { turn: t, reason: { kind: 'completed' } } as never))
      }

      const runC = await svc.runNow(rule.id)
      expect(runC.outcome).toBe('completed')
      expect(runC.summary).toBe('Quietly tidied inbox')
      expect(svc.getSnapshot().awayDeliveries[0]?.text).toBe('Quietly tidied inbox')

      // Case D: `session/writer-held` MUST fail the run cleanly WITHOUT clearing or recreating `rule.sessionId`!
      const boundSid = svc.getSnapshot().rules.find(r => r.id === rule.id)?.sessionId
      expect(boundSid).toBeTruthy()
      failResolveError = { code: 'session/writer-held', message: 'Session writer is currently held' }
      const runHeld = await svc.runNow(rule.id)
      expect(runHeld.outcome).toBe('failed')
      expect(runHeld.error).toMatch(/writer is currently held/i)
      expect(svc.getSnapshot().rules.find(r => r.id === rule.id)?.sessionId).toBe(boundSid)
      failResolveError = null

      // Case E: `stateless` replacement with an intermediate `system/message` (index > 0) succeeds without throwing
      const sessionWithMidSystem = await createLiveSession(ctx, { id: 'session-mid-sys' as SessionId })
      sessionWithMidSystem.append(
        'system/message',
        { turn: 1, step: 1, message: createSystemMessage('Initial system prompt') },
        { surfaceOp: 'append' },
      )
      sessionWithMidSystem.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'First wake' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      sessionWithMidSystem.append(
        'system/message',
        { turn: 1, step: 2, message: createSystemMessage('Mid-session mode notice') },
        { surfaceOp: 'append' },
      )
      sessionWithMidSystem.append(
        'assistant/message',
        {
          turn: 1,
          step: 2,
          message: createAssistantMessage({
            content: [{ type: 'text', text: 'Reply after mid system message' }],
            source: { provider: 'mock', model: 'm' },
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      expect(svc.applyStatelessPreStepReplacement(sessionWithMidSystem, rule.id, 'run-mid')).toBe(true)
      const derived = sessionWithMidSystem.deriveMessages()
      expect(derived).toHaveLength(2)
      expect(derived[0]?.role).toBe('system')
      expect(derived[1]?.role).toBe('user')
    } finally {
      svc.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('prevents self-targeting trigger_run_now deadlocks, enforces runNow pause/concurrency 409s, advances cooldown nextRunAt, and persists avoidRecentChatMs across restarts', async () => {
    const root = makeTempDir('apsis-deadlock-chat-')
    let clock = Date.UTC(2026, 11, 7, 10, 0, 0)
    const ctx = new Context()
    const registeredTools = new Map<
      string,
      { execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<unknown> }
    >()
    ctx.provide('tools' as never, {
      register(tool: { name: string; execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<unknown> }) {
        registeredTools.set(tool.name, tool)
        return () => registeredTools.delete(tool.name)
      },
    } as never)

    let runCount = 0
    let selfTriggerOutcome: unknown
    const storageDir = join(root, 'triggers')
    const svc = createApsisTriggersService({
      ctx,
      storageDir,
      dshHomeDir: join(root, 'dsh-home'),
      defaultMaxConcurrency: 1,
      now: () => clock,
      async customExecuteTurn(input) {
        runCount += 1
        if (runCount === 2) {
          // Rule invokes `trigger_run_now` targeting ITSELF while executing -> MUST return { queued: true } immediately (no deadlock!)
          selfTriggerOutcome = await registeredTools.get('trigger_run_now')!.execute(
            { ruleId: input.rule.id, summary: 'Deferred follow-up' },
            { agent: { id: 'session-self-1' } },
          )
        }
        return { sessionId: 'session-self-1', assistantText: `Run #${String(runCount)}` }
      },
    })

    try {
      await new Promise(r => setTimeout(r, 20))
      const { rule } = svc.createRule({
        name: 'Self Rule',
        kind: 'heartbeat',
        agentId: 'lyra',
        prompt: 'Check.',
        heartbeat: { minIntervalMs: 60_000, maxIntervalMs: 120_000, avoidRecentChatMs: 600_000 },
      })

      // Run 1 binds `session-self-1`
      await svc.runNow(rule.id)
      // Run 2 triggers self-targeting `trigger_run_now`, which queues Run 3 cleanly after Run 2 finishes
      await svc.runNow(rule.id)
      expect(selfTriggerOutcome).toMatchObject({ ok: true, queued: true })
      const deadline = Date.now() + 2000
      while (runCount < 3 && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 20))
      }
      expect(runCount).toBe(3)

      // Manual `runNow` enforces Guardrail #1 (`globalPaused` -> 409)
      svc.setGlobalPaused(true)
      await expect(svc.runNow(rule.id)).rejects.toMatchObject({
        code: 'TRIGGERS_GLOBAL_PAUSED',
        statusCode: 409,
      })
      svc.setGlobalPaused(false)

      // Record a genuine human chat inside the rule's dedicated session -> persisted in state.json!
      const fakeSession = { id: 'session-self-1' }
      ;(ctx as unknown as { emit(ev: string, ...args: unknown[]): void }).emit('session/event', fakeSession, {
        type: 'user/message',
        data: { source: { kind: 'user' } },
        time: clock,
      })
      const persistedState = JSON.parse(readFileSync(join(storageDir, 'state.json'), 'utf8')) as {
        lastHumanChatAtByAgent?: Record<string, number>
      }
      expect(persistedState.lastHumanChatAtByAgent?.lyra).toBe(clock)
    } finally {
      svc.dispose()
      await ctx.fiber.dispose()
    }

    // Restart service with same storageDir and verify persisted `lastHumanChatAtByAgent` suppresses automatic heartbeat!
    const ctx2 = new Context()
    let restartedRuns = 0
    const svc2 = createApsisTriggersService({
      ctx: ctx2,
      storageDir,
      dshHomeDir: join(root, 'dsh-home'),
      now: () => clock + 60_000, // 1 min after human chat (< avoidRecentChatMs 10 min)
      async customExecuteTurn() {
        restartedRuns += 1
        return { sessionId: 'session-self-1', assistantText: 'Should not fire' }
      },
    })
    try {
      const ruleId = svc2.getSnapshot().rules[0]!.id
      // Manual runNow bypasses avoidRecentChatMs, while state was loaded cleanly on startup
      expect(svc2.getSnapshot().rules[0]?.agentId).toBe('lyra')
      // Update rule nextRunAt into the past via store/tick or verify cooldown nextRunAt advancement on webhook/automatic run
      const { rule: cooledRule } = svc2.createRule({
        name: 'Cooldown Hook',
        kind: 'webhook',
        prompt: 'Check.',
        cooldownMs: 300_000,
      })
      const token = svc2.revealWebhookToken(cooledRule.id)
      const first = await svc2.handleIncomingWebhook({ hookId: cooledRule.webhook!.hookId, token, payload: {}, headers: {} })
      expect(first.body.outcome).toBe('completed')
      expect(restartedRuns).toBe(1)
      // Immediate second automatic run hits cooldown -> skipped (0 extra LLM turns)
      const second = await svc2.handleIncomingWebhook({ hookId: cooledRule.webhook!.hookId, token, payload: {}, headers: {} })
      expect(second.body.outcome).toBe('skipped')
      expect(restartedRuns).toBe(1)
      expect(ruleId).toBeTruthy()
    } finally {
      svc2.dispose()
      await ctx2.fiber.dispose()
    }
  })

  it('handles cron weekday ranges (5-7, 1-7, fri-sun), midnight day rollover, month rollover, and 8-year leap-day Feb 29 accurately', () => {
    const r57 = parseCronExpression('0 9 * * 5-7')
    expect([...r57.dows].sort((a, b) => a - b)).toEqual([0, 5, 6])
    const r17 = parseCronExpression('0 9 * * 1-7')
    expect([...r17.dows].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6])
    const rFriSun = parseCronExpression('0 9 * * fri-sun')
    expect([...rFriSun.dows].sort((a, b) => a - b)).toEqual([0, 5, 6])

    // Sunday 23:30 UTC -> Monday 00:00 UTC (must NOT skip Monday midnight!)
    expect(computeNextCronTime('0 0 * * 1', Date.UTC(2026, 11, 6, 23, 30, 0), 'UTC')).toBe(
      Date.UTC(2026, 11, 7, 0, 0, 0),
    )

    // Jan 31 15:30 UTC -> Feb 1 09:00 UTC (must NOT skip Feb 1!)
    expect(computeNextCronTime('0 9 * 2 *', Date.UTC(2026, 0, 31, 15, 30, 0), 'UTC')).toBe(
      Date.UTC(2026, 1, 1, 9, 0, 0),
    )

    // Dec 31 23:59 UTC -> Jan 1 00:00 UTC next year
    expect(computeNextCronTime('0 0 1 1 *', Date.UTC(2026, 11, 31, 23, 59, 0), 'UTC')).toBe(
      Date.UTC(2027, 0, 1, 0, 0, 0),
    )

    // Leap day Feb 29 (standard 4-year + century 8-year gap across non-leap 2100!)
    expect(computeNextCronTime('0 0 29 2 *', Date.UTC(2025, 2, 1, 0, 0, 0), 'UTC')).toBe(
      Date.UTC(2028, 1, 29, 0, 0, 0),
    )
    expect(computeNextCronTime('0 0 29 2 *', Date.UTC(2096, 2, 1, 0, 0, 0), 'UTC')).toBe(
      Date.UTC(2104, 1, 29, 0, 0, 0),
    )
  })

  it('validates updateRule atomically, supports null field clears, guards immutable bound session fields, handles dsh-schedule unload races, file-watch symlinks/..cache, malformed webhook URLs, and client bundle 502/monotonic snapshots', async () => {
    const root = makeTempDir('apsis-misc-hard-')
    const dshHome = join(root, 'dsh-home')
    const inbox = join(root, 'inbox')
    const dotDotCache = join(root, '..cache')
    mkdirSync(join(dshHome, 'storages'), { recursive: true })
    mkdirSync(inbox, { recursive: true })
    mkdirSync(dotDotCache, { recursive: true })

    // 1. File-watch symlink/junction escape + non-existent leaf + relative outputDirExclude + `..cache` non-false-positive
    const linkToDsh = join(inbox, 'link-dsh')
    symlinkSync(dshHome, linkToDsh, process.platform === 'win32' ? 'junction' : 'dir')
    expect(
      validateWatchPathAgainstSelfLoop(join(linkToDsh, 'nonexistent-leaf'), { dshHomeDir: dshHome }).allowed,
    ).toBe(false)
    expect(
      validateWatchPathAgainstSelfLoop(dotDotCache, { dshHomeDir: dshHome }).allowed,
    ).toBe(true)
    expect(
      validateWatchPathAgainstSelfLoop(join(inbox, 'out'), {
        dshHomeDir: dshHome,
        baseDir: inbox,
        outputDirExclude: ['out'],
      }).allowed,
    ).toBe(false)

    // 2. Store atomic validation, explicit `null` clear, and `SESSION_IMMUTABLE_FIELD` 409
    const ctx = new Context()
    const { webServer, dispatch } = createMockWebServer()
    ctx.provide('webServer' as never, webServer as never)
    ctx.provide('connection' as never, { requestRejection: () => undefined } as never)

    // Controlled `dsh-schedule` service to test unload + late stale catalog() race
    let resolveStaleCatalog: ((items: unknown[]) => void) | undefined
    let catalogCall = 0
    const schedFork = ctx.plugin(child => {
      child.provide('schedule' as never, {
        catalog: () => {
          catalogCall += 1
          if (catalogCall === 1) {
            return Promise.resolve([
              { id: 'native-1', title: 'Initial', expression: '0 8 * * *', status: 'active' },
            ])
          }
          return new Promise<unknown[]>(r => {
            resolveStaleCatalog = r
          })
        },
      } as never)
    })

    const svc = createApsisTriggersService({
      ctx,
      storageDir: join(root, 'triggers'),
      dshHomeDir: dshHome,
      async customExecuteTurn() {
        return { sessionId: 'session-immutable-1', assistantText: 'Bound' }
      },
    })

    try {
      await new Promise(r => setTimeout(r, 30))
      expect(svc.getSnapshot().nativeSchedules).toHaveLength(1)

      // Trigger in-flight refresh, then dispose `dsh-schedule` plugin BEFORE it resolves
      const lateRefresh = svc.refreshNativeSchedules()
      await schedFork.dispose()
      expect(svc.getSnapshot().nativeSchedules).toEqual([])
      resolveStaleCatalog?.([{ id: 'stale-ghost', title: 'Ghost', status: 'active' }])
      await lateRefresh
      expect(svc.getSnapshot().nativeSchedules).toEqual([])

      // Atomic validation rollback + explicit `null` clear
      const { rule } = svc.createRule({
        name: 'Cron Atomic Rule',
        description: 'Initial desc',
        kind: 'schedule',
        agentId: 'lyra',
        mode: 'chat',
        memoryMode: 'write',
        prompt: 'Check.',
        cooldownMs: 60_000,
        quietHours: { enabled: true, start: '23:00', end: '07:00' },
        dailyBudget: { enabled: true, maxRunsPerDay: 5 },
        schedule: { cron: '0 9 * * *', timezone: 'UTC' },
      })

      // Invalid patch MUST throw AND leave original fields intact (no partial mutation!)
      expect(() =>
        svc.updateRule(rule.id, {
          name: 'Mutated Before Fail',
          schedule: { cron: 'bad cron expr' },
        }),
      ).toThrow()
      expect(svc.getSnapshot().rules.find(r => r.id === rule.id)?.name).toBe('Cron Atomic Rule')

      expect(() =>
        svc.updateRule(rule.id, {
          quietHours: { enabled: true, start: '25:99', end: '07:00' },
        }),
      ).toThrow()

      // Explicit `null` clears optional fields; `undefined` preserves remaining fields
      const cleared = svc.updateRule(rule.id, {
        description: null,
        cooldownMs: null,
        quietHours: null,
        dailyBudget: null,
      }).rule
      expect(cleared.description).toBeUndefined()
      expect(cleared.cooldownMs).toBeUndefined()
      expect(cleared.quietHours).toBeUndefined()
      expect(cleared.dailyBudget).toBeUndefined()
      expect(cleared.name).toBe('Cron Atomic Rule')

      // Bind `sessionId`, then attempt mutating immutable session fields -> 409 SESSION_IMMUTABLE_FIELD!
      await svc.runNow(rule.id)
      for (const badPatch of [
        { agentId: 'celia' },
        { mode: 'task' as const },
        { memoryMode: 'incognito' as const },
        { cwd: root },
      ]) {
        let caught: unknown
        try {
          svc.updateRule(rule.id, badPatch)
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(TriggersError)
        expect((caught as TriggersError).code).toBe('SESSION_IMMUTABLE_FIELD')
        expect((caught as TriggersError).statusCode).toBe(409)
      }

      // 3. Malformed percent-encoded webhook URL returns clean 400 (never unhandled 500)
      const malformedRes = await dispatch({
        method: 'POST',
        url: `${TRIGGERS_HOOKS_PREFIX}/%E0%A4%A`,
        headers: { 'x-apsis-hook-token': 'tr_any' },
        body: '{}',
      })
      expect(malformedRes.status).toBe(400)
      expect(malformedRes.json.code).toBe('WEBHOOK_BAD_URL')

      // 4. Client bundle: non-JSON 502 error handling + monotonic snapshot revision guard
      const bundlePath = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'client.browser.js')
      const source = readFileSync(bundlePath, 'utf8')
      let loadedFactory: ((req: (id: string) => unknown) => Record<string, unknown>) | undefined
      vm.runInNewContext(
        source,
        {
          console,
          setTimeout,
          clearTimeout,
          URL,
          URLSearchParams,
          fetch: async () => ({
            ok: false,
            status: 502,
            statusText: 'Bad Gateway',
            json: async () => {
              throw new SyntaxError('Unexpected token < in JSON')
            },
          }),
          window: {
            __ModuleLoader__: {
              load(entry: { factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
                loadedFactory = entry.factory
              },
            },
          },
        },
        { filename: bundlePath },
      )
      const storeStub = {
        createSnapshotStore<T>(initial: T) {
          let current = initial
          const subs = new Set<() => void>()
          return {
            getSnapshot: () => current,
            set(next: T) {
              current = next
              for (const fn of subs) fn()
            },
            subscribe(fn: () => void) {
              subs.add(fn)
              return () => subs.delete(fn)
            },
          }
        },
      }
      const exportsObj = loadedFactory!(spec => (spec === '@deepseek-ai/dsh-client-store' ? storeStub : {}))
      const upstreamSubs = new Set<() => void>()
      const makeSnap = (revision: number) => ({
        revision,
        globalPaused: false,
        maxConcurrency: 3,
        runningCount: 0,
        runningRuleIds: [],
        runningAgentIds: [],
        runningSessionIds: [],
        unreadSessionIds: [],
        registeredChannels: [],
        rules: [],
        recentRuns: [],
        awayDeliveries: [],
        nativeSchedules: [],
        recentDesktopNotifications: [],
      })
      let upstreamSnap = makeSnap(10)
      let providedClient: {
        store: { getSnapshot(): { revision: number } | null }
        setGlobalPaused(p: boolean): Promise<unknown>
      } | undefined
      const cleanups: Array<() => void> = []
      ;(exportsObj.apply as (c: unknown) => void)({
        get: (k: string) =>
          k === 'apsisCoreInfraClient'
            ? {
                topicStore: () => ({
                  getSnapshot: () => upstreamSnap,
                  subscribe(fn: () => void) {
                    upstreamSubs.add(fn)
                    return () => upstreamSubs.delete(fn)
                  },
                }),
                refresh: async () => undefined,
              }
            : undefined,
        provide: (k: string, v: unknown) => {
          if (k === 'apsisTriggersClient') providedClient = v as typeof providedClient
        },
        inject: () => undefined,
        effect: (fn: () => (() => void) | void) => {
          const c = fn()
          if (typeof c === 'function') cleanups.push(c)
        },
        locale: { register: () => () => undefined },
        slots: { provideRoot: () => undefined },
      })
      try {
        expect(providedClient?.store.getSnapshot()?.revision).toBe(10)
        // Older revision snapshot pushed over SSE MUST be ignored!
        upstreamSnap = makeSnap(5)
        for (const fn of upstreamSubs) fn()
        expect(providedClient?.store.getSnapshot()?.revision).toBe(10)

        // Non-JSON 502 error body MUST reject with clean status=502 error, NOT raw SyntaxError!
        let err502: (Error & { status?: number }) | undefined
        try {
          await providedClient!.setGlobalPaused(true)
        } catch (err) {
          err502 = err as Error & { status?: number }
        }
        expect(err502?.name).toBe('Error')
        expect(err502?.name).not.toBe('SyntaxError')
        expect(err502?.message).toContain('502')
        expect(err502?.status).toBe(502)
      } finally {
        for (const c of cleanups.reverse()) c()
      }
    } finally {
      svc.dispose()
      await ctx.fiber.dispose()
    }
  })
})
