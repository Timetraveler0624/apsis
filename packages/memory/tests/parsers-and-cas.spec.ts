import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CasConflictError,
  CasFileStore,
  computeJournalDate,
  createMemoryTopology,
  isSyncConflictFilename,
  MemoryFileWatcher,
  normalizeUntaggedBullets,
  parseAtomicDocument,
  parseDerivedPage,
  parseJournalDocument,
  reconcileDerivedPageManualEdit,
  serializeAtomicDocument,
  serializeDerivedPage,
  serializeJournalDocument,
  stripJournalParagraphsBySession,
} from '../src/index.js'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

describe('Plaintext Contracts: Canonical Idempotent Parsers, Code-Fence/Heading Safety & Crash-Guarded CAS', () => {
  const tempDirs: string[] = []
  const makeTempDir = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'apsis-mem-parser-'))
    tempDirs.push(d)
    return d
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('guarantees canonical round-trip idempotence, 10-hex IDs, fenced codeblock immunity, and unknown metadata preservation (P1-6, P1-7)', () => {
    const sample = [
      '# Facts & Preferences',
      '',
      '> User-editable plain Markdown ledger.',
      '',
      '- 团子习惯凌晨一两点还在改东西。 <!-- id:m_8f3a2c01ab src:s_42#t8-12,s_51#t3 proof:3 since:2026-11-16 tier:0 -->',
      '- 主力开发环境 Node 已升级至 v24.21.0。 <!-- id:m_91b04ef201 src:s_55#t2 since:2026-11-18 supersedes:m_10c4a1 -->',
      '- [已失效] 本机 Node 版本为 v24.7.0。 <!-- id:m_10c4a1 src:s_12#t4 since:2026-11-15 invalid_at:2026-11-18 -->',
      '',
      '```markdown',
      '- 这行在代码块里，绝不能被识别成 untagged_bullet 或注入 id',
      '```',
      '',
    ].join('\n')

    const parsed = parseAtomicDocument(sample)
    expect(serializeAtomicDocument(parsed)).toBe(sample)

    // Unknown metadata key `tier:0` preserved round-trip!
    const firstAtomic = parsed.nodes.find(n => n.kind === 'atomic')
    expect(firstAtomic?.kind === 'atomic' && firstAtomic.item.extraMeta).toEqual({ tier: '0' })

    // Hand-written freeform bullet outside code fence gets 10-hex ID; code-fence bullet stays untouched!
    const withManual = `${sample}- 偏爱干净克制、留有呼吸感的界面设计\n`
    const norm1 = normalizeUntaggedBullets(parseAtomicDocument(withManual), {
      defaultDate: '2026-11-18',
    })
    expect(norm1.newlyTaggedItems).toHaveLength(1)
    expect(norm1.newlyTaggedItems[0]?.src).toEqual(['manual'])
    expect(norm1.newlyTaggedItems[0]?.id).toMatch(/^m_[0-9a-f]{10}$/)

    const serializedAfterNorm = serializeAtomicDocument(norm1.doc)
    expect(serializedAfterNorm).toContain('```markdown\n- 这行在代码块里，绝不能被识别成 untagged_bullet 或注入 id\n```')

    const norm2 = normalizeUntaggedBullets(parseAtomicDocument(serializedAfterNorm), {
      defaultDate: '2026-11-19',
    })
    expect(norm2.newlyTaggedItems).toHaveLength(0)
    expect(serializeAtomicDocument(norm2.doc)).toBe(serializedAfterNorm)

    // Partial metadata comment (`<!-- id:m_... -->` missing `src`/`since`) keeps original ID without double-commenting!
    const partialDoc = parseAtomicDocument('- 偏爱纯白英短猫 <!-- id:m_keepid0001 -->\n')
    expect(serializeAtomicDocument(partialDoc)).toBe('- 偏爱纯白英短猫 <!-- id:m_keepid0001 -->\n')
    const normPartial = normalizeUntaggedBullets(partialDoc, { defaultDate: '2026-11-18' })
    expect(normPartial.newlyTaggedItems).toHaveLength(1)
    expect(normPartial.newlyTaggedItems[0]?.id).toBe('m_keepid0001')
    expect(serializeAtomicDocument(normPartial.doc)).toBe(
      '- 偏爱纯白英短猫 <!-- id:m_keepid0001 src:manual since:2026-11-18 -->\n',
    )
  })

  it('splits headings glued directly above paragraphs in journals so session-src deletion never misses (P1-7, P2)', () => {
    const journalMd = [
      '# 2026-11-18',
      '紧贴标题下方无空行的对话段落也必须准确识别来源。 <!-- src:s_99#t1-3 -->',
      '',
      '凌晨两点一起完成了桌面壳收官。 <!-- src:s_10#t1-6 -->',
      '',
      '跨两场会话合写的回顾段落。 <!-- src:s_99#t5,s_10#t8 -->',
      '',
    ].join('\n')

    const doc = parseJournalDocument(journalMd)
    expect(serializeJournalDocument(doc)).toBe(journalMd)

    const stripped = stripJournalParagraphsBySession(doc, 's_99')
    expect(stripped.removedCount).toBe(1)
    expect(stripped.dirtyMixedCount).toBe(1)

    const resultText = serializeJournalDocument(stripped.doc)
    expect(resultText).not.toContain('s_99')
    expect(resultText).toContain('<!-- src:s_10#t1-6 -->')
    expect(resultText).toContain('<!-- src:s_10#t8 -->')
  })

  it('protects code fences, unclosed pinned tags, glued headings, pinned re-edits, and deleted derived blocks (P1-7, P2)', () => {
    const baselineMd = [
      '# Self Cognition',
      '紧贴标题无空行的派生段落。 <!-- derived_from: m_11aa22 -->',
      '',
      '```ts',
      'const a = 1',
      '',
      'const b = 2',
      '```',
      '',
      '准备被用户手动删掉的派生段。 <!-- derived_from: m_delete_me -->',
      '',
    ].join('\n')

    expect(serializeDerivedPage(parseDerivedPage(baselineMd))).toBe(baselineMd)

    // 1. User edits glued derived paragraph, deletes the last derived block, and leaves an unclosed `<!-- pinned -->`
    const userEditedMd = [
      '# Self Cognition',
      '用户手改后的紧贴标题段落。 <!-- derived_from: m_11aa22 -->',
      '',
      '```ts',
      'const a = 1',
      '',
      'const b = 2',
      '```',
      '',
      '<!-- pinned -->',
      '忘记写闭合标签的段落',
      '',
      '后面的普通文字不应被吞并成超长单条',
      '',
    ].join('\n')

    const rec1 = reconcileDerivedPageManualEdit(baselineMd, userEditedMd, '2026-11-18')
    expect(rec1.promotedCount).toBe(2) // edited glued block + trailing new freeform block
    expect(rec1.malformedPinnedCount).toBe(1)
    expect(rec1.deletedDerivedKeys).toEqual(['m_delete_me'])

    const saved1 = serializeDerivedPage(rec1.protectedDocument)
    // Code block with internal blank line stays 100% intact!
    expect(saved1).toContain('```ts\nconst a = 1\n\nconst b = 2\n```')
    // Promoted block carries linked `<!-- pinned id:m_... -->`
    expect(saved1).toMatch(/<!-- pinned id:m_[0-9a-f]{10} -->\n用户手改后的紧贴标题段落。\n<!-- \/pinned -->/)

    // 2. User re-edits that already-pinned block -> linked item ID updates in-place!
    const reEditedMd = saved1.replace('用户手改后的紧贴标题段落。', '第二次微调后的锁定段落。')
    const rec2 = reconcileDerivedPageManualEdit(saved1, reEditedMd, '2026-11-19')
    expect(rec2.updatedPinnedCount).toBe(1)
    expect(rec2.extractedManualItems[0]?.id).toBe(rec1.extractedManualItems[0]?.id)
    expect(rec2.extractedManualItems[0]?.text).toBe('第二次微调后的锁定段落。')

    // 3. R-P1-2: Multi-line bullet list in derived page splits into separate atomic items instead of `a - b`!
    const withBulletListMd = `${saved1}\n- 偏爱黑白灰低饱和度\n- 拒绝花哨冗余边框\n`
    const rec3 = reconcileDerivedPageManualEdit(saved1, withBulletListMd, '2026-11-19')
    expect(rec3.extractedManualItems.map(i => i.text)).toEqual([
      '偏爱黑白灰低饱和度',
      '拒绝花哨冗余边框',
    ])
  })

  it('strips UTF-8 BOM on read and contains watcher handler rejections without crashing host process (P0-1, P2)', async () => {
    const root = makeTempDir()
    const memDir = join(root, 'memory')
    const idxDir = join(root, 'cache-idx')
    const cas = new CasFileStore()

    const topology = createMemoryTopology(
      { memoryRootDir: memDir, externalIndexRootDir: idxDir },
      (p, c) => cas.write(p, c, null),
    )
    const paths = topology.ensureAgentScaffold('liora')

    // Notepad UTF-8 BOM (`\uFEFF`) on first line must be stripped so first bullet parses as atomic/bullet, never raw!
    writeFileSync(paths.itemFiles.facts_and_prefs, '\uFEFF- 记事本保存的首行带 BOM 条目\n', 'utf8')
    const readBom = cas.read(paths.itemFiles.facts_and_prefs)
    expect(readBom.content.startsWith('\uFEFF')).toBe(false)
    expect(parseAtomicDocument(readBom.content).nodes[0]?.kind).toBe('untagged_bullet')

    // Verify 04:00 rollover & CAS conflict
    expect(computeJournalDate(Date.parse('2026-11-18T02:30:00+08:00'), 4, 'Asia/Shanghai')).toBe('2026-11-17')
    const initialCore = cas.read(paths.coreFile)
    writeFileSync(paths.coreFile, '# Externally edited\n', 'utf8')
    expect(() => cas.write(paths.coreFile, '# Stale write\n', initialCore.sha256)).toThrow(CasConflictError)
    expect(isSyncConflictFilename('CORE (1).md')).toBe(true)

    // P0-1: Simulate DSH `installFailLoud` listening for unhandledRejection; throwing async watcher handler MUST be caught!
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    const capturedErrors: string[] = []
    const watcher = new MemoryFileWatcher({
      watchDirs: [paths.agentDir],
      cas,
      debounceMs: 60,
      onError(where, err) {
        capturedErrors.push(`${where}:${err instanceof Error ? err.message : String(err)}`)
      },
      async onExternalChange() {
        throw new Error('Simulated worker RPC failure during external edit')
      },
    })
    watcher.start()

    try {
      writeFileSync(paths.worldviewFile, '# Trigger external watcher rejection\n', 'utf8')
      await sleep(200)
      expect(unhandled).toHaveLength(0)
      expect(capturedErrors.some(e => e.includes('Simulated worker RPC failure'))).toBe(true)
    } finally {
      watcher.dispose()
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
