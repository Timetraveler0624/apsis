import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-store', () => ({
  createSnapshotStore<T>(initial: T) {
    let value = initial
    const listeners = new Set<() => void>()
    return {
      getSnapshot: () => value,
      set(next: T) {
        value = next
        for (const fn of listeners) fn()
      },
      subscribe(fn: () => void) {
        listeners.add(fn)
        return () => {
          listeners.delete(fn)
        }
      },
    }
  },
}))

import ApsisAgentProfileClient from '../src/client/index.js'
import ApsisAgentProfile, {
  AGENT_PROFILE_AVATARS_PATH,
  AgentProfileError,
  AgentProfileStore,
  assertContainedAgentSubpath,
  MAX_AVATAR_DECODED_BYTES,
  MAX_HOME_GREETING_LENGTH,
  MAX_MANAGED_PERSONA_VERSIONS,
  mountAgentProfileWebRoutes,
  SOUL_MANUAL_EDIT_MERGE_WINDOW_MS,
  SAFE_AVATAR_FILENAME_RE,
  type ManagedPersonaVersionDetail,
  type ManagedPersonaVersionSummary,
  type RollbackManagedPersonaVersionResult,
  type UploadAgentAvatarResult,
} from '../src/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

// UX-7.9: consecutive `manual_edit` SOUL.md writes merge into the newest snapshot within
// `SOUL_MANUAL_EDIT_MERGE_WINDOW_MS`; tests asserting one snapshot per edit step the clock past it.
const realDateNow = Date.now.bind(Date)
let soulClockOffsetMs = 0
function stepPastSoulMergeWindow(): void {
  soulClockOffsetMs += SOUL_MANUAL_EDIT_MERGE_WINDOW_MS + 1_000
  if (!vi.isMockFunction(Date.now)) {
    vi.spyOn(Date, 'now').mockImplementation(() => realDateNow() + soulClockOffsetMs)
  }
}

