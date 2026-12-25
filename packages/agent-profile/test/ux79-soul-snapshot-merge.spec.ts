import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  AgentProfileStore,
  MAX_MANAGED_PERSONA_VERSIONS,
  SOUL_MANUAL_EDIT_MERGE_WINDOW_MS,
} from '../src/store.js'

const tempDirs: string[] = []
const realDateNow = Date.now.bind(Date)
let clockOffsetMs = 0

function makeStore(prefix: string): { store: AgentProfileStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(root)
  const store = new AgentProfileStore({
    dshHomeDir: join(root, 'dsh'),
    userHomeDir: join(root, 'home'),
  })
  return { store, root }
}

function installClock(): void {
  if (!vi.isMockFunction(Date.now)) {
    vi.spyOn(Date, 'now').mockImplementation(() => realDateNow() + clockOffsetMs)
  }
}

function advance(ms: number): void {
  clockOffsetMs += ms
}

function historyMdFiles(store: AgentProfileStore, agentId: string): string[] {
  return readdirSync(store.soulHistoryDirFor(agentId)).filter(f => f.endsWith('.md'))
}

afterEach(() => {
  if (vi.isMockFunction(Date.now)) vi.mocked(Date.now).mockRestore()
  clockOffsetMs = 0
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('UX-7.9 · SOUL.md 3-minute same-source manual_edit snapshot merge', () => {
  it('exports a 180s merge window', () => {
    expect(SOUL_MANUAL_EDIT_MERGE_WINDOW_MS).toBe(180_000)
  })

  it('merges consecutive manual_edit autosaves within 3 minutes and keeps the pre-edit baseline restorable', () => {
    installClock()
    const { store } = makeStore('apsis-ux79-merge-')
    store.createProfile({ agentId: 'lyra', displayName: 'Lyra', initialPersonaContent: '# Baseline' })

    // Autosave burst: 30 writes, 1.5s apart (45s total) -> exactly ONE snapshot (the pre-edit baseline)
    for (let i = 1; i <= 30; i += 1) {
      advance(1_500)
      store.writeManagedPersona('lyra', `# Draft ${String(i)}`)
    }
    const versions = store.listManagedPersonaVersions('lyra')
    expect(versions).toHaveLength(1)
    expect(versions[0]!.reason).toBe('manual_edit')
    expect(store.getManagedPersonaVersion('lyra', versions[0]!.versionId).content).toBe('# Baseline')
    expect(historyMdFiles(store, 'lyra')).toHaveLength(1)
    expect(store.readPersonaPrompt('lyra').content).toBe('# Draft 30')

    // Rolling back restores the state from BEFORE the editing burst started
    const rb = store.rollbackManagedPersonaVersion('lyra', versions[0]!.versionId)
    expect(rb.persona.content).toBe('# Baseline')
    // The burst's final draft is preserved as the undo snapshot
    const afterRb = store.listManagedPersonaVersions('lyra')
    expect(afterRb[0]!.reason).toBe('rollback_before')
    expect(store.getManagedPersonaVersion('lyra', afterRb[0]!.versionId).content).toBe('# Draft 30')
  })

  it('anchors the window at the newest snapshot: a burst longer than 3 minutes yields one snapshot per window', () => {
    installClock()
    const { store } = makeStore('apsis-ux79-window-')
    store.createProfile({ agentId: 'lyra', displayName: 'Lyra', initialPersonaContent: '# V0' })

    store.writeManagedPersona('lyra', '# V1') // snapshot of V0 (window opens)
    advance(SOUL_MANUAL_EDIT_MERGE_WINDOW_MS - 1_000)
    store.writeManagedPersona('lyra', '# V2') // merged (still inside the window)
    expect(store.listManagedPersonaVersions('lyra')).toHaveLength(1)

    advance(2_000) // window from the V0 snapshot has now expired
    store.writeManagedPersona('lyra', '# V3') // new snapshot of V2
    const versions = store.listManagedPersonaVersions('lyra')
    expect(versions).toHaveLength(2)
    expect(store.getManagedPersonaVersion('lyra', versions[0]!.versionId).content).toBe('# V2')
    expect(store.getManagedPersonaVersion('lyra', versions[1]!.versionId).content).toBe('# V0')
  })

  it('creates a new snapshot once more than 3 minutes have passed since the last manual_edit snapshot', () => {
    installClock()
    const { store } = makeStore('apsis-ux79-expired-')
    store.createProfile({ agentId: 'lyra', displayName: 'Lyra', initialPersonaContent: '# A' })

    store.writeManagedPersona('lyra', '# B')
    advance(SOUL_MANUAL_EDIT_MERGE_WINDOW_MS + 1)
    store.writeManagedPersona('lyra', '# C')
    const versions = store.listManagedPersonaVersions('lyra')
    expect(versions.map(v => store.getManagedPersonaVersion('lyra', v.versionId).content)).toEqual([
      '# B',
      '# A',
    ])
  })

  it('never merges into a different-source head (rollback_before / unlink_copy) or across a source switch', () => {
    installClock()
    const { store, root } = makeStore('apsis-ux79-cross-source-')
    store.createProfile({ agentId: 'lyra', displayName: 'Lyra', initialPersonaContent: '# R0' })

    store.writeManagedPersona('lyra', '# R1') // manual_edit snapshot of R0
    const [first] = store.listManagedPersonaVersions('lyra')
    advance(1_000)
    store.rollbackManagedPersonaVersion('lyra', first!.versionId) // rollback_before snapshot of R1
    advance(1_000)
    store.writeManagedPersona('lyra', '# R2') // head is rollback_before -> new manual_edit snapshot of R0
    let versions = store.listManagedPersonaVersions('lyra')
    expect(versions.map(v => v.reason)).toEqual(['manual_edit', 'rollback_before', 'manual_edit'])
    expect(store.getManagedPersonaVersion('lyra', versions[0]!.versionId).content).toBe('# R0')

    // unlink_copy head is a different source as well
    const extMd = join(root, 'external.md')
    writeFileSync(extMd, '# External body', 'utf8')
    store.linkExternalPersona('lyra', extMd)
    advance(1_000)
    store.unlinkExternalPersona('lyra', true) // unlink_copy snapshot of R2
    advance(1_000)
    store.writeManagedPersona('lyra', '# R3') // head is unlink_copy -> new manual_edit snapshot
    versions = store.listManagedPersonaVersions('lyra')
    expect(versions[0]!.reason).toBe('manual_edit')
    expect(versions[1]!.reason).toBe('unlink_copy')
    expect(store.getManagedPersonaVersion('lyra', versions[0]!.versionId).content).toBe(
      '# External body',
    )

    // external -> managed switch inside an open manual_edit window still snapshots the stale local SOUL.md
    store.linkExternalPersona('lyra', extMd)
    advance(1_000)
    const beforeSwitch = store.listManagedPersonaVersions('lyra').length
    store.writeManagedPersona('lyra', '# R4 after switch')
    expect(store.listManagedPersonaVersions('lyra')).toHaveLength(beforeSwitch + 1)
  })

  it('windows are tracked per partner (no cross-agent merge)', () => {
    installClock()
    const { store } = makeStore('apsis-ux79-per-agent-')
    store.createProfile({ agentId: 'alpha', displayName: 'Alpha', initialPersonaContent: '# A0' })
    store.createProfile({ agentId: 'beta', displayName: 'Beta', initialPersonaContent: '# B0' })

    store.writeManagedPersona('alpha', '# A1')
    advance(500)
    store.writeManagedPersona('beta', '# B1')
    expect(store.listManagedPersonaVersions('alpha')).toHaveLength(1)
    expect(store.listManagedPersonaVersions('beta')).toHaveLength(1)
  })

  it('autosave bursts never flush the 20-entry history cap', () => {
    installClock()
    const { store } = makeStore('apsis-ux79-cap-')
    store.createProfile({ agentId: 'lyra', displayName: 'Lyra', initialPersonaContent: '# Seed 0' })
    for (let i = 1; i <= MAX_MANAGED_PERSONA_VERSIONS - 1; i += 1) {
      advance(SOUL_MANUAL_EDIT_MERGE_WINDOW_MS + 1_000)
      store.writeManagedPersona('lyra', `# Seed ${String(i)}`)
    }
    const baseline = store.listManagedPersonaVersions('lyra').map(v => v.versionId)
    expect(baseline).toHaveLength(MAX_MANAGED_PERSONA_VERSIONS - 1)

    advance(SOUL_MANUAL_EDIT_MERGE_WINDOW_MS + 1_000)
    for (let i = 0; i < 100; i += 1) {
      advance(1_000)
      store.writeManagedPersona('lyra', `# Autosave ${String(i)}`)
    }
    const after = store.listManagedPersonaVersions('lyra')
    expect(after).toHaveLength(MAX_MANAGED_PERSONA_VERSIONS)
    expect(after.slice(1).map(v => v.versionId)).toEqual(baseline)
    expect(store.getManagedPersonaVersion('lyra', after[0]!.versionId).content).toBe(
      `# Seed ${String(MAX_MANAGED_PERSONA_VERSIONS - 1)}`,
    )
  })

  it('falls back to a fresh snapshot when the window-start snapshot file is missing on disk', () => {
    installClock()
    const { store } = makeStore('apsis-ux79-missing-')
    store.createProfile({ agentId: 'lyra', displayName: 'Lyra', initialPersonaContent: '# M0' })
    store.writeManagedPersona('lyra', '# M1')
    const [head] = store.listManagedPersonaVersions('lyra')
    rmSync(join(store.soulHistoryDirFor('lyra'), `${head!.versionId}.md`), { force: true })

    advance(1_000)
    store.writeManagedPersona('lyra', '# M2')
    const versions = store.listManagedPersonaVersions('lyra')
    expect(versions).toHaveLength(2)
    expect(store.getManagedPersonaVersion('lyra', versions[0]!.versionId).content).toBe('# M1')
  })

  it('P1-02: breaks merge window across out-of-band growth writes so growth-mutated content is never lost', () => {
    installClock()
    const { store } = makeStore('apsis-ux79-growth-break-')
    store.createProfile({ agentId: 'lyra', displayName: 'Lyra', initialPersonaContent: '# A' })

    // 1. Manual edit A -> B opens merge window with snapshot of A
    store.writeManagedPersona('lyra', '# B')
    expect(store.listManagedPersonaVersions('lyra')).toHaveLength(1)

    // 2. Out-of-band growth write changes SOUL.md from B -> G directly on disk
    advance(10_000)
    writeFileSync(store.managedSoulPathFor('lyra'), '# G (growth appended)\n', 'utf8')

    // 3. Subsequent manual edit G -> C within 3 minutes MUST NOT merge; must snapshot G!
    advance(10_000)
    store.writeManagedPersona('lyra', '# C')
    const versions = store.listManagedPersonaVersions('lyra')
    expect(versions).toHaveLength(2)
    expect(store.getManagedPersonaVersion('lyra', versions[0]!.versionId).content).toBe(
      '# G (growth appended)\n',
    )
    expect(store.getManagedPersonaVersion('lyra', versions[1]!.versionId).content).toBe('# A')
  })

  it('P1-02: breaks merge window after retained delete + restoreArchivedPartner', () => {
    installClock()
    const { store } = makeStore('apsis-ux79-restore-break-')
    store.createProfile({ agentId: 'nova', displayName: 'Nova', initialPersonaContent: '# N0' })

    store.writeManagedPersona('nova', '# N1')
    expect(store.listManagedPersonaVersions('nova')).toHaveLength(1)

    // Delete retaining memory & restore within 3 minutes
    advance(5_000)
    store.deleteProfile('nova')
    advance(5_000)
    store.restoreOrphanProfile('nova')

    // First manual edit after restore MUST snapshot N1 rather than merging into pre-delete burst
    advance(5_000)
    store.writeManagedPersona('nova', '# N2 after restore')
    const versions = store.listManagedPersonaVersions('nova')
    expect(versions).toHaveLength(2)
    expect(store.getManagedPersonaVersion('nova', versions[0]!.versionId).content).toBe('# N1')
  })

  it('P1-03: writeManagedPersona and readPersonaForEditor preserve >64 KiB managed SOUL.md without silent truncation while readPersonaPrompt stays bounded', () => {
    installClock()
    const { store } = makeStore('apsis-ux79-64k-')
    store.createProfile({ agentId: 'lyra', displayName: 'Lyra', initialPersonaContent: '# Seed' })

    const largeBody = `# Large SOUL\n${'x'.repeat(66_000)}\nEND_MARKER_SAFE`
    const writeRes = store.writeManagedPersona('lyra', largeBody)
    expect(writeRes.content).toBe(largeBody)
    expect(writeRes.status.warning).toMatch(/64 KiB/)

    const editorRead = store.readPersonaForEditor('lyra')
    expect(editorRead.content).toBe(largeBody)
    expect(editorRead.content).toContain('END_MARKER_SAFE')

    const promptRead = store.readPersonaPrompt('lyra')
    expect(Buffer.byteLength(promptRead.content, 'utf8')).toBeLessThanOrEqual(64 * 1024)
    expect(promptRead.status.warning).toMatch(/64 KiB/)
  })

  it('R2-P1-08: linkExternalPersona + unlinkExternalPersona(copyCachedToManaged=false) closes prior merge window so B is snapshotted', () => {
    installClock()
    const { store, root } = makeStore('apsis-ux79-unlink-nocopy-')
    const extMd = join(root, 'ext.md')
    writeFileSync(extMd, '# External Body', 'utf8')

    store.createProfile({ agentId: 'lyra', displayName: 'Lyra', initialPersonaContent: '# A' })
    store.writeManagedPersona('lyra', '# B')
    expect(store.listManagedPersonaVersions('lyra')).toHaveLength(1)

    advance(10_000)
    store.linkExternalPersona('lyra', extMd)
    advance(10_000)
    store.unlinkExternalPersona('lyra', false)
    advance(10_000)
    store.writeManagedPersona('lyra', '# C')

    const versions = store.listManagedPersonaVersions('lyra')
    expect(versions).toHaveLength(2)
    expect(store.getManagedPersonaVersion('lyra', versions[0]!.versionId).content).toBe('# B')
    expect(store.getManagedPersonaVersion('lyra', versions[1]!.versionId).content).toBe('# A')
  })

  it('R2-P1-05 & R3-P1-06: status.contentSha256 distinguishes equal-length edits, and expectedBaseSha256 enforces strict CAS against stale writes and external switches', () => {
    installClock()
    const { store, root } = makeStore('apsis-ux79-sha-conflict-')
    store.createProfile({ agentId: 'lyra', displayName: 'Lyra', initialPersonaContent: '# A000' })
    const initialSha = store.readPersonaForEditor('lyra').status.contentSha256
    expect(initialSha).toMatch(/^[a-f0-9]{64}$/)

    const resB = store.writeManagedPersona('lyra', '# B000', { expectedBaseSha256: initialSha })
    expect(resB.status.contentSha256).not.toBe(initialSha)
    expect(store.listManagedPersonaVersions('lyra')).toHaveLength(1)

    // Second concurrent editor starting from stale initialSha MUST be rejected with 409 conflict without clobbering B!
    advance(5_000)
    expect(() =>
      store.writeManagedPersona('lyra', '# C000', { expectedBaseSha256: initialSha }),
    ).toThrow(/APSIS_AGENT_CONFLICT|conflict/i)
    expect(store.readPersonaForEditor('lyra').content).toBe('# B000')
    expect(store.listManagedPersonaVersions('lyra')).toHaveLength(1)

    // External source switch MUST reject managed write carrying old matching disk SHA without unlinking external source!
    const extMd = join(root, 'linked.md')
    writeFileSync(extMd, '# External', 'utf8')
    const shaB = resB.status.contentSha256!
    store.linkExternalPersona('lyra', extMd)
    expect(() =>
      store.writeManagedPersona('lyra', '# D000', { expectedBaseSha256: shaB }),
    ).toThrow(/external|conflict/i)
    expect(store.getProfile('lyra')?.personaSource.kind).toBe('external')
  })

  it('R3-P2-04: switching personaSource via updateProfile closes prior manual_edit merge window', () => {
    installClock()
    const { store, root } = makeStore('apsis-ux79-update-source-')
    const extMd = join(root, 'ext-via-update.md')
    writeFileSync(extMd, '# Ext', 'utf8')

    store.createProfile({ agentId: 'lyra', displayName: 'Lyra', initialPersonaContent: '# A' })
    store.writeManagedPersona('lyra', '# B')
    expect(store.listManagedPersonaVersions('lyra')).toHaveLength(1)

    advance(10_000)
    store.updateProfile('lyra', { personaSource: { kind: 'external', filePath: extMd } })
    advance(10_000)
    store.updateProfile('lyra', { personaSource: { kind: 'managed', relPath: 'SOUL.md' } })
    advance(10_000)
    store.writeManagedPersona('lyra', '# C')

    const versions = store.listManagedPersonaVersions('lyra')
    expect(versions).toHaveLength(2)
    expect(store.getManagedPersonaVersion('lyra', versions[0]!.versionId).content).toBe('# B')
    expect(store.getManagedPersonaVersion('lyra', versions[1]!.versionId).content).toBe('# A')
  })

  it('R4-P2-02 & R4-P2-03: UTF-8 BOM SOUL.md hashes consistently across prompt/editor/CAS, and empty expectedBaseSha256 is rejected with 400', () => {
    installClock()
    const { store } = makeStore('apsis-ux79-bom-cas-')
    store.createProfile({ agentId: 'lyra', displayName: 'Lyra', initialPersonaContent: '# Initial' })
    const soulPath = store.resolvePersonaTargetFilePath('lyra')
    writeFileSync(soulPath, '\uFEFF# BOM Content\r\nLine 2', 'utf8')

    // Prime bounded prompt cache FIRST, then read for editor and write with CAS -> MUST NOT false-409!
    const promptRead = store.readPersonaPrompt('lyra')
    const editorRead = store.readPersonaForEditor('lyra')
    expect(promptRead.status.contentSha256).toBe(editorRead.status.contentSha256)
    const updated = store.writeManagedPersona('lyra', '# Updated After BOM', {
      expectedBaseSha256: editorRead.status.contentSha256!,
    })
    expect(updated.content).toBe('# Updated After BOM')

    // R4-P2-03: Empty string expectedBaseSha256 MUST NOT bypass CAS!
    expect(() =>
      store.writeManagedPersona('lyra', '# Bypass attempt', { expectedBaseSha256: '' }),
    ).toThrow(/expectedBaseSha256|BAD_REQUEST/i)
  })
})
