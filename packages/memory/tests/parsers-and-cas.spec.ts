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

describe('Plaintext Contracts: Round-Trip Idempotent Parsers & Human-Priority Diff', () => {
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

  it('guarantees strict character-level parse <-> serialize idempotence for atomic items & normalizes freehand bullets', () => {
    const sample = [
      '# Facts & Preferences',
      '',
      '> User-editable plain Markdown ledger.',
      '',
      '- 团子习惯凌晨一两点还在改东西。 <!-- id:m_8f3a2c src:s_42#t8-12,s_51#t3 proof:3 since:2026-11-16 -->',
      '- 主力开发环境 Node 已升级至 v24.21.0。 <!-- id:m_91b04e src:s_55#t2 since:2026-11-18 supersedes:m_10c4a1 -->',
      '- [已失效] 本机 Node 版本为 v24.7.0。 <!-- id:m_10c4a1 src:s_12#t4 since:2026-11-15 invalid_at:2026-11-18 -->',
      '',
    ].join('\n')

    const parsed = parseAtomicDocument(sample)
    expect(serializeAtomicDocument(parsed)).toBe(sample)

    // Hand-written freeform bullet without HTML comment gets stable ID + `src:manual`
    const withManual = `${sample}- 偏爱干净克制、留有呼吸感的界面设计\n`
    const norm1 = normalizeUntaggedBullets(parseAtomicDocument(withManual), {
      defaultDate: '2026-11-18',
    })
    expect(norm1.newlyTaggedItems).toHaveLength(1)
    expect(norm1.newlyTaggedItems[0]?.src).toEqual(['manual'])
    expect(norm1.newlyTaggedItems[0]?.id).toMatch(/^m_[0-9a-f]{6}$/)

    const serializedAfterNorm = serializeAtomicDocument(norm1.doc)
    // Second pass is 100% idempotent with 0 newly tagged items
    const norm2 = normalizeUntaggedBullets(parseAtomicDocument(serializedAfterNorm), {
      defaultDate: '2026-11-19',
    })
    expect(norm2.newlyTaggedItems).toHaveLength(0)
    expect(serializeAtomicDocument(norm2.doc)).toBe(serializedAfterNorm)
  })

  it('parses paragraph-level journal `src` tags idempotently and strips single-session paragraphs cleanly', () => {
    const journalMd = [
      '# 2026-11-18',
      '',
      '凌晨两点一起完成了桌面壳收官。 <!-- src:s_10#t1-6 -->',
      '',
      '独自整理了雨后光影的构图笔记。 <!-- src:solo -->',
      '',
      '下午探讨了某次临时分支测试。\n<!-- src:s_99#t2-4 -->',
      '',
    ].join('\n')

    const doc = parseJournalDocument(journalMd)
    expect(serializeJournalDocument(doc)).toBe(journalMd)

    const stripped = stripJournalParagraphsBySession(doc, 's_99')
    expect(stripped.removedCount).toBe(1)
    const resultText = serializeJournalDocument(stripped.doc)
    expect(resultText).toContain('<!-- src:s_10#t1-6 -->')
    expect(resultText).toContain('<!-- src:solo -->')
    expect(resultText).not.toContain('s_99')
  })

  it('preserves explicit `pinned` blocks and auto-promotes user-edited `derived_from` paragraphs via baseline diff', () => {
    const baselineMd = [
      '# Self Cognition',
      '',
      '<!-- pinned -->',
      '我的名字叫洛洛（Liora），喜欢干净留白的设计。',
      '<!-- /pinned -->',
      '',
      '最近主要使用深色高对比度终端主题。 <!-- derived_from: m_11aa22,m_33bb44 -->',
      '',
      '写代码前习惯先核查上游源码。 <!-- derived_from: m_55cc66 -->',
      '',
    ].join('\n')

    expect(serializeDerivedPage(parseDerivedPage(baselineMd))).toBe(baselineMd)

    // User directly edits the middle paragraph in VS Code WITHOUT adding `<!-- pinned -->`
    const userEditedMd = baselineMd.replace(
      '最近主要使用深色高对比度终端主题。',
      '最近偏爱温润静奢的暖米灰与暗金点缀配色。',
    )

    const reconciled = reconcileDerivedPageManualEdit(baselineMd, userEditedMd, '2026-11-18')
    expect(reconciled.promotedCount).toBe(1)
    expect(reconciled.extractedManualItems).toHaveLength(1)
    expect(reconciled.extractedManualItems[0]?.src).toEqual(['manual'])
    expect(reconciled.extractedManualItems[0]?.text).toContain('温润静奢')

    const protectedText = serializeDerivedPage(reconciled.protectedDocument)
    expect(protectedText).toContain(
      '<!-- pinned -->\n最近偏爱温润静奢的暖米灰与暗金点缀配色。\n<!-- /pinned -->',
    )
    // Untouched derived paragraph remains `derived_from`
    expect(protectedText).toContain('写代码前习惯先核查上游源码。 <!-- derived_from: m_55cc66 -->')
  })

  it('enforces CAS write conflict fencing, ignores self-write watcher bounces, and isolates sync conflicts', async () => {
    const root = makeTempDir()
    const memDir = join(root, 'memory')
    const idxDir = join(root, 'cache-idx')
    const cas = new CasFileStore()

    const topology = createMemoryTopology(
      { memoryRootDir: memDir, externalIndexRootDir: idxDir },
      (p, c) => cas.write(p, c),
    )
    const paths = topology.ensureAgentScaffold('liora')

    // Verify 04:00 daily rollover calculation in explicit UTC+8 timezone
    // 2026-11-18 02:30+08:00 -> logical date 2026-11-17
    const lateNightTs = Date.parse('2026-11-18T02:30:00+08:00')
    expect(computeJournalDate(lateNightTs, 4, 'Asia/Shanghai')).toBe('2026-11-17')
    // 2026-11-18 05:30+08:00 -> logical date 2026-11-18
    const earlyMorningTs = Date.parse('2026-11-18T05:30:00+08:00')
    expect(computeJournalDate(earlyMorningTs, 4, 'Asia/Shanghai')).toBe('2026-11-18')

    // Verify CAS conflict throws when disk hash diverges
    const initialRead = cas.read(paths.coreFile)
    writeFileSync(paths.coreFile, '# Externally edited in VS Code\n', 'utf8')
    expect(() => cas.write(paths.coreFile, '# Stale background Dreaming write\n', initialRead.sha256)).toThrow(
      CasConflictError,
    )

    // Verify watcher ignores self-written hashes and flags sync conflict copies
    expect(isSyncConflictFilename('CORE (1).md')).toBe(true)
    expect(isSyncConflictFilename('facts.conflict.md')).toBe(true)
    expect(isSyncConflictFilename('CORE.md')).toBe(false)

    writeFileSync(join(paths.agentDir, 'CORE (1).md'), 'conflict copy', 'utf8')
    expect(topology.scanConflictFiles('liora')).toEqual(['agents/liora/CORE (1).md'])

    const externalEvents: string[] = []
    const watcher = new MemoryFileWatcher({
      watchDirs: [paths.agentDir],
      cas,
      debounceMs: 80,
      onExternalChange(ev) {
        externalEvents.push(`${ev.isConflictCopy ? 'conflict' : 'edit'}:${ev.filePath}`)
      },
    })
    watcher.start()

    try {
      // Self write via `cas.write` updates knownHashes -> must NOT fire external change
      cas.write(paths.worldviewFile, '# Worldview\n\n- Self write test\n')
      await sleep(180)
      expect(externalEvents).toHaveLength(0)

      // External editor write bypassing `cas.write` -> MUST fire external change
      writeFileSync(paths.worldviewFile, '# Worldview\n\n- Edited by human in editor\n', 'utf8')
      await sleep(200)
      expect(externalEvents.some(e => e.startsWith('edit:'))).toBe(true)
    } finally {
      watcher.dispose()
    }
  })
})