afterEach(() => {
  if (vi.isMockFunction(Date.now)) vi.mocked(Date.now).mockRestore()
  soulClockOffsetMs = 0
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

// Minimal valid magic-byte fixtures for PNG, JPEG, and WebP
function makePngBytes(extraPayloadBytes = 16): Buffer {
  const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return Buffer.concat([header, Buffer.alloc(extraPayloadBytes, 0x2a)])
}

function makeJpegBytes(extraPayloadBytes = 16): Buffer {
  const header = Buffer.from([0xff, 0xd8, 0xff, 0xe0])
  return Buffer.concat([header, Buffer.alloc(extraPayloadBytes, 0x11), Buffer.from([0xff, 0xd9])])
}

function makeWebpBytes(extraPayloadBytes = 16): Buffer {
  const riff = Buffer.from('RIFF', 'ascii')
  const size = Buffer.alloc(4)
  size.writeUInt32LE(4 + extraPayloadBytes, 0)
  const webp = Buffer.from('WEBP', 'ascii')
  return Buffer.concat([riff, size, webp, Buffer.alloc(extraPayloadBytes, 0x33)])
}

interface TestRoute {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly handler: (req: IncomingMessage, res: ServerResponse) => void
}

async function createHttpHarness(options: {
  readonly dshHome: string
  readonly userHome: string
  readonly token?: string
}) {
  const token = options.token ?? 'batch5-token'
  const exact = new Map<string, TestRoute>()
  const prefixes = new Map<string, TestRoute>()

  const matchRoute = (pathname: string): TestRoute | undefined => {
    const direct = exact.get(pathname)
    if (direct) return direct
    let best: TestRoute | undefined
    for (const [prefix, route] of prefixes) {
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) continue
      if (!best || prefix.length > best.path.length) best = route
    }
    return best
  }

  const httpServer = createServer((req, res) => {
    const rawUrl = req.url ?? '/'
    const qIdx = rawUrl.indexOf('?')
    const rawPathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
    const route = matchRoute(rawPathname)
    if (!route) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'Not found' }))
      return
    }
    route.handler(req, res)
  })

  await new Promise<void>(resolveListen => httpServer.listen(0, '127.0.0.1', resolveListen))
  const port = (httpServer.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${String(port)}`

  const ctx = new Context()
  ctx.provide('connection', {
    requestRejection(req: IncomingMessage) {
      return req.headers['x-apsis-token'] === token ? undefined : 401
    },
  } as never)
  ctx.provide('webServer', {
    register(spec: TestRoute) {
      const table = spec.kind === 'prefix' ? prefixes : exact
      table.set(spec.path, spec)
      return () => {
        table.delete(spec.path)
      }
    },
  } as never)

  const publishedTopics: string[] = []
  ctx.plugin(ApsisCoreInfra, { storageDir: join(options.dshHome, 'storages') })
  ctx.plugin(ApsisAgentProfile, {
    dshHomeDir: options.dshHome,
    userHomeDir: options.userHome,
  })
  await new Promise(r => setTimeout(r, 60))

  const origPublish = ctx.apsisCoreInfra.publishStreamTopic
  ctx.apsisCoreInfra.publishStreamTopic = (topic: string) => {
    publishedTopics.push(topic)
    origPublish(topic)
  }

  return {
    ctx,
    port,
    baseUrl,
    token,
    publishedTopics,
    async postAction(body: unknown, auth = true) {
      return fetch(`${baseUrl}/api/apsis/agents/actions`, {
        method: 'POST',
        headers: {
          ...(auth ? { 'x-apsis-token': token } : {}),
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })
    },
    async close() {
      await ctx.fiber.dispose()
      await new Promise<void>(resolveClose => httpServer.close(() => resolveClose()))
    },
  }
}

function sendRawHttpGet(port: number, rawPath: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: rawPath,
        headers,
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', rejectReq)
    req.end()
  })
}

describe('Phase 4 Batch 5 · homeGreeting, Local Avatars & Managed SOUL.md History', () => {
  it('1. homeGreeting: create, normalize newlines/whitespace, update, clear via null/empty, reject >160 chars & non-string, and stay backward-compatible on disk', async () => {
    const root = makeTempDir('apsis-b5-greeting-')
    const dshHome = join(root, 'dsh')
    const userHome = join(root, 'home')

    const store = new AgentProfileStore({ dshHomeDir: dshHome, userHomeDir: userHome })

    // Create with multiline & surrounding whitespace -> normalized single line
    const created = store.createProfile({
      agentId: 'liora',
      displayName: 'Liora',
      homeGreeting: '  Good evening,\r\n  ready to paint some clouds?\n  ',
    })
    expect(created.homeGreeting).toBe('Good evening, ready to paint some clouds?')

    // Create with null or whitespace-only -> omitted
    const emptyGreet = store.createProfile({
      agentId: 'quiet',
      displayName: 'Quiet',
      homeGreeting: '   \n\t  ',
    })
    expect(emptyGreet.homeGreeting).toBeUndefined()
    expect('homeGreeting' in emptyGreet).toBe(false)

    const nullGreet = store.createProfile({
      agentId: 'nullgreet',
      displayName: 'NullGreet',
      homeGreeting: null,
    })
    expect(nullGreet.homeGreeting).toBeUndefined()

    // Exact boundary: 160 chars allowed, 161 chars rejected with APSIS_AGENT_BAD_REQUEST
    const exact160 = 'a'.repeat(MAX_HOME_GREETING_LENGTH)
    const updated160 = store.updateProfile('liora', { homeGreeting: `  ${exact160}  ` })
    expect(updated160.homeGreeting).toBe(exact160)

    expect(() =>
      store.createProfile({
        agentId: 'too-long',
        displayName: 'Too Long',
        homeGreeting: 'a'.repeat(MAX_HOME_GREETING_LENGTH + 1),
      }),
    ).toThrow(AgentProfileError)

    try {
      store.updateProfile('liora', { homeGreeting: 'b'.repeat(MAX_HOME_GREETING_LENGTH + 1) })
      expect.unreachable('Expected >160 homeGreeting update to throw')
    } catch (err) {
      expect(err).toBeInstanceOf(AgentProfileError)
      expect((err as AgentProfileError).code).toBe('APSIS_AGENT_BAD_REQUEST')
      expect((err as AgentProfileError).statusCode).toBe(400)
    }

    // Non-string rejected
    expect(() =>
      store.updateProfile('liora', { homeGreeting: 12345 as unknown as string }),
    ).toThrow(/must be a string/i)

    // Unrelated update preserves existing homeGreeting
    const preserved = store.updateProfile('liora', { bio: 'New bio' })
    expect(preserved.homeGreeting).toBe(exact160)

    // Clearing via null removes field and persists cleanly across reload (not resurrected by extras)
    const clearedNull = store.updateProfile('liora', { homeGreeting: null })
    expect(clearedNull.homeGreeting).toBeUndefined()
    expect('homeGreeting' in clearedNull).toBe(false)

    const reloadedAfterClear = new AgentProfileStore({ dshHomeDir: dshHome, userHomeDir: userHome })
    expect(reloadedAfterClear.getProfile('liora')?.homeGreeting).toBeUndefined()

    // Set again and clear via empty string
    reloadedAfterClear.updateProfile('liora', { homeGreeting: 'Hello again' })
    expect(reloadedAfterClear.getProfile('liora')?.homeGreeting).toBe('Hello again')
    const clearedEmpty = reloadedAfterClear.updateProfile('liora', { homeGreeting: '   ' })
    expect(clearedEmpty.homeGreeting).toBeUndefined()

    // Backward compatibility: legacy profiles.json without homeGreeting loads cleanly
    const legacyJson = JSON.parse(readFileSync(store.profilesFilePath, 'utf8')) as {
      schemaVersion: number
      activeAgentId: string
      profiles: Record<string, unknown>[]
    }
    for (const p of legacyJson.profiles) {
      delete p.homeGreeting
    }
    writeFileSync(store.profilesFilePath, JSON.stringify(legacyJson, null, 2), 'utf8')
    const legacyStore = new AgentProfileStore({ dshHomeDir: dshHome, userHomeDir: userHome })
    expect(legacyStore.isReadOnlyDegraded()).toBe(false)
    expect(legacyStore.getProfile('liora')?.homeGreeting).toBeUndefined()

    // HTTP action route validation (`allowNullPaths` + Schemastery + >160 rejection)
    const harness = await createHttpHarness({ dshHome, userHome })
    try {
      const createNullResp = await harness.postAction({
        action: 'create_profile',
        input: {
          agentId: 'http-greet',
          displayName: 'HTTP Greet',
          homeGreeting: null,
        },
      })
      expect(createNullResp.status).toBe(200)

      const setResp = await harness.postAction({
        action: 'update_profile',
        agentId: 'http-greet',
        patch: { homeGreeting: 'Welcome\nHome!' },
      })
      expect(setResp.status).toBe(200)
      const setJson = (await setResp.json()) as { ok: boolean; result: { homeGreeting?: string } }
      expect(setJson.result.homeGreeting).toBe('Welcome Home!')

      const snapResp = await fetch(`${harness.baseUrl}/api/apsis/agents/snapshot`, {
        headers: { 'x-apsis-token': harness.token },
      })
      const snapJson = (await snapResp.json()) as {
        profiles: { agentId: string; homeGreeting?: string }[]
      }
      expect(snapJson.profiles.find(p => p.agentId === 'http-greet')?.homeGreeting).toBe(
        'Welcome Home!',
      )

      const clearResp = await harness.postAction({
        action: 'update_profile',
        agentId: 'http-greet',
        patch: { homeGreeting: null },
      })
      expect(clearResp.status).toBe(200)
      const clearJson = (await clearResp.json()) as {
        ok: boolean
        result: { homeGreeting?: string }
      }
      expect(clearJson.result.homeGreeting).toBeUndefined()

      const tooLongResp = await harness.postAction({
        action: 'update_profile',
        agentId: 'http-greet',
        patch: { homeGreeting: 'x'.repeat(161) },
      })
      expect(tooLongResp.status).toBe(400)
      const tooLongJson = (await tooLongResp.json()) as { ok: boolean; code?: string }
      expect(tooLongJson.code).toBe('APSIS_AGENT_BAD_REQUEST')
    } finally {
      await harness.close()
    }
  })

  it('2. Avatar upload (PNG/JPEG/WebP), strict magic-byte/SVG/oversize rejection, GET headers + 404 + traversal guard, cleanup, rollback & dispose unregistration', async () => {
    const root = makeTempDir('apsis-b5-avatars-')
    const dshHome = join(root, 'dsh')
    const userHome = join(root, 'home')
    const harness = await createHttpHarness({ dshHome, userHome })

    let lastAvatarPath = ''
    try {
      harness.ctx.apsisAgentProfile.createProfile({ agentId: 'liora', displayName: 'Liora' })
      harness.ctx.apsisAgentProfile.createProfile({ agentId: 'temp-agent', displayName: 'Temp' })

      // 1. Fail-closed auth on POST and GET
      const unauthPost = await fetch(`${harness.baseUrl}${AGENT_PROFILE_AVATARS_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agentId: 'liora',
          mimeType: 'image/png',
          dataBase64: makePngBytes().toString('base64'),
        }),
      })
      expect(unauthPost.status).toBe(401)

      const unauthGet = await fetch(
        `${harness.baseUrl}${AGENT_PROFILE_AVATARS_PATH}/liora/avatar-123456-abcd.png`,
      )
      expect(unauthGet.status).toBe(401)

      // Wrong method & wrong Content-Type
      const wrongMethodUpload = await fetch(`${harness.baseUrl}${AGENT_PROFILE_AVATARS_PATH}`, {
        method: 'GET',
        headers: { 'x-apsis-token': harness.token },
      })
      expect(wrongMethodUpload.status).toBe(405)

      const wrongCt = await fetch(`${harness.baseUrl}${AGENT_PROFILE_AVATARS_PATH}`, {
        method: 'POST',
        headers: { 'x-apsis-token': harness.token, 'content-type': 'text/plain' },
        body: '{}',
      })
      expect(wrongCt.status).toBe(415)

      // 2. Upload PNG happy path + SSE emit + GET headers + exact bytes
      const pngBytes = makePngBytes(64)
      harness.publishedTopics.length = 0
      const pngResp = await fetch(`${harness.baseUrl}${AGENT_PROFILE_AVATARS_PATH}`, {
        method: 'POST',
        headers: { 'x-apsis-token': harness.token, 'content-type': 'application/json' },
        body: JSON.stringify({
          agentId: 'liora',
          mimeType: 'image/png',
          dataBase64: pngBytes.toString('base64'),
        }),
      })
      expect(pngResp.status).toBe(200)
      const pngJson = (await pngResp.json()) as { ok: true; result: UploadAgentAvatarResult }
      expect(pngJson.ok).toBe(true)
      expect(pngJson.result.avatar).toMatch(/^\/api\/apsis\/agents\/avatars\/liora\/avatar-\d+-[a-z0-9]{4,8}\.png$/)
      expect(pngJson.result.profile.avatar).toBe(pngJson.result.avatar)
      expect(harness.publishedTopics).toContain('agents')
      const pngFilename = pngJson.result.avatar.split('/').pop()!
      expect(SAFE_AVATAR_FILENAME_RE.test(pngFilename)).toBe(true)

      const getPng = await fetch(`${harness.baseUrl}${pngJson.result.avatar}`, {
        headers: { 'x-apsis-token': harness.token },
      })
      expect(getPng.status).toBe(200)
      expect(getPng.headers.get('content-type')).toBe('image/png')
      expect(getPng.headers.get('x-content-type-options')).toBe('nosniff')
      expect(getPng.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
      expect(getPng.headers.get('content-security-policy')).toBe("default-src 'none'")
      const servedPng = Buffer.from(await getPng.arrayBuffer())
      expect(servedPng.equals(pngBytes)).toBe(true)

      const headPng = await fetch(`${harness.baseUrl}${pngJson.result.avatar}`, {
        method: 'HEAD',
        headers: { 'x-apsis-token': harness.token },
      })
      expect(headPng.status).toBe(200)
      expect(headPng.headers.get('content-type')).toBe('image/png')
      expect((await headPng.arrayBuffer()).byteLength).toBe(0)

      // Unknown agentId -> 404 APSIS_AGENT_NOT_FOUND
      const unknownUpload = await fetch(`${harness.baseUrl}${AGENT_PROFILE_AVATARS_PATH}`, {
        method: 'POST',
        headers: { 'x-apsis-token': harness.token, 'content-type': 'application/json' },
        body: JSON.stringify({
          agentId: 'does-not-exist',
          mimeType: 'image/png',
          dataBase64: pngBytes.toString('base64'),
        }),
      })
      expect(unknownUpload.status).toBe(404)
      expect(((await unknownUpload.json()) as { code?: string }).code).toBe('APSIS_AGENT_NOT_FOUND')

      // 3. Upload JPEG -> replaces old PNG and cleans up old file!
      const jpgBytes = makeJpegBytes(48)
      const jpgResp = await fetch(`${harness.baseUrl}${AGENT_PROFILE_AVATARS_PATH}`, {
        method: 'POST',
        headers: { 'x-apsis-token': harness.token, 'content-type': 'application/json' },
        body: JSON.stringify({
          agentId: 'liora',
          mimeType: 'image/jpeg',
          dataBase64: jpgBytes.toString('base64'),
        }),
      })
      expect(jpgResp.status).toBe(200)
      const jpgJson = (await jpgResp.json()) as { ok: true; result: UploadAgentAvatarResult }
      expect(jpgJson.result.avatar).toMatch(/\.jpg$/)
      const lioraDir = join(dshHome, 'agents', 'liora')
      expect(existsSync(join(lioraDir, pngFilename))).toBe(false)

      const getJpg = await fetch(`${harness.baseUrl}${jpgJson.result.avatar}`, {
        headers: { 'x-apsis-token': harness.token },
      })
      expect(getJpg.status).toBe(200)
      expect(getJpg.headers.get('content-type')).toBe('image/jpeg')
      expect(Buffer.from(await getJpg.arrayBuffer()).equals(jpgBytes)).toBe(true)

      // 4. Upload WebP -> replaces old JPEG and cleans up old file!
      const webpBytes = makeWebpBytes(48)
      const webpResp = await fetch(`${harness.baseUrl}${AGENT_PROFILE_AVATARS_PATH}`, {
        method: 'POST',
        headers: { 'x-apsis-token': harness.token, 'content-type': 'application/json' },
        body: JSON.stringify({
          agentId: 'liora',
          mimeType: 'image/webp',
          dataBase64: webpBytes.toString('base64'),
        }),
      })
      expect(webpResp.status).toBe(200)
      const webpJson = (await webpResp.json()) as { ok: true; result: UploadAgentAvatarResult }
      expect(webpJson.result.avatar).toMatch(/\.webp$/)
      lastAvatarPath = webpJson.result.avatar
      const avatarFilesNow = readdirSync(lioraDir).filter(f => SAFE_AVATAR_FILENAME_RE.test(f))
      expect(avatarFilesNow).toHaveLength(1)

      const getWebp = await fetch(`${harness.baseUrl}${webpJson.result.avatar}`, {
        headers: { 'x-apsis-token': harness.token },
      })
      expect(getWebp.status).toBe(200)
      expect(getWebp.headers.get('content-type')).toBe('image/webp')
      expect(Buffer.from(await getWebp.arrayBuffer()).equals(webpBytes)).toBe(true)

      // 5. Reject SVG, HTML, GIF, and magic-byte mismatches with 400 APSIS_AGENT_BAD_REQUEST
      const badPayloads = [
        {
          label: 'svg-mime',
          mimeType: 'image/svg+xml',
          dataBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64'),
        },
        {
          label: 'svg-disguised-as-png',
          mimeType: 'image/png',
          dataBase64: Buffer.from('<svg><script>alert(1)</script></svg>').toString('base64'),
        },
        {
          label: 'html-disguised-as-jpeg',
          mimeType: 'image/jpeg',
          dataBase64: Buffer.from('<!DOCTYPE html><html></html>').toString('base64'),
        },
        {
          label: 'gif-mime',
          mimeType: 'image/gif',
          dataBase64: Buffer.from('GIF89a\x01\x00\x01\x00').toString('base64'),
        },
        {
          label: 'gif-disguised-as-webp',
          mimeType: 'image/webp',
          dataBase64: Buffer.from('GIF89a0123456789').toString('base64'),
        },
        {
          label: 'png-bytes-as-jpeg',
          mimeType: 'image/jpeg',
          dataBase64: makePngBytes().toString('base64'),
        },
        {
          label: 'jpeg-bytes-as-png',
          mimeType: 'image/png',
          dataBase64: makeJpegBytes().toString('base64'),
        },
        {
          label: 'riff-wave-as-webp',
          mimeType: 'image/webp',
          dataBase64: Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'ascii').toString('base64'),
        },
      ]
      for (const bad of badPayloads) {
        const resp = await fetch(`${harness.baseUrl}${AGENT_PROFILE_AVATARS_PATH}`, {
          method: 'POST',
          headers: { 'x-apsis-token': harness.token, 'content-type': 'application/json' },
          body: JSON.stringify({
            agentId: 'liora',
            mimeType: bad.mimeType,
            dataBase64: bad.dataBase64,
          }),
        })
        expect(resp.status, bad.label).toBe(400)
        const json = (await resp.json()) as { ok: boolean; code?: string }
        expect(json.code, bad.label).toBe('APSIS_AGENT_BAD_REQUEST')
      }

      // 6. Oversize decoded binary (>300 KiB but under 512 KiB JSON body) -> 413
      const oversizeDecoded = makePngBytes(MAX_AVATAR_DECODED_BYTES + 1024)
      const overDecodedResp = await fetch(`${harness.baseUrl}${AGENT_PROFILE_AVATARS_PATH}`, {
        method: 'POST',
        headers: { 'x-apsis-token': harness.token, 'content-type': 'application/json' },
        body: JSON.stringify({
          agentId: 'liora',
          mimeType: 'image/png',
          dataBase64: oversizeDecoded.toString('base64'),
        }),
      })
      expect(overDecodedResp.status).toBe(413)

      // Oversize raw JSON body (>512 KiB) -> 413
      const overBodyResp = await fetch(`${harness.baseUrl}${AGENT_PROFILE_AVATARS_PATH}`, {
        method: 'POST',
        headers: { 'x-apsis-token': harness.token, 'content-type': 'application/json' },
        body: JSON.stringify({
          agentId: 'liora',
          mimeType: 'image/png',
          dataBase64: 'A'.repeat(550 * 1024),
        }),
      })
      expect(overBodyResp.status).toBe(413)

      // 7. GET 404 for missing avatar & path traversal / invalid filename rejection
      const missingGet = await fetch(
        `${harness.baseUrl}${AGENT_PROFILE_AVATARS_PATH}/liora/avatar-999999999-ffff.png`,
        { headers: { 'x-apsis-token': harness.token } },
      )
      expect(missingGet.status).toBe(404)

      for (const badPath of [
        `${AGENT_PROFILE_AVATARS_PATH}/liora/../../profiles.json`,
        `${AGENT_PROFILE_AVATARS_PATH}/liora/..%2fprofiles.json`,
        `${AGENT_PROFILE_AVATARS_PATH}/..%2fdefault/avatar-1-abcd.png`,
        `${AGENT_PROFILE_AVATARS_PATH}/liora/SOUL.md`,
        `${AGENT_PROFILE_AVATARS_PATH}/liora/avatar-123-abcd.svg`,
        `${AGENT_PROFILE_AVATARS_PATH}/con/avatar-123-abcd.png`,
      ]) {
        const res = await sendRawHttpGet(harness.port, badPath, {
          'x-apsis-token': harness.token,
        })
        expect(res.status, badPath).toBe(400)
        expect(res.body, badPath).not.toContain('schemaVersion')
      }

      // 8. Rollback new avatar file if profile commit fails!
      const storeAny = harness.ctx.apsisAgentProfile.store as unknown as {
        updateProfile: AgentProfileStore['updateProfile']
      }
      const origUpdate = storeAny.updateProfile.bind(harness.ctx.apsisAgentProfile.store)
      storeAny.updateProfile = () => {
        throw new AgentProfileError('Simulated commit failure', 'APSIS_AGENT_CONFLICT', 409)
      }
      try {
        expect(() =>
          harness.ctx.apsisAgentProfile.uploadAvatar({
            agentId: 'liora',
            mimeType: 'image/png',
            dataBase64: makePngBytes(10).toString('base64'),
          }),
        ).toThrow(/Simulated commit failure/)
      } finally {
        storeAny.updateProfile = origUpdate
      }
      // Only the previous WebP avatar file remains; rolled-back PNG file was deleted
      const filesAfterRollback = readdirSync(lioraDir).filter(f => SAFE_AVATAR_FILENAME_RE.test(f))
      expect(filesAfterRollback).toHaveLength(1)
      expect(filesAfterRollback[0]).toMatch(/\.webp$/)

      // 9. Cleanup on update_profile clear (null), replace with external URL, and delete_profile
      // Replace with external URL removes old local WebP file
      const replaceResp = await harness.postAction({
        action: 'update_profile',
        agentId: 'liora',
        patch: { avatar: 'https://example.com/avatar.png' },
      })
      expect(replaceResp.status).toBe(200)
      expect(readdirSync(lioraDir).filter(f => SAFE_AVATAR_FILENAME_RE.test(f))).toHaveLength(0)

      // Upload again and clear via avatar: null
      const reupload = harness.ctx.apsisAgentProfile.uploadAvatar({
        agentId: 'liora',
        mimeType: 'image/png',
        dataBase64: makePngBytes(12).toString('base64'),
      })
      expect(readdirSync(lioraDir).filter(f => SAFE_AVATAR_FILENAME_RE.test(f))).toHaveLength(1)
      const clearAvatarResp = await harness.postAction({
        action: 'update_profile',
        agentId: 'liora',
        patch: { avatar: null },
      })
      expect(clearAvatarResp.status).toBe(200)
      expect(readdirSync(lioraDir).filter(f => SAFE_AVATAR_FILENAME_RE.test(f))).toHaveLength(0)

      // Upload for temp-agent, then delete_profile cleans up local avatar files
      const tempUpload = harness.ctx.apsisAgentProfile.uploadAvatar({
        agentId: 'temp-agent',
        mimeType: 'image/png',
        dataBase64: makePngBytes(12).toString('base64'),
      })
      lastAvatarPath = tempUpload.avatar
      const tempDir = join(dshHome, 'agents', 'temp-agent')
      expect(readdirSync(tempDir).filter(f => SAFE_AVATAR_FILENAME_RE.test(f))).toHaveLength(1)
      const delResp = await harness.postAction({
        action: 'delete_profile',
        agentId: 'temp-agent',
      })
      expect(delResp.status).toBe(200)
      expect(readdirSync(tempDir).filter(f => SAFE_AVATAR_FILENAME_RE.test(f))).toHaveLength(0)

      // Re-upload one avatar on liora so we can verify hot-dispose returns 404 even for existing file
      lastAvatarPath = harness.ctx.apsisAgentProfile.uploadAvatar({
        agentId: 'liora',
        mimeType: 'image/png',
        dataBase64: makePngBytes(12).toString('base64'),
      }).avatar
      expect(reupload.avatar).toMatch(/\.png$/)

      // 10. Read-only degraded storage rejects avatar upload with 409 APSIS_AGENT_READONLY_STORAGE
      const origProfilesRaw = readFileSync(harness.ctx.apsisAgentProfile.store.profilesFilePath, 'utf8')
      const parsedProfiles = JSON.parse(origProfilesRaw) as Record<string, unknown>
      writeFileSync(
        harness.ctx.apsisAgentProfile.store.profilesFilePath,
        JSON.stringify({ ...parsedProfiles, schemaVersion: 2 }, null, 2),
        'utf8',
      )
      const readonlyUpload = await fetch(`${harness.baseUrl}${AGENT_PROFILE_AVATARS_PATH}`, {
        method: 'POST',
        headers: { 'x-apsis-token': harness.token, 'content-type': 'application/json' },
        body: JSON.stringify({
          agentId: 'liora',
          mimeType: 'image/png',
          dataBase64: makePngBytes(12).toString('base64'),
        }),
      })
      expect(readonlyUpload.status).toBe(409)
      expect(((await readonlyUpload.json()) as { code?: string }).code).toBe(
        'APSIS_AGENT_READONLY_STORAGE',
      )
      writeFileSync(harness.ctx.apsisAgentProfile.store.profilesFilePath, origProfilesRaw, 'utf8')

      // 11. Disposing the plugin unregisters avatar routes -> 404!
      await harness.ctx.fiber.dispose()
      const postAfterDispose = await fetch(`${harness.baseUrl}${AGENT_PROFILE_AVATARS_PATH}`, {
        method: 'POST',
        headers: { 'x-apsis-token': harness.token, 'content-type': 'application/json' },
        body: JSON.stringify({
          agentId: 'liora',
          mimeType: 'image/png',
          dataBase64: makePngBytes(12).toString('base64'),
        }),
      })
      expect(postAfterDispose.status).toBe(404)

      const getAfterDispose = await fetch(`${harness.baseUrl}${lastAvatarPath}`, {
        headers: { 'x-apsis-token': harness.token },
      })
      expect(getAfterDispose.status).toBe(404)
    } finally {
      await harness.close()
    }
  })

  it('3. Managed SOUL.md version snapshots: manual_edit, no-duplicate, unlink_copy, max-20 pruning, path traversal guard, and rollback_persona_version with undo snapshot', async () => {
    const root = makeTempDir('apsis-b5-soul-history-')
    const dshHome = join(root, 'dsh')
    const userHome = join(root, 'home')
    const extMd = join(root, 'external-persona.md')
    writeFileSync(extMd, '# External Persona\nFrom external file.\n', 'utf8')

    const harness = await createHttpHarness({ dshHome, userHome })
    try {
      const ap = harness.ctx.apsisAgentProfile
      ap.createProfile({ agentId: 'liora', displayName: 'Liora' })

      // Initial write over empty SOUL.md produces NO snapshot
      ap.writeManagedPersona('liora', '# Version 1\nFirst managed persona.')
      expect(ap.listPersonaVersions('liora')).toHaveLength(0)

      // Writing identical content produces NO duplicate snapshot
      ap.writeManagedPersona('liora', '# Version 1\nFirst managed persona.')
      expect(ap.listPersonaVersions('liora')).toHaveLength(0)

      // Second edit snapshots Version 1 as `manual_edit`
      ap.writeManagedPersona('liora', '# Version 2\nSecond managed persona.')
      const afterEdit2 = ap.listPersonaVersions('liora')
      expect(afterEdit2).toHaveLength(1)
      expect(afterEdit2[0]).toMatchObject({
        agentId: 'liora',
        reason: 'manual_edit',
      })
      expect(typeof afterEdit2[0]!.createdAt).toBe('number')
      expect(afterEdit2[0]!.charCount).toBe('# Version 1\nFirst managed persona.'.trim().length)
      expect(afterEdit2[0]!.preview).toContain('Version 1')

      // Link external, then unlink with copyCachedToManaged=true -> snapshots Version 2 as `unlink_copy`!
      ap.linkExternalPersona('liora', extMd)
      expect(existsSync(join(dshHome, 'agents', 'liora', '.external-persona.cache.md'))).toBe(true)
      ap.unlinkExternalPersona('liora', true)
      const afterUnlink = ap.listPersonaVersions('liora')
      expect(afterUnlink).toHaveLength(2)
      expect(afterUnlink[0]!.reason).toBe('unlink_copy')
      expect(afterUnlink[0]!.preview).toContain('Version 2')
      expect(ap.readPersonaPrompt('liora').content).toContain('From external file')

      // Perform 25 distinct edits -> max 20 retained, newest first, oldest pruned on disk!
      for (let i = 1; i <= 25; i += 1) {
        stepPastSoulMergeWindow()
        ap.writeManagedPersona('liora', `# Iteration ${String(i)}\nBody line ${String(i)}`)
      }
      const listResp = await harness.postAction({
        action: 'list_persona_versions',
        agentId: 'liora',
      })
      expect(listResp.status).toBe(200)
      const listJson = (await listResp.json()) as {
        ok: true
        result: readonly ManagedPersonaVersionSummary[]
      }
      expect(listJson.result).toHaveLength(MAX_MANAGED_PERSONA_VERSIONS)
      // Current SOUL.md is Iteration 25, so newest snapshot is Iteration 24 and oldest retained is Iteration 5!
      expect(listJson.result[0]!.preview).toContain('Iteration 24')
      expect(listJson.result[MAX_MANAGED_PERSONA_VERSIONS - 1]!.preview).toContain('Iteration 5')

      const historyDir = join(dshHome, 'agents', 'liora', '.soul-history')
      const mdFiles = readdirSync(historyDir).filter(f => f.endsWith('.md'))
      expect(mdFiles).toHaveLength(MAX_MANAGED_PERSONA_VERSIONS)

      // get_persona_version happy path
      const oldestRetained = listJson.result[MAX_MANAGED_PERSONA_VERSIONS - 1]!
      const getResp = await harness.postAction({
        action: 'get_persona_version',
        agentId: 'liora',
        versionId: oldestRetained.versionId,
      })
      expect(getResp.status).toBe(200)
      const getJson = (await getResp.json()) as { ok: true; result: ManagedPersonaVersionDetail }
      expect(getJson.result.version.versionId).toBe(oldestRetained.versionId)
      expect(getJson.result.content).toBe('# Iteration 5\nBody line 5')

      // get_persona_version path traversal & missing version rejections
      for (const badVersionId of ['../SOUL', '..\\SOUL', 'v-123-abcd.md', 'v-123-ab/../../x', '']) {
        const badResp = await harness.postAction({
          action: 'get_persona_version',
          agentId: 'liora',
          versionId: badVersionId,
        })
        expect(badResp.status, badVersionId).toBe(400)
        const badJson = (await badResp.json()) as { code?: string }
        expect(badJson.code, badVersionId).toBe('APSIS_AGENT_BAD_REQUEST')
      }

      const missingVerResp = await harness.postAction({
        action: 'get_persona_version',
        agentId: 'liora',
        versionId: 'v-999999999999-abcdef',
      })
      expect(missingVerResp.status).toBe(404)

      // Re-link external, then rollback to the OLDEST retained (20th) version!
      // Verifies: (1) reading target before pruning doesn't lose the 20th version,
      // (2) current SOUL.md (Iteration 25) is saved as `rollback_before`,
      // (3) personaSource switches back to `managed` and clears external cache,
      // (4) SSE `'agents'` is emitted!
      ap.linkExternalPersona('liora', extMd)
      expect(ap.getProfile('liora')?.personaSource.kind).toBe('external')
      expect(existsSync(join(dshHome, 'agents', 'liora', '.external-persona.cache.md'))).toBe(true)

      harness.publishedTopics.length = 0
      const rollbackResp = await harness.postAction({
        action: 'rollback_persona_version',
        agentId: 'liora',
        versionId: oldestRetained.versionId,
      })
      expect(rollbackResp.status).toBe(200)
      const rbJson = (await rollbackResp.json()) as {
        ok: true
        result: RollbackManagedPersonaVersionResult
      }
      expect(rbJson.result.version.versionId).toBe(oldestRetained.versionId)
      expect(rbJson.result.persona.source).toEqual({ kind: 'managed', relPath: 'SOUL.md' })
      expect(rbJson.result.persona.content).toBe('# Iteration 5\nBody line 5')
      expect(ap.getProfile('liora')?.personaSource).toEqual({ kind: 'managed', relPath: 'SOUL.md' })
      expect(existsSync(join(dshHome, 'agents', 'liora', '.external-persona.cache.md'))).toBe(false)
      expect(harness.publishedTopics).toContain('agents')

      // Undo snapshot (`rollback_before`) is now at index 0 containing Iteration 25!
      const afterRbList = ap.listPersonaVersions('liora')
      expect(afterRbList).toHaveLength(MAX_MANAGED_PERSONA_VERSIONS)
      expect(afterRbList[0]!.reason).toBe('rollback_before')
      expect(afterRbList[0]!.preview).toContain('Iteration 25')
      const undoDetail = ap.getPersonaVersion('liora', afterRbList[0]!.versionId)
      expect(undoDetail.content).toBe('# Iteration 25\nBody line 25')
    } finally {
      await harness.close()
    }
  })

  it('4. Client facade (apsisAgentProfileClient): exercises all 9 new typed convenience methods end-to-end against HTTP routes', async () => {
    const root = makeTempDir('apsis-b5-client-facade-')
    const dshHome = join(root, 'dsh')
    const userHome = join(root, 'home')
    const extMd = join(root, 'client-ext.md')
    writeFileSync(extMd, '# External v1\nInitial text.', 'utf8')

    const harness = await createHttpHarness({ dshHome, userHome })
    const origFetch = globalThis.fetch

    // Proxy relative `/api/...` client fetches to our real loopback HTTP server with auth header
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const fullUrl = urlStr.startsWith('/') ? `${harness.baseUrl}${urlStr}` : urlStr
      const headers = new Headers(init?.headers)
      headers.set('x-apsis-token', harness.token)
      return origFetch(fullUrl, { ...init, headers })
    }) as typeof fetch

    const clientCtx = new Context()
    clientCtx.provide('locale', {
      register: () => () => {},
      bind: () => (k: string) => k,
    } as never)
    clientCtx.provide('slots', {
      provideRoot: () => () => {},
      inject: () => () => {},
      register: () => () => {},
    } as never)
    clientCtx.provide('configForms', {
      get: () => ({
        subscribe: () => () => {},
        getSnapshot: () => ({ value: {} }),
        set: async () => {},
      }),
    } as never)

    const disposeClient = ApsisAgentProfileClient.apply(clientCtx)
    try {
      const client = clientCtx.apsisAgentProfileClient

      // Create profile with homeGreeting + initial managed persona
      await client.createProfile({
        agentId: 'facade-agent',
        displayName: 'Facade Agent',
        homeGreeting: 'Hi from facade',
        initialPersonaContent: 'SOUL v1',
      })

      // 1. getProfile (with & without includePersonaContent)
      const profWithoutContent = await client.getProfile('facade-agent')
      expect(profWithoutContent.profile.agentId).toBe('facade-agent')
      expect(profWithoutContent.profile.homeGreeting).toBe('Hi from facade')
      expect(profWithoutContent.personaContent).toBeUndefined()

      const profWithContent = await client.getProfile('facade-agent', {
        includePersonaContent: true,
      })
      expect(profWithContent.personaContent).toBe('SOUL v1')

      // 2. uploadAvatar
      const uploadRes = await client.uploadAvatar({
        agentId: 'facade-agent',
        mimeType: 'image/png',
        dataBase64: makePngBytes(24).toString('base64'),
      })
      expect(uploadRes.avatar).toMatch(/^\/api\/apsis\/agents\/avatars\/facade-agent\/avatar-\d+-[a-z0-9]{4,8}\.png$/)
      expect(uploadRes.profile.avatar).toBe(uploadRes.avatar)

      // 3-5. listPersonaVersions / getPersonaVersion / rollbackPersonaVersion
      await client.writeManagedPersona('facade-agent', 'SOUL v2')
      const versions = await client.listPersonaVersions('facade-agent')
      expect(versions).toHaveLength(1)
      expect(versions[0]!.reason).toBe('manual_edit')

      const detail = await client.getPersonaVersion('facade-agent', versions[0]!.versionId)
      expect(detail.content).toBe('SOUL v1')

      const rb = await client.rollbackPersonaVersion('facade-agent', versions[0]!.versionId)
      expect(rb.persona.content).toBe('SOUL v1')

      // 6. refreshExternalPersona
      await client.linkExternalPersona('facade-agent', extMd)
      writeFileSync(extMd, '# External v2\nUpdated text.', 'utf8')
      const refreshed = await client.refreshExternalPersona('facade-agent')
      expect(refreshed.content).toContain('External v2')

      // 7-9. backupCustomBundle / listCustomBundleBackups / rollbackCustomBundle
      const bundleDir = join(dshHome, 'profiles', 'apsis', 'custom-bundles', 'my-bundle')
      mkdirSync(bundleDir, { recursive: true })
      writeFileSync(join(bundleDir, 'manifest.json'), '{"v":1}', 'utf8')

      const backup = await client.backupCustomBundle('my-bundle', 'before edit')
      expect(backup.bundleId).toBe('my-bundle')
      expect(backup.note).toBe('before edit')

      const backups = await client.listCustomBundleBackups()
      expect(backups.some(b => b.backupId === backup.backupId)).toBe(true)

      writeFileSync(join(bundleDir, 'manifest.json'), '{"v":2}', 'utf8')
      const restored = await client.rollbackCustomBundle(backup.backupId)
      expect(restored.backupId).toBe(backup.backupId)
      expect(readFileSync(join(bundleDir, 'manifest.json'), 'utf8')).toBe('{"v":1}')
    } finally {
      disposeClient()
      globalThis.fetch = origFetch
      await clientCtx.fiber.dispose()
      await harness.close()
    }
  })

  it('5. [P1-02] Strict multi-level realpath & lstat containment rejects symlink/junction redirection on agentDir and .soul-history without reading or deleting outside agentsRootDir', async () => {
    const root = makeTempDir('apsis-b5-p102-containment-')
    const dshHome = join(root, 'dsh')
    const userHome = join(root, 'home')
    const dirLinkType: 'junction' | 'dir' = process.platform === 'win32' ? 'junction' : 'dir'

    // Outside victim directory #1 (mounted as redirected agentDir)
    const outsideAgentTarget = join(root, 'outside-agent-target')
    mkdirSync(join(outsideAgentTarget, '.soul-history'), { recursive: true })
    writeFileSync(join(outsideAgentTarget, 'SOUL.md'), '# Outside Secret SOUL', 'utf8')
    writeFileSync(
      join(outsideAgentTarget, '.soul-history', 'index.json'),
      JSON.stringify([
        {
          versionId: 'v-1000-abcd',
          agentId: 'redirected-agent',
          createdAt: 1000,
          reason: 'manual_edit',
          charCount: 18,
          preview: 'Outside Secret Old',
        },
      ]),
      'utf8',
    )
    writeFileSync(
      join(outsideAgentTarget, '.soul-history', 'v-1000-abcd.md'),
      'Outside Secret Old',
      'utf8',
    )
    const outsideAvatarName = 'avatar-1000-abcd.png'
    writeFileSync(join(outsideAgentTarget, outsideAvatarName), makePngBytes(24))
    writeFileSync(join(outsideAgentTarget, 'keep-me.txt'), 'must never be deleted', 'utf8')

    // Outside victim directory #2 (mounted as redirected .soul-history inside a real agentDir)
    const outsideHistoryTarget = join(root, 'outside-history-target')
    mkdirSync(outsideHistoryTarget, { recursive: true })
    writeFileSync(
      join(outsideHistoryTarget, 'index.json'),
      JSON.stringify([
        {
          versionId: 'v-2000-ef01',
          agentId: 'hist-redirect',
          createdAt: 2000,
          reason: 'manual_edit',
          charCount: 15,
          preview: 'Outside History',
        },
      ]),
      'utf8',
    )
    writeFileSync(join(outsideHistoryTarget, 'v-2000-ef01.md'), 'Outside History', 'utf8')
    writeFileSync(join(outsideHistoryTarget, 'precious.txt'), 'do not delete', 'utf8')

    const harness = await createHttpHarness({ dshHome, userHome })
    try {
      const ap = harness.ctx.apsisAgentProfile
      const store = ap.store

      // A. Pre-existing junction at `agents/prelinked` before createProfile -> rejected with 403, outside untouched!
      symlinkSync(outsideAgentTarget, join(store.agentsRootDir, 'prelinked'), dirLinkType)
      try {
        ap.createProfile({ agentId: 'prelinked', displayName: 'Prelinked' })
        expect.unreachable('Expected createProfile to reject symlinked/junctioned agentDir')
      } catch (err) {
        expect(err).toBeInstanceOf(AgentProfileError)
        expect((err as AgentProfileError).code).toBe('APSIS_AGENT_FORBIDDEN_PATH')
        expect((err as AgentProfileError).statusCode).toBe(403)
      }
      expect(ap.getProfile('prelinked')).toBeUndefined()
      expect(existsSync(join(outsideAgentTarget, '.soul-history', 'v-1000-abcd.md'))).toBe(true)
      expect(existsSync(join(outsideAgentTarget, outsideAvatarName))).toBe(true)
      expect(readFileSync(join(outsideAgentTarget, 'SOUL.md'), 'utf8')).toBe('# Outside Secret SOUL')
      expect(existsSync(join(outsideAgentTarget, 'keep-me.txt'))).toBe(true)

      // B. Existing profile whose `agents/redirected-agent` is swapped to a junction pointing outside
      ap.createProfile({
        agentId: 'redirected-agent',
        displayName: 'Redirected',
        avatar: `${AGENT_PROFILE_AVATARS_PATH}/redirected-agent/${outsideAvatarName}`,
      })
      rmSync(store.agentDirFor('redirected-agent'), { recursive: true, force: true })
      symlinkSync(outsideAgentTarget, store.agentDirFor('redirected-agent'), dirLinkType)

      expect(() =>
        assertContainedAgentSubpath(store.agentsRootDir, 'redirected-agent', [
          '.soul-history',
          'index.json',
        ]),
      ).toThrow(AgentProfileError)

      for (const op of [
        () => ap.listPersonaVersions('redirected-agent'),
        () => ap.getPersonaVersion('redirected-agent', 'v-1000-abcd'),
        () => ap.writeManagedPersona('redirected-agent', '# Overwrite attempt'),
        () => ap.rollbackPersonaVersion('redirected-agent', 'v-1000-abcd'),
        () =>
          ap.uploadAvatar({
            agentId: 'redirected-agent',
            mimeType: 'image/png',
            dataBase64: makePngBytes(16).toString('base64'),
          }),
      ]) {
        try {
          op()
          expect.unreachable('Expected symlinked agentDir operation to throw 403')
        } catch (err) {
          expect(err).toBeInstanceOf(AgentProfileError)
          expect((err as AgentProfileError).code).toBe('APSIS_AGENT_FORBIDDEN_PATH')
          expect((err as AgentProfileError).statusCode).toBe(403)
        }
      }

      // HTTP GET for avatar inside redirected agentDir returns 403 and NEVER leaks outside bytes
      const avatarResp = await fetch(
        `${harness.baseUrl}${AGENT_PROFILE_AVATARS_PATH}/redirected-agent/${outsideAvatarName}`,
        { headers: { 'x-apsis-token': harness.token } },
      )
      expect(avatarResp.status).toBe(403)
      expect(((await avatarResp.json()) as { code?: string }).code).toBe(
        'APSIS_AGENT_FORBIDDEN_PATH',
      )

      // Deleting redirected profile MUST NOT delete anything inside outsideAgentTarget!
      ap.deleteProfile('redirected-agent')
      expect(existsSync(join(outsideAgentTarget, outsideAvatarName))).toBe(true)
      expect(existsSync(join(outsideAgentTarget, '.soul-history', 'v-1000-abcd.md'))).toBe(true)
      expect(readFileSync(join(outsideAgentTarget, 'SOUL.md'), 'utf8')).toBe('# Outside Secret SOUL')
      expect(existsSync(join(outsideAgentTarget, 'keep-me.txt'))).toBe(true)

      // C. Legitimate real `agents/hist-redirect` directory with junctioned `.soul-history` -> outsideHistoryTarget
      ap.createProfile({
        agentId: 'hist-redirect',
        displayName: 'Hist Redirect',
        initialPersonaContent: '# Original Safe SOUL',
      })
      symlinkSync(outsideHistoryTarget, store.soulHistoryDirFor('hist-redirect'), dirLinkType)

      for (const op of [
        () => ap.listPersonaVersions('hist-redirect'),
        () => ap.getPersonaVersion('hist-redirect', 'v-2000-ef01'),
        () => ap.writeManagedPersona('hist-redirect', '# Attempt edit over junctioned history'),
        () => ap.rollbackPersonaVersion('hist-redirect', 'v-2000-ef01'),
      ]) {
        try {
          op()
          expect.unreachable('Expected junctioned .soul-history operation to throw 403')
        } catch (err) {
          expect(err).toBeInstanceOf(AgentProfileError)
          expect((err as AgentProfileError).code).toBe('APSIS_AGENT_FORBIDDEN_PATH')
          expect((err as AgentProfileError).statusCode).toBe(403)
        }
      }
      // Original SOUL.md & outsideHistoryTarget both remain untouched
      expect(readFileSync(store.managedSoulPathFor('hist-redirect'), 'utf8')).toBe(
        '# Original Safe SOUL',
      )
      expect(existsSync(join(outsideHistoryTarget, 'precious.txt'))).toBe(true)
      expect(existsSync(join(outsideHistoryTarget, 'v-2000-ef01.md'))).toBe(true)

      // Delete & try re-creating `hist-redirect` -> clearSoulHistoryDirBestEffort + createProfile NEVER deletes outsideHistoryTarget!
      ap.deleteProfile('hist-redirect')
      try {
        ap.createProfile({ agentId: 'hist-redirect', displayName: 'Recreate Attempt' })
        expect.unreachable('Expected recreate with junctioned .soul-history to reject with 403')
      } catch (err) {
        expect(err).toBeInstanceOf(AgentProfileError)
        expect((err as AgentProfileError).code).toBe('APSIS_AGENT_FORBIDDEN_PATH')
        expect((err as AgentProfileError).statusCode).toBe(403)
      }
      expect(existsSync(join(outsideHistoryTarget, 'precious.txt'))).toBe(true)
      expect(existsSync(join(outsideHistoryTarget, 'v-2000-ef01.md'))).toBe(true)
      expect(existsSync(join(outsideHistoryTarget, 'index.json'))).toBe(true)

      // D. Cross-agent internal junction (`agents/agent-a/.soul-history` -> `agents/agent-b/.soul-history`) also rejected!
      ap.createProfile({ agentId: 'agent-a', displayName: 'A', initialPersonaContent: '# A1' })
      ap.createProfile({ agentId: 'agent-b', displayName: 'B', initialPersonaContent: '# B1' })
      ap.writeManagedPersona('agent-b', '# B2')
      symlinkSync(
        store.soulHistoryDirFor('agent-b'),
        store.soulHistoryDirFor('agent-a'),
        dirLinkType,
      )
      expect(() => ap.listPersonaVersions('agent-a')).toThrow(AgentProfileError)
      expect(ap.listPersonaVersions('agent-b')).toHaveLength(1)
    } finally {
      await harness.close()
    }
  })

  it('6. [P1-11] Transactional .soul-history staging preserves all 20 prior versions on SOUL.md / registry failure, and corrupt index.json throws APSIS_AGENT_READONLY_STORAGE without wiping history', async () => {
    const root = makeTempDir('apsis-b5-p111-transactional-')
    const dshHome = join(root, 'dsh')
    const userHome = join(root, 'home')
    const extMd = join(root, 'ext-p111.md')
    writeFileSync(extMd, '# External Persona Content', 'utf8')

    const harness = await createHttpHarness({ dshHome, userHome })
    try {
      const ap = harness.ctx.apsisAgentProfile
      const store = ap.store
      ap.createProfile({ agentId: 'liora', displayName: 'Liora', initialPersonaContent: '# Seed 0' })

      // Populate exactly 20 retained versions (current SOUL.md is Seed 20, snapshots are Seed 19..Seed 0)
      for (let i = 1; i <= MAX_MANAGED_PERSONA_VERSIONS; i += 1) {
        stepPastSoulMergeWindow()
        ap.writeManagedPersona('liora', `# Seed ${String(i)}`)
      }
      const baselineVersions = ap.listPersonaVersions('liora')
      expect(baselineVersions).toHaveLength(MAX_MANAGED_PERSONA_VERSIONS)
      const baselineContents = baselineVersions.map(v => ({
        versionId: v.versionId,
        content: ap.getPersonaVersion('liora', v.versionId).content,
      }))
      const oldestVersion = baselineVersions[MAX_MANAGED_PERSONA_VERSIONS - 1]!
      expect(baselineContents[MAX_MANAGED_PERSONA_VERSIONS - 1]!.content).toBe('# Seed 0')

      const historyDir = store.soulHistoryDirFor('liora')
      const assertAll20Intact = () => {
        const curList = ap.listPersonaVersions('liora')
        expect(curList.map(v => v.versionId)).toEqual(baselineVersions.map(v => v.versionId))
        const diskMdFiles = readdirSync(historyDir).filter(f => f.endsWith('.md'))
        expect(diskMdFiles).toHaveLength(MAX_MANAGED_PERSONA_VERSIONS)
        for (const expected of baselineContents) {
          expect(ap.getPersonaVersion('liora', expected.versionId).content).toBe(expected.content)
        }
      }

      // A. Simulate SOUL.md write failure during writeManagedPersona -> all 20 original versions intact & staged file removed!
      // Step past the 3-minute manual_edit merge window so staging of a fresh snapshot file is actually exercised.
      stepPastSoulMergeWindow()
      const storeInternals = store as unknown as {
        writeManagedSoulFileSync: (filePath: string, content: string) => void
        updateProfile: AgentProfileStore['updateProfile']
      }
      const origWriteSoul = storeInternals.writeManagedSoulFileSync.bind(store)
      storeInternals.writeManagedSoulFileSync = () => {
        throw new Error('Simulated ENOSPC writing SOUL.md')
      }
      try {
        expect(() => ap.writeManagedPersona('liora', '# Seed 21 failed')).toThrow(
          /Simulated ENOSPC/,
        )
      } finally {
        storeInternals.writeManagedSoulFileSync = origWriteSoul
      }
      expect(readFileSync(store.managedSoulPathFor('liora'), 'utf8')).toBe('# Seed 20')
      assertAll20Intact()

      // B. Link external persona, then simulate profiles.json commit failure during writeManagedPersona,
      // rollbackPersonaVersion (targeting the 20th oldest version!), and unlinkExternalPersona!
      ap.linkExternalPersona('liora', extMd)
      expect(ap.getProfile('liora')?.personaSource.kind).toBe('external')

      const origUpdateProfile = storeInternals.updateProfile.bind(store)
      storeInternals.updateProfile = () => {
        throw new AgentProfileError(
          'Simulated profiles.json commit failure',
          'APSIS_AGENT_READONLY_STORAGE',
          409,
        )
      }
      try {
        expect(() => ap.writeManagedPersona('liora', '# Switch back failed')).toThrow(
          /Simulated profiles\.json commit failure/,
        )
        expect(readFileSync(store.managedSoulPathFor('liora'), 'utf8')).toBe('# Seed 20')
        expect(ap.getProfile('liora')?.personaSource.kind).toBe('external')
        assertAll20Intact()

        expect(() => ap.rollbackPersonaVersion('liora', oldestVersion.versionId)).toThrow(
          /Simulated profiles\.json commit failure/,
        )
        expect(readFileSync(store.managedSoulPathFor('liora'), 'utf8')).toBe('# Seed 20')
        expect(ap.getProfile('liora')?.personaSource.kind).toBe('external')
        assertAll20Intact()

        expect(() => ap.unlinkExternalPersona('liora', true)).toThrow(
          /Simulated profiles\.json commit failure/,
        )
        expect(readFileSync(store.managedSoulPathFor('liora'), 'utf8')).toBe('# Seed 20')
        expect(ap.getProfile('liora')?.personaSource.kind).toBe('external')
        assertAll20Intact()
      } finally {
        storeInternals.updateProfile = origUpdateProfile
      }

      // C. Corrupt index.json protection: syntax error, non-array JSON, and invalid entry schema
      // MUST throw 409 APSIS_AGENT_READONLY_STORAGE and NEVER overwrite corrupt index.json or existing .md snapshots!
      const indexPath = join(historyDir, 'index.json')
      const validIndexBackup = readFileSync(indexPath, 'utf8')

      for (const corruptRaw of [
        '{not valid json',
        '{"not":"an array"}',
        JSON.stringify([{ versionId: '../escape', createdAt: 1, reason: 'manual_edit', charCount: 1, preview: 'x' }]),
      ]) {
        writeFileSync(indexPath, corruptRaw, 'utf8')

        for (const op of [
          () => ap.listPersonaVersions('liora'),
          () => ap.getPersonaVersion('liora', oldestVersion.versionId),
          () => ap.writeManagedPersona('liora', '# Edit while index corrupt'),
          () => ap.rollbackPersonaVersion('liora', oldestVersion.versionId),
        ]) {
          try {
            op()
            expect.unreachable(`Expected corrupt index.json (${corruptRaw}) to throw 409`)
          } catch (err) {
            expect(err).toBeInstanceOf(AgentProfileError)
            expect((err as AgentProfileError).code).toBe('APSIS_AGENT_READONLY_STORAGE')
            expect((err as AgentProfileError).statusCode).toBe(409)
          }
        }

        // HTTP route maps corrupt index.json cleanly to 409 APSIS_AGENT_READONLY_STORAGE
        const httpResp = await harness.postAction({
          action: 'list_persona_versions',
          agentId: 'liora',
        })
        expect(httpResp.status).toBe(409)
        expect(((await httpResp.json()) as { code?: string }).code).toBe(
          'APSIS_AGENT_READONLY_STORAGE',
        )

        // Corrupt index.json was NOT overwritten with a 1-entry array, SOUL.md untouched, and all 20 .md files intact!
        expect(readFileSync(indexPath, 'utf8')).toBe(corruptRaw)
        expect(readFileSync(store.managedSoulPathFor('liora'), 'utf8')).toBe('# Seed 20')
        expect(readdirSync(historyDir).filter(f => f.endsWith('.md'))).toHaveLength(
          MAX_MANAGED_PERSONA_VERSIONS,
        )
      }

      // Restoring valid index.json recovers all 20 versions intact
      writeFileSync(indexPath, validIndexBackup, 'utf8')
      assertAll20Intact()

      // Contrast: missing index.json (`ENOENT`) cleanly returns empty array `[]`
      rmSync(indexPath, { force: true })
      expect(ap.listPersonaVersions('liora')).toEqual([])
    } finally {
      await harness.close()
    }
  })

  it('7. [P2-11] Serving local avatars verifies active profile reference (returns 404 for replaced/cleared/deleted lingering files) and retries pending stale cleanup', async () => {
    const root = makeTempDir('apsis-b5-p211-avatar-ref-')
    const dshHome = join(root, 'dsh')
    const userHome = join(root, 'home')
    const harness = await createHttpHarness({ dshHome, userHome })

    try {
      const ap = harness.ctx.apsisAgentProfile
      const store = ap.store
      ap.createProfile({ agentId: 'liora', displayName: 'Liora' })
      ap.createProfile({ agentId: 'temp-avatar', displayName: 'Temp Avatar' })

      // Upload initial avatar A
      const uploadA = ap.uploadAvatar({
        agentId: 'liora',
        mimeType: 'image/png',
        dataBase64: makePngBytes(32).toString('base64'),
      })
      const fileA = join(store.agentDirFor('liora'), uploadA.avatar.split('/').pop()!)
      expect(existsSync(fileA)).toBe(true)

      const getAOk = await fetch(`${harness.baseUrl}${uploadA.avatar}`, {
        headers: { 'x-apsis-token': harness.token },
      })
      expect(getAOk.status).toBe(200)

      // Simulate transient Windows EBUSY lock blocking unlinkFileSync so replaced/cleared/deleted files linger on disk!
      const storeInternals = store as unknown as {
        unlinkFileSync: (filePath: string) => void
      }
      const origUnlink = storeInternals.unlinkFileSync.bind(store)
      let simulateLock = true
      storeInternals.unlinkFileSync = (filePath: string) => {
        if (simulateLock) {
          const err = new Error(`EBUSY: resource busy or locked, unlink '${filePath}'`) as NodeJS.ErrnoException
          err.code = 'EBUSY'
          throw err
        }
        origUnlink(filePath)
      }

      // 1. Replace avatar A with avatar B -> A lingers on disk, yet GET & HEAD for A immediately return 404!
      const uploadB = ap.uploadAvatar({
        agentId: 'liora',
        mimeType: 'image/jpeg',
        dataBase64: makeJpegBytes(32).toString('base64'),
      })
      const fileB = join(store.agentDirFor('liora'), uploadB.avatar.split('/').pop()!)
      expect(existsSync(fileA)).toBe(true)
      expect(existsSync(fileB)).toBe(true)
      expect(store.getPendingStaleAvatarCount()).toBeGreaterThanOrEqual(1)

      const getAStale = await fetch(`${harness.baseUrl}${uploadA.avatar}`, {
        headers: { 'x-apsis-token': harness.token },
      })
      expect(getAStale.status).toBe(404)
      const headAStale = await fetch(`${harness.baseUrl}${uploadA.avatar}`, {
        method: 'HEAD',
        headers: { 'x-apsis-token': harness.token },
      })
      expect(headAStale.status).toBe(404)

      // Active avatar B still serves 200
      const getBOk = await fetch(`${harness.baseUrl}${uploadB.avatar}`, {
        headers: { 'x-apsis-token': harness.token },
      })
      expect(getBOk.status).toBe(200)

      // 2. Replace avatar B with external URL -> B lingers on disk, GET & HEAD return 404!
      ap.updateProfile('liora', { avatar: 'https://example.com/remote.png' })
      expect(existsSync(fileB)).toBe(true)
      const getBStale = await fetch(`${harness.baseUrl}${uploadB.avatar}`, {
        headers: { 'x-apsis-token': harness.token },
      })
      expect(getBStale.status).toBe(404)

      // 3. Upload avatar C then clear via avatar: null -> C lingers on disk, GET & HEAD return 404!
      const uploadC = ap.uploadAvatar({
        agentId: 'liora',
        mimeType: 'image/webp',
        dataBase64: makeWebpBytes(32).toString('base64'),
      })
      const fileC = join(store.agentDirFor('liora'), uploadC.avatar.split('/').pop()!)
      ap.updateProfile('liora', { avatar: null })
      expect(existsSync(fileC)).toBe(true)
      const getCStale = await fetch(`${harness.baseUrl}${uploadC.avatar}`, {
        headers: { 'x-apsis-token': harness.token },
      })
      expect(getCStale.status).toBe(404)
      const headCStale = await fetch(`${harness.baseUrl}${uploadC.avatar}`, {
        method: 'HEAD',
        headers: { 'x-apsis-token': harness.token },
      })
      expect(headCStale.status).toBe(404)

      // 4. Upload avatar D on temp-avatar then deleteProfile -> D lingers on disk, GET & HEAD return 404!
      const uploadD = ap.uploadAvatar({
        agentId: 'temp-avatar',
        mimeType: 'image/png',
        dataBase64: makePngBytes(24).toString('base64'),
      })
      const fileD = join(store.agentDirFor('temp-avatar'), uploadD.avatar.split('/').pop()!)
      ap.deleteProfile('temp-avatar')
      expect(existsSync(fileD)).toBe(true)
      const getDStale = await fetch(`${harness.baseUrl}${uploadD.avatar}`, {
        headers: { 'x-apsis-token': harness.token },
      })
      expect(getDStale.status).toBe(404)

      // 5. Once Windows lock clears, GET on stale file A cleans up A immediately AND a subsequent mutation
      // retries & cleans up all remaining pending stale files (B, C, D)!
      simulateLock = false
      const getACleanup = await fetch(`${harness.baseUrl}${uploadA.avatar}`, {
        headers: { 'x-apsis-token': harness.token },
      })
      expect(getACleanup.status).toBe(404)
      expect(existsSync(fileA)).toBe(false)

      ap.updateProfile('liora', { bio: 'Trigger pending stale cleanup retry' })
      expect(existsSync(fileB)).toBe(false)
      expect(existsSync(fileC)).toBe(false)
      expect(existsSync(fileD)).toBe(false)
      expect(store.getPendingStaleAvatarCount()).toBe(0)

      // 6. Defense-in-depth in sse-bridge.ts when custom readAvatar handler omits isActiveAvatar
      let registeredAvatarRoute: TestRoute | undefined
      const bridgeHandle = mountAgentProfileWebRoutes(
        {
          register(spec: TestRoute) {
            if (spec.path === AGENT_PROFILE_AVATARS_PATH) registeredAvatarRoute = spec
            return () => {}
          },
        } as never,
        () => ap.getSnapshot(),
        () => undefined,
        async () => ({}),
        {
          uploadAvatar: input => ap.uploadAvatar(input),
          readAvatar: (_agentId, filename) => ({
            bytes: makePngBytes(16),
            mimeType: 'image/png',
            filename,
          }),
        },
      )
      try {
        expect(registeredAvatarRoute).toBeDefined()
        let statusCode = 0
        let bodyText = ''
        await new Promise<void>(resolveDone => {
          registeredAvatarRoute!.handler(
            {
              method: 'GET',
              url: `${AGENT_PROFILE_AVATARS_PATH}/liora/avatar-9999-beef.png`,
              headers: {},
            } as IncomingMessage,
            {
              writeHead(code: number) {
                statusCode = code
              },
              end(chunk?: unknown) {
                bodyText = chunk ? String(chunk) : ''
                resolveDone()
              },
            } as unknown as ServerResponse,
          )
        })
        expect(statusCode).toBe(404)
        expect(bodyText).toContain('APSIS_AGENT_NOT_FOUND')
      } finally {
        bridgeHandle.dispose()
      }
    } finally {
      await harness.close()
    }
  })
})
