import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import ApsisMemory from '@apsis-ai/memory'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import ApsisAgentProfile, { AgentProfileError } from '../src/index.js'

const tempDirs: string[] = []
const activeContexts: Context[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function mountTestRuntime(dshHomeDir: string): Promise<{
  readonly ctx: Context
  readonly memoryRootDir: string
  readonly externalIndexRootDir: string
}> {
  const memoryRootDir = join(dshHomeDir, 'memory')
  const externalIndexRootDir = join(dshHomeDir, 'cache', 'memory-index')
  const ctx = new Context()
  activeContexts.push(ctx)
  ctx.plugin(ApsisCoreInfra, {
    storageDir: join(dshHomeDir, 'storages'),
  })
  ctx.plugin(ApsisMemory, {
    memoryRootDir,
    externalIndexRootDir,
    externalModelsCacheDir: join(dshHomeDir, 'cache', 'models'),
    externalTraceLogFile: join(dshHomeDir, 'logs', 'memory-trace.jsonl'),
    embedding: { mode: 'disabled' },
    bootSweepDelayMs: 60_000,
    idleDreamDelayMs: 60_000,
  })
  ctx.plugin(ApsisAgentProfile, {
    dshHomeDir,
    userHomeDir: dshHomeDir,
  })
  await new Promise(resolve => setTimeout(resolve, 60))
  return { ctx, memoryRootDir, externalIndexRootDir }
}

afterEach(async () => {
  while (activeContexts.length > 0) {
    const c = activeContexts.pop()!
    await c.fiber.dispose().catch(() => {})
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('UX-2.5B · Partner Deletion, Memory Purge, Idle Memory Restore & Symlink Guard', () => {
  it('1. Retain memory on delete saves .archived-profile.json + SOUL.md + memories into orphanAgents and restores intact', async () => {
    const dshHome = makeTempDir('apsis-ux25b-retain-')
    const { ctx, memoryRootDir } = await mountTestRuntime(dshHome)
    const ap = ctx.apsisAgentProfile
    const mem = ctx.apsisMemory

    ap.createProfile({
      agentId: 'linshu',
      displayName: '林树',
      accentColor: '#5B9BD5',
      bio: '雨夜读书伙伴',
      homeGreeting: '今晚也在听雨吗？',
      defaultMode: 'chat',
      initialPersonaContent: '# 林树\n温柔理性的夜间对话伙伴。',
    })

    // Seed private memory + shared public fact + SQLite index
    const remembered = await mem.rememberActionItem({
      agentId: 'linshu',
      category: 'facts_and_prefs',
      text: '林树记得用户偏爱浅烘手冲咖啡',
    })
    expect(remembered.saved).toBe(true)

    const sharedSaved = await mem.rememberActionItem({
      agentId: 'linshu',
      category: 'shared_facts',
      text: '公共事实：用户在上海工作',
    })
    expect(sharedSaved.saved).toBe(true)

    await mem.reconcileAgentIndex('linshu', true, false)

    // Delete with purgeMemory: false (retain memory)
    const delRes = await ap.deleteProfileAsync('linshu', { purgeMemory: false })
    expect(delRes.deletedAgentId).toBe('linshu')
    expect(delRes.memoryPurged).toBe(false)
    expect(delRes.agentDirRemoved).toBe(false)
    expect(ap.getProfile('linshu')).toBeUndefined()

    // Orphan appears immediately in listOrphanAgents() and SSE snapshot
    const orphans = ap.listOrphanAgents()
    expect(orphans).toHaveLength(1)
    expect(orphans[0]).toMatchObject({
      agentId: 'linshu',
      displayName: '林树',
      accentColor: '#5B9BD5',
      bio: '雨夜读书伙伴',
      hasArchivedProfile: true,
      hasManagedSoul: true,
      hasMemoryDir: true,
      activeItemCount: 1,
    })
    expect(ap.getSnapshot().orphanAgents?.map(o => o.agentId)).toEqual(['linshu'])

    // Restore as partner — preserves SOUL.md, profile fields, and long-term memories!
    const restored = await ap.restoreOrphanAgent('linshu')
    expect(restored.restoredFromSnapshot).toBe(true)
    expect(restored.preservedSoul).toBe(true)
    expect(restored.profile.displayName).toBe('林树')
    expect(restored.profile.bio).toBe('雨夜读书伙伴')
    expect(restored.profile.homeGreeting).toBe('今晚也在听雨吗？')
    expect(restored.profile.accentColor).toBe('#5B9BD5')

    const soulRead = ap.readPersonaPromptExact('linshu')
    expect(soulRead?.content).toContain('温柔理性的夜间对话伙伴')

    const items = mem.listMemoryItems({ agentId: 'linshu', scope: 'agent' })
    expect(items.items.some(i => i.text.includes('浅烘手冲咖啡'))).toBe(true)

    // Shared public fact untouched & orphan list empty again
    const sharedItems = mem.listMemoryItems({ scope: 'shared' })
    expect(sharedItems.items.some(i => i.text.includes('在上海工作'))).toBe(true)
    expect(ap.listOrphanAgents()).toHaveLength(0)
    expect(existsSync(join(memoryRootDir, 'agents', 'linshu'))).toBe(true)
  })

  it('2. Purge memory on delete cleanly closes SQLite worker, removes memory + index + agent dir, and watcher never recreates it', async () => {
    const dshHome = makeTempDir('apsis-ux25b-purge-')
    const { ctx, memoryRootDir, externalIndexRootDir } = await mountTestRuntime(dshHome)
    const ap = ctx.apsisAgentProfile
    const mem = ctx.apsisMemory

    ap.createProfile({
      agentId: 'guzhou',
      displayName: '顾舟',
      initialPersonaContent: '# 顾舟\n临时测试角色。',
    })

    await mem.rememberActionItem({
      agentId: 'guzhou',
      category: 'experiences',
      text: '一起调试过一次 2K 渲染管线',
    })
    await mem.rememberActionItem({
      agentId: 'guzhou',
      category: 'shared_facts',
      text: '公共事实：项目名为 Apsis',
    })
    await mem.reconcileAgentIndex('guzhou', true, false)

    const memDir = join(memoryRootDir, 'agents', 'guzhou')
    const idxDir = join(externalIndexRootDir, 'guzhou')
    const agentDir = join(dshHome, 'agents', 'guzhou')
    expect(existsSync(memDir)).toBe(true)
    expect(existsSync(idxDir)).toBe(true)
    expect(existsSync(agentDir)).toBe(true)

    const delRes = await ap.deleteProfileAsync('guzhou', { purgeMemory: true })
    expect(delRes).toMatchObject({
      deletedAgentId: 'guzhou',
      memoryPurged: true,
      agentDirRemoved: true,
    })
    expect(delRes.memoryPurgeError).toBeUndefined()
    expect(delRes.agentDirPurgeError).toBeUndefined()

    expect(existsSync(memDir)).toBe(false)
    expect(existsSync(idxDir)).toBe(false)
    expect(existsSync(agentDir)).toBe(false)
    expect(ap.listOrphanAgents()).toHaveLength(0)

    // Wait beyond the 1500ms MemoryFileWatcher debounce window to verify deleted dirs are NEVER resurrected
    await new Promise(resolve => setTimeout(resolve, 1850))
    expect(existsSync(memDir)).toBe(false)
    expect(existsSync(idxDir)).toBe(false)
    expect(mem.listDiskAgentIds()).not.toContain('guzhou')

    // Shared facts must remain completely intact!
    const sharedItems = mem.listMemoryItems({ scope: 'shared' })
    expect(sharedItems.items.some(i => i.text.includes('项目名为 Apsis'))).toBe(true)
  })

  it('3. Discovers legacy orphan memory folders without .archived-profile.json, supports purgeOrphanAgent, and rejects active/default purge', async () => {
    const dshHome = makeTempDir('apsis-ux25b-legacy-')
    const { ctx, memoryRootDir } = await mountTestRuntime(dshHome)
    const ap = ctx.apsisAgentProfile

    // Manually plant a legacy orphan directory with items + journal but no profile or snapshot
    const legacyDir = join(memoryRootDir, 'agents', 'legacy-bot')
    mkdirSync(join(legacyDir, 'items'), { recursive: true })
    mkdirSync(join(legacyDir, 'journal'), { recursive: true })
    writeFileSync(
      join(legacyDir, 'items', 'facts_and_prefs.md'),
      '# Facts & Preferences\n- 用户喜欢深夜写代码 <!-- id:m_abcdef1234 | src:manual | since:2026-10-01 -->\n',
      'utf8',
    )
    writeFileSync(join(legacyDir, 'journal', '2026-10-01.md'), '# 2026-10-01\n日志片段\n', 'utf8')

    const orphans = ap.listOrphanAgents()
    expect(orphans).toHaveLength(1)
    expect(orphans[0]).toMatchObject({
      agentId: 'legacy-bot',
      displayName: 'legacy-bot',
      hasArchivedProfile: false,
      hasMemoryDir: true,
      activeItemCount: 1,
      journalCount: 1,
    })

    // Refuses purging default or active profiles
    await expect(ap.purgeOrphanAgent('default')).rejects.toMatchObject({ statusCode: 409 })
    ap.createProfile({ agentId: 'active-pal', displayName: '活跃伙伴' })
    await expect(ap.purgeOrphanAgent('active-pal')).rejects.toMatchObject({ statusCode: 409 })

    // Purges legacy orphan cleanly
    const purgeRes = await ap.purgeOrphanAgent('legacy-bot')
    expect(purgeRes.memoryDirRemoved).toBe(true)
    expect(existsSync(legacyDir)).toBe(false)
    expect(ap.listOrphanAgents()).toHaveLength(0)
  })

  it('4. Refuses purge with 403 when a symlink/junction escapes outside memory or agent dir, leaving external files and profiles.json untouched', async () => {
    const dshHome = makeTempDir('apsis-ux25b-symlink-')
    const outsideSecret = makeTempDir('apsis-ux25b-secret-')
    const secretFile = join(outsideSecret, 'do-not-delete.txt')
    writeFileSync(secretFile, 'precious-user-data', 'utf8')

    const { ctx, memoryRootDir } = await mountTestRuntime(dshHome)
    const ap = ctx.apsisAgentProfile

    ap.createProfile({
      agentId: 'trapped',
      displayName: '受保护测试',
      initialPersonaContent: '# SOUL',
    })
    const trappedMemDir = join(memoryRootDir, 'agents', 'trapped')
    mkdirSync(trappedMemDir, { recursive: true })
    const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir'
    symlinkSync(outsideSecret, join(trappedMemDir, 'linked-outside'), dirLinkType)

    await expect(ap.deleteProfileAsync('trapped', { purgeMemory: true })).rejects.toMatchObject({
      statusCode: 403,
    })

    // External secret file & active profile remain 100% intact (atomic pre-flight rejection)
    expect(existsSync(secretFile)).toBe(true)
    expect(readFileSync(secretFile, 'utf8')).toBe('precious-user-data')
    expect(ap.getProfile('trapped')?.displayName).toBe('受保护测试')

    // Also test symlink inside $DSH_HOME/agents/<id>/
    rmSync(join(trappedMemDir, 'linked-outside'), { recursive: true, force: true })
    symlinkSync(outsideSecret, join(dshHome, 'agents', 'trapped', 'linked-dir'), dirLinkType)
    await expect(ap.deleteProfileAsync('trapped', { purgeMemory: true })).rejects.toBeInstanceOf(
      AgentProfileError,
    )
    expect(existsSync(secretFile)).toBe(true)
    expect(ap.getProfile('trapped')?.displayName).toBe('受保护测试')
  })

  it('5. deleteSessionCascade({ preserveMemory: true }) deletes session lineage without wiping private memories or shared facts', async () => {
    const dshHome = makeTempDir('apsis-ux25b-preserve-session-')
    const { ctx } = await mountTestRuntime(dshHome)
    const ap = ctx.apsisAgentProfile
    const mem = ctx.apsisMemory

    ap.createProfile({ agentId: 'momo', displayName: '默默' })
    const sid = 'sess_preserve_01'
    mem.bindSessionToAgent(sid, 'momo')
    await mem.rememberItem({
      agentId: 'momo',
      sessionId: sid,
      turnNumber: 1,
      category: 'facts_and_prefs',
      text: '这段会话提炼出的长期偏好不应在保记忆删会话时丢失',
    })

    const delSessionRes = await mem.deleteSessionCascade(sid, {
      agentId: 'momo',
      forbidLive: true,
      preserveMemory: true,
    })
    expect(delSessionRes.deletedItemIds).toEqual([])
    expect(mem.getSnapshot().sessionAgents[sid]).toBeUndefined()

    const kept = mem.listMemoryItems({ agentId: 'momo', scope: 'agent' })
    expect(kept.items.some(i => i.text.includes('不应在保记忆删会话时丢失'))).toBe(true)
  })

  it('6. [Codex P0-01/P0-02/P1-04] expectedOwnerAgentId rejects unbound cold sessions, cross-partner descendants, and persists preserveMemory across retries', async () => {
    const dshHome = makeTempDir('apsis-ux25b-p0-')
    const { ctx, memoryRootDir } = await mountTestRuntime(dshHome)
    const ap = ctx.apsisAgentProfile
    const mem = ctx.apsisMemory

    ap.createProfile({ agentId: 'nova', displayName: '诺娃' })

    // P0-01: Unbound cold session MUST be rejected when `expectedOwnerAgentId: 'nova'` is enforced
    await expect(
      mem.deleteSessionCascade('cold_unbound_01', {
        agentId: 'nova',
        expectedOwnerAgentId: 'nova',
        disallowGroup: true,
        forbidLive: true,
        preserveMemory: true,
      }),
    ).rejects.toMatchObject({ statusCode: 409 })

    // P0-02: Session whose cascaded child belongs to another partner (`default`) MUST be rejected under lock
    const parentSid = 'sess_parent_nova'
    const childSid = 'sess_child_default'
    mem.bindSessionToAgent(parentSid, 'nova')
    mem.bindSessionToAgent(childSid, 'default')
    const lineagePath = join(memoryRootDir, '.session-lineage.json')
    const lineage = JSON.parse(readFileSync(lineagePath, 'utf8')) as {
      sessions: Record<string, Record<string, unknown>>
    }
    lineage.sessions[childSid] = {
      ...(lineage.sessions[childSid] ?? {}),
      agentId: 'default',
      parentSessionId: parentSid,
      updatedAt: Date.now(),
    }
    writeFileSync(lineagePath, JSON.stringify(lineage, null, 2), 'utf8')

    await expect(
      mem.deleteSessionCascade(parentSid, {
        agentId: 'nova',
        expectedOwnerAgentId: 'nova',
        disallowGroup: true,
        forbidLive: true,
        preserveMemory: true,
      }),
    ).rejects.toMatchObject({ statusCode: 409 })

    // P1-04: Interrupted pendingDelete with `preserveMemory: true` MUST inherit preserveMemory even if retried without the flag
    const retrySid = 'sess_retry_preserve'
    mem.bindSessionToAgent(retrySid, 'nova')
    await mem.rememberItem({
      agentId: 'nova',
      sessionId: retrySid,
      turnNumber: 1,
      category: 'facts_and_prefs',
      text: '重试继承保记忆语义不可丢失',
    })
    const lineageBeforeRetry = JSON.parse(readFileSync(lineagePath, 'utf8')) as {
      sessions: Record<string, Record<string, unknown>>
    }
    lineageBeforeRetry.sessions[retrySid] = {
      ...(lineageBeforeRetry.sessions[retrySid] ?? {}),
      agentId: 'nova',
      pendingDelete: {
        primaryAgentId: 'nova',
        affectedAgentIds: ['nova'],
        cascadedSessionIds: [retrySid],
        preserveMemory: true,
      },
      updatedAt: Date.now(),
    }
    writeFileSync(lineagePath, JSON.stringify(lineageBeforeRetry, null, 2), 'utf8')

    const retryRes = await mem.deleteSessionCascade(retrySid, { forbidLive: true })
    expect(retryRes.deletedItemIds).toEqual([])
    const afterRetryItems = mem.listMemoryItems({ agentId: 'nova', scope: 'agent' })
    expect(afterRetryItems.items.some(i => i.text.includes('重试继承保记忆语义不可丢失'))).toBe(true)
  })

  it('7. [Codex P1-01/P1-02/P1-08/P1-09/P2-01/P2-02] Mutex serializes purge vs restore, blocks root junctions, rejects 503 when memory unmounted, protects retained slug, and flags index-only orphans non-restorable', async () => {
    const dshHome = makeTempDir('apsis-ux25b-p1-')
    const { ctx, externalIndexRootDir } = await mountTestRuntime(dshHome)
    const ap = ctx.apsisAgentProfile

    ap.createProfile({ agentId: 'saki', displayName: '咲', initialPersonaContent: '# 咲\n海风' })

    // Preflight returns expectedUpdatedAt token before touching sessions
    const pre = ap.preflightDeleteProfile('saki', { purgeMemory: false })
    expect(pre.agentId).toBe('saki')
    expect(pre.expectedUpdatedAt).toBeTruthy()

    // Retain-memory delete writes `.archived-profile.json`
    await ap.deleteProfileAsync('saki', {
      purgeMemory: false,
      expectedUpdatedAt: pre.expectedUpdatedAt,
    })

    // P2-01: Creating a new profile with the retained slug is blocked with 409 APSIS_AGENT_ARCHIVED_CONFLICT
    expect(() =>
      ap.createProfile({ agentId: 'saki', displayName: '新咲' }),
    ).toThrow(AgentProfileError)
    try {
      ap.createProfile({ agentId: 'saki', displayName: '新咲' })
    } catch (err) {
      expect((err as AgentProfileError).code).toBe('APSIS_AGENT_ARCHIVED_CONFLICT')
      expect((err as AgentProfileError).statusCode).toBe(409)
    }

    // P1-01: Concurrent purgeOrphanAgent & restoreOrphanAgent are serialized via per-agentId mutex:
    // purge runs first, restore sees 404 (never leaves active profile with wiped directory!)
    const [purgeSettled, restoreSettled] = await Promise.allSettled([
      ap.purgeOrphanAgent('saki'),
      ap.restoreOrphanAgent('saki'),
    ])
    expect(purgeSettled.status).toBe('fulfilled')
    expect(restoreSettled.status).toBe('rejected')
    expect(ap.getProfile('saki')).toBeUndefined()

    // P2-02: Index-only leftover (SQLite dir only, no memory/SOUL/snapshot) has `restorable: false`
    const idxOnlyDir = join(externalIndexRootDir, 'index_only_ghost')
    mkdirSync(idxOnlyDir, { recursive: true })
    writeFileSync(join(idxOnlyDir, 'index.sqlite'), 'stub', 'utf8')
    const orphansWithGhost = ap.listOrphanAgents({ forceRefresh: true })
    const ghost = orphansWithGhost.find(o => o.agentId === 'index_only_ghost')
    expect(ghost).toBeDefined()
    expect(ghost!.restorable).toBe(false)

    // P1-09: Standalone agent-profile WITHOUT memory service refuses purgeOrphanAgent & purgeMemory delete with 503
    const soloHome = makeTempDir('apsis-ux25b-nomem-')
    const soloCtx = new Context()
    activeContexts.push(soloCtx)
    soloCtx.plugin(ApsisCoreInfra, { storageDir: join(soloHome, 'storages') })
    soloCtx.plugin(ApsisAgentProfile, { dshHomeDir: soloHome })
    await new Promise(r => setTimeout(r, 60))
    const soloAp = soloCtx.apsisAgentProfile
    soloAp.createProfile({ agentId: 'lone', displayName: '孤舟' })
    await expect(
      soloAp.deleteProfileAsync('lone', { purgeMemory: true }),
    ).rejects.toMatchObject({ statusCode: 503, code: 'APSIS_AGENT_SERVICE_UNAVAILABLE' })
    expect(soloAp.getProfile('lone')).toBeDefined()

    // Retain delete succeeds without memory service, then purgeOrphanAgent refuses with 503 and keeps agent dir
    await soloAp.deleteProfileAsync('lone', { purgeMemory: false })
    await expect(soloAp.purgeOrphanAgent('lone')).rejects.toMatchObject({
      statusCode: 503,
      code: 'APSIS_AGENT_SERVICE_UNAVAILABLE',
    })
    expect(existsSync(join(soloHome, 'agents', 'lone', '.archived-profile.json'))).toBe(true)

    // P1-02: Storage root junction (`$DSH_HOME/agents` replaced with junction) fails closed with 403
    const juncHome = makeTempDir('apsis-ux25b-rootjunc-')
    const outsideAgentsTarget = makeTempDir('apsis-ux25b-outside-root-')
    mkdirSync(join(outsideAgentsTarget, 'victim'), { recursive: true })
    writeFileSync(join(outsideAgentsTarget, 'victim', 'SOUL.md'), '# Outside', 'utf8')
    const juncCtx = new Context()
    activeContexts.push(juncCtx)
    juncCtx.plugin(ApsisCoreInfra, { storageDir: join(juncHome, 'storages') })
    juncCtx.plugin(ApsisAgentProfile, { dshHomeDir: juncHome })
    await new Promise(r => setTimeout(r, 60))
    const juncAp = juncCtx.apsisAgentProfile
    rmSync(join(juncHome, 'agents'), { recursive: true, force: true })
    symlinkSync(
      outsideAgentsTarget,
      join(juncHome, 'agents'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    expect(() => juncAp.store.assertAgentDirStrictlyContainedForPurge('victim')).toThrow(
      AgentProfileError,
    )
    expect(existsSync(join(outsideAgentsTarget, 'victim', 'SOUL.md'))).toBe(true)
  })
})
