import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/feedback.js'
import { localIdentity } from '../src/feedback-identity.js'
import { cleanReport, feedbackRedactionHints, redactFeedback, shouldRedactBareUsername, type AssistantDraft, type FeedbackReport } from '../src/feedback-shared.js'
import { mountFeedbackSubmit } from '../src/feedback-submit.js'
import { resolveConnectionRequestAdmission, type HostConnectionAuthLike } from '../src/http-action.js'

const draft = { category: 'bug', title: 'Error', description: 'Could not open' } as const
const sample: FeedbackReport = {
  ...draft, source: 'error-card', includeDiagnostics: true,
  diagnostics: {
    appVersion: '0.1.0', arch: 'arm64', platform: 'darwin', locale: 'zh', uiMode: 'apsis',
    errorSummary: 'DSH / dsh web: Bearer private-string',
  },
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('Feedback redaction', () => {
  it.each([
    'sk-private', 'sk-ant-private', 'sk-or-v1-private', 'ghp_private', 'gho_private',
    'github_pat_private', 'AIzaSy-private', 'xoxb-private', 'xoxp-private', 'xoxa-private',
    'xoxr-private', 'xoxs-private', 'Bearer private', 'https://id:private@example.invalid',
    'https://example.invalid/?api_key=private&token=private&key=private', 'access_token=private',
  ])('masks credentials in %s', value => {
    const clean = redactFeedback(value)
    expect(clean).not.toContain('private')
    expect(redactFeedback(clean)).toBe(clean)
  })

  it('masks Unix and Windows paths including mixed separators, spaces and a non-standard home', () => {
    const account = 'fixture-account'
    const roots = ['C:\\Users\\', 'C:/Users/', '/Users/', '/home/']
    for (const root of roots) {
      const path = root + account + ' 2' + root.slice(-1) + 'file'
      expect(redactFeedback(path)).toBe('<HOME>' + root.slice(-1) + 'file')
    }
    const identity = { home: '/vol/' + account, username: account }
    expect(redactFeedback(account + ' ' + identity.home + '/work', identity)).toBe('<USER> <HOME>/work')
    const live = localIdentity()
    expect(redactFeedback(live.home + '/file', live)).toBe('<HOME>/file')
    if (shouldRedactBareUsername(live.username)) expect(redactFeedback(live.username!, live)).toBe('<USER>')
    // Short/generic OS logins (such as Windows "PC" or "admin") must still be masked inside paths
    // without corrupting normal prose like "on my PC" or technical "key: value" text.
    const generic = { home: 'C:\\Users\\PC', username: 'PC' }
    expect(redactFeedback('Crashed on my PC while opening C:\\Users\\PC\\work', generic))
      .toBe('Crashed on my PC while opening <HOME>\\work')
    expect(redactFeedback('Shortcut key = Escape and {"key": "Enter"}', generic))
      .toBe('Shortcut key = Escape and {"key": "Enter"}')
    expect(feedbackRedactionHints(generic, 123).username).toBeUndefined()
  })

  it('matches non-standard home and login locally without sending raw identity to the editor', () => {
    const identity = { home: '/vol/fixture account', username: 'fixture-login' }
    const hints = feedbackRedactionHints(identity, 123)
    const raw = { ...sample, description: 'User FIXTURE-LOGIN in ' + identity.home + '/docs' }
    const report = cleanReport(raw, hints)
    expect(report.description).toBe('User <USER> in <HOME>/docs')
    expect(report).toEqual(cleanReport(raw, identity))
    expect(cleanReport(report, identity)).toEqual(report)
    expect(JSON.stringify(hints)).not.toContain('fixture')
    expect(redactFeedback('/home/fixture is empty')).toBe('<HOME> is empty')
    expect(redactFeedback('task-run failed: 密钥sk-private')).toBe('task-run failed: 密钥[REDACTED]')
    expect(redactFeedback('https://id:secret@part@site.invalid/')).toBe('https://[REDACTED]@site.invalid/')
  })

  it('masks quoted multi-word credentials with spaces/punctuation and preserves user contact matching OS login', () => {
    const payload = '{"password": "my secret phrase & part; 2", "token": "abc\\"def ghi", "api_key": \'single & quoted\'}'
    const clean = redactFeedback(payload)
    expect(clean).not.toMatch(/secret|phrase|part|abc|def|ghi|single|quoted/)
    expect(clean).toBe('{"password": "[REDACTED]", "token": "[REDACTED]", "api_key": \'[REDACTED]\'}')
    expect(redactFeedback(clean)).toBe(clean)

    // Unclosed / truncated quotes, multiline quoted secrets, and cross-line adjacent credentials
    // must all be masked idempotently without stealing the next field's opening quote.
    for (const edge of [
      'token="synthetic private value',
      'token="synthetic private\\"',
      'password="line one private\nline two private"',
      'secret=\'unclosed single private\nnext line visible',
      'token="first line\npassword="synthetic private value"',
      'token="first line\nDB_PASSWORD="synthetic private value"',
      'token="first line\nexport DB_PASSWORD="synthetic private value"',
      'export TOKEN="line one\nprivate==" DB_PASSWORD="sample private"',
      'token="line one\nprivate=="',
    ]) {
      const masked = redactFeedback(edge)
      expect(masked).not.toContain('private')
      expect(redactFeedback(masked)).toBe(masked)
    }
    expect(redactFeedback('export TOKEN="line one\nprivate==" DB_PASSWORD="sample private"'))
      .toBe('export TOKEN="[REDACTED]" DB_PASSWORD="[REDACTED]"')
    expect(redactFeedback('token="line one\nprivate=="')).toBe('token="[REDACTED]"')
    expect(redactFeedback('token="first line\nexport DB_PASSWORD="synthetic private value"'))
      .toBe('token="[REDACTED]\nexport DB_PASSWORD="[REDACTED]"')
    expect(redactFeedback('secret=\'unclosed single private\nnext line visible')).toContain('next line visible')

    const identity = { home: '/vol/fixture-login', username: 'fixture-login' }
    const report = cleanReport({
      ...sample,
      description: 'User fixture-login hit password="my secret phrase"',
      contact: 'fixture-login@example.invalid /vol/fixture-login/file token="my secret"',
    }, identity)
    expect(report.description).toBe('User <USER> hit password="[REDACTED]"')
    expect(report.contact).toBe('fixture-login@example.invalid <HOME>/file token="[REDACTED]"')
  })

  it('allowlists diagnostics, cleans branding and strips unchecked data', () => {
    const source = { ...sample, messages: ['private'], diagnostics: { ...sample.diagnostics!, env: 'private' } }
    expect(cleanReport(source)).toEqual({
      ...sample, diagnostics: { ...sample.diagnostics, errorSummary: 'Apsis / Apsis: Bearer [REDACTED]' },
    })
    expect(cleanReport({ ...source, includeDiagnostics: false })).not.toHaveProperty('diagnostics')
  })
})

describe('draft_feedback', () => {
  it('has no transport imports or send capability, publishes only a sanitized active draft, expires and disposes', async () => {
    for (const file of ['feedback', 'feedback-shared', 'feedback-identity']) {
      const src = readFileSync(new URL('../src/' + file + '.ts', import.meta.url), 'utf8')
      expect(src).not.toMatch(/\bfetch\s*\(|node:(?:http|https|net|tls|dgram|child_process)|undici|feedback-submit|import\s*\(/)
    }
    vi.useFakeTimers()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const publish = vi.fn()
    const unregister = vi.fn()
    const events: unknown[] = []
    const agent = { session: { id: 'active', header: { origin: 'user' }, snapshotEvents: () => events } }
    let registry!: { get(key: string, scope?: object): ToolDefinition | undefined; getAll(scope?: object): ToolDefinition[] }
    let snapshot!: () => { drafts: AssistantDraft[] }
    let dispose!: () => void
    apply({
      tools: { include(source: typeof registry) { registry = source } },
      agents: { get: () => agent },
      apsisCoreInfra: {
        registerStreamTopic(topic: string, producer: typeof snapshot) {
          expect(topic).toBe('feedback')
          snapshot = producer
          return unregister
        },
        publishStreamTopic: publish,
      },
      effect(fn: () => () => void) { dispose = fn() },
    } as never)
    const tool = registry.get('draft_feedback', agent)!
    const execute = (args: unknown, caller: unknown = agent) =>
      tool.execute(args, { agent: caller, signal: new AbortController().signal } as never)
    expect(registry.getAll(agent)).toEqual([tool])
    expect(registry.get('submit_feedback')).toBeUndefined()
    for (const args of [{ ...draft, sessionId: 'other' }, { ...draft, contact: 'private' }, { ...draft, title: ' ' }]) {
      await expect(execute(args)).rejects.toThrow()
    }
    await expect(execute(draft, null)).rejects.toThrow()
    await expect(execute(draft, { ...agent })).rejects.toThrow()
    for (const origin of ['subagent', 'group', 'group-chat']) {
      agent.session.header.origin = origin
      expect(registry.getAll(agent)).toEqual([])
      await expect(execute(draft)).rejects.toThrow()
    }
    agent.session.header.origin = 'user'
    events.push({ type: 'plugin:apsis-group-chat/session', ignorable: true })
    expect(registry.get('draft_feedback', agent)).toBeUndefined()
    await expect(execute(draft)).rejects.toThrow()
    events.pop()
    expect(publish).not.toHaveBeenCalled()
    await expect(execute({ ...draft, title: 'sk-secret', description: 'Bearer secret' })).resolves.toMatch(/Nothing has been sent/)
    expect(publish).toHaveBeenCalledWith('feedback')
    expect(snapshot().drafts).toHaveLength(1)
    expect(snapshot().drafts[0]).toMatchObject({ sessionId: 'active', title: '[REDACTED]' })
    expect(JSON.stringify(snapshot())).not.toContain('secret')
    vi.advanceTimersByTime(300_001)
    expect(snapshot().drafts).toEqual([])
    await execute(draft)
    dispose()
    expect(unregister).toHaveBeenCalledOnce()
    expect(snapshot().drafts).toEqual([])
    await expect(execute(draft)).rejects.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

const owner = { admit: () => ({ peer: { principal: { kind: 'owner' }, signal: new AbortController().signal } }) }
async function request(body: unknown = sample, connection: HostConnectionAuthLike = owner, method = 'POST', mime = 'application/json') {
  let handler!: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  const off = mountFeedbackSubmit({
    register(route: { handler: typeof handler }) { handler = route.handler; return () => {} },
  } as never, req => resolveConnectionRequestAdmission(connection, req))
  const req = Object.assign(Readable.from([JSON.stringify(body)]), {
    method, headers: { 'content-type': mime, authorization: 'private', cookie: 'private' },
  })
  let status = 0
  let json: Record<string, unknown> = {}
  try {
    await handler(req as unknown as IncomingMessage, {
      writeHead(code: number) { status = code },
      end(data: string) { json = JSON.parse(data) },
    } as ServerResponse)
    return { status, json }
  } finally {
    off()
  }
}

describe('Owner-only feedback relay', () => {
  it('fails closed before transport for non-owners, expired peers, invalid envelopes and fields', async () => {
    const send = vi.fn()
    vi.stubGlobal('fetch', send)
    expect((await request(sample, {})).status).toBe(503)
    expect((await request(sample, { admit: () => ({ rejection: 401 }) })).status).toBe(401)
    expect((await request(sample, { requestRejection: () => undefined })).status).toBe(403)
    expect((await request(sample, { admit: () => ({ peer: { principal: { kind: 'guest' } } }) })).status).toBe(403)
    expect((await request(sample, { admit: () => ({ peer: { signal: { aborted: true } } }) })).status).toBe(401)
    expect((await request(sample, owner, 'GET')).status).toBe(405)
    expect((await request(sample, owner, 'POST', 'text/plain')).status).toBe(415)
    expect((await request('x'.repeat(70000))).status).toBe(413)
    for (const patch of [
      { source: 'external' }, { category: 'unknown' }, { contact: null }, { contact: 'x'.repeat(201) },
      { title: '' }, { title: 'x'.repeat(121) }, { description: ' ' }, { description: 'x'.repeat(6001) },
      { includeDiagnostics: 1 }, { diagnostics: null }, { endpoint: 'https://other.invalid' },
      { diagnostics: { ...sample.diagnostics, messages: [] } }, { diagnostics: { ...sample.diagnostics, locale: 'invalid' } },
    ]) expect((await request({ ...sample, ...patch })).status).toBe(400)
    vi.stubEnv('APSIS_FEEDBACK_ENDPOINT', 'http://relay.invalid')
    expect((await request()).status).toBe(503)
    expect(send).not.toHaveBeenCalled()
  })

  it('rebuilds the exact request with no inbound headers, masks a second time and only returns receipt fields', async () => {
    vi.stubEnv('APSIS_FEEDBACK_ENDPOINT', '')
    const send = vi.fn(async () => Response.json({ ok: true, issueNumber: 42, extra: 'private' }))
    vi.stubGlobal('fetch', send)
    const res = await request({ ...sample, title: 'ghp_secret', description: 'token=private' })
    expect(res).toEqual({ status: 200, json: { ok: true, issueNumber: 42 } })
    expect(send).toHaveBeenCalledWith('https://feedback.dangolab.com/v1/apsis', expect.objectContaining({
      headers: { 'content-type': 'application/json' }, method: 'POST', credentials: 'omit', redirect: 'error',
    }))
    const forwarded = JSON.parse(send.mock.calls[0]![1].body)
    expect(JSON.stringify(forwarded)).not.toMatch(/secret|private|dsh/i)
    vi.stubEnv('APSIS_FEEDBACK_ENDPOINT', 'https://relay.invalid/test')
    await request({ ...sample, includeDiagnostics: false, diagnostics: { env: 'private' } })
    expect(send.mock.calls[1]![0]).toBe('https://relay.invalid/test')
    expect(JSON.parse(send.mock.calls[1]![1].body)).not.toHaveProperty('diagnostics')
  })

  it.each([400, 429, 500, 503])('handles upstream %i without reflecting its body', async status => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'secret' }, { status })))
    const res = await request()
    expect(res.status).toBe(502)
    expect(res.json.status).toBe(status)
    expect(JSON.stringify(res.json)).not.toContain('secret')
  })

  it('observes the 12-second deadline and rejects malformed successes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: false })))
    expect((await request()).status).toBe(502)
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      deadline.abort()
      init.signal.throwIfAborted()
    }))
    expect((await request()).status).toBe(504)
    expect(timeout).toHaveBeenCalledWith(12_000)
  })
})
