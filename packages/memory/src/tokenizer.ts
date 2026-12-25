/**
 * Zero-dependency multilingual tokenizer combining built-in `Intl.Segmenter('zh')`
 * with Concept-Unit CJK character bigrams:
 * - Out-of-vocabulary proper nouns ("星回", "阿墨", "星河", "年糕") never suffer segment-boundary misses;
 * - Vocative short-circuit (`Carry-Over #1`) strictly checks known agent/user vocatives so topic queries
 *   like "MIT许可证你怎么看" or "乌龙茶你觉得呢" never short-circuit to 0;
 * - Preserves raw CJK character sequences on `'cjk_run'` units so the SQLite worker can split leading
 *   high-DF entity prefixes (e.g. `[阿墨] + [显卡]`) dynamically via `fts5vocab` without hardcoded dictionaries.
 */

const zhWordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const CJK_CHAR_RE = /\p{Script=Han}/u
const CJK_RUN_RE = /\p{Script=Han}{2,}/gu

/**
 * Pure greetings, single-word acknowledgements, and filler utterances that must short-circuit to 0 recall.
 */
const TRIVIAL_UTTERANCE_EXACT = new Set([
  'hi',
  'hello',
  'hey',
  'yo',
  'ok',
  'okay',
  'k',
  'kk',
  'yes',
  'yep',
  'yup',
  'no',
  'nope',
  'thanks',
  'thx',
  'ty',
  'got it',
  'ok got it',
  'ok got it thanks',
  'good morning',
  'good afternoon',
  'good evening',
  'good night',
  'gn',
  'gm',
  'bye',
  'see ya',
  '你好',
  '您好',
  '嗨',
  '哈喽',
  '早',
  '早安',
  '早上好',
  '午安',
  '中午好',
  '下午好',
  '晚上好',
  '晚安',
  '晚安啦',
  '在吗',
  '在不在',
  '忙吗',
  '在干嘛',
  '在干嘛呢',
  '干嘛呢',
  '嗯',
  '嗯嗯',
  '嗯嗯好的',
  '哦',
  '噢',
  '好',
  '好的',
  '好呀',
  '好哒',
  '好哒没问题',
  '好嘞',
  '行',
  '可以',
  '没问题',
  '收到',
  '收到辛苦了',
  '收到辛苦啦',
  '明白',
  '明白啦',
  '明白啦继续吧',
  '知道了',
  '了解',
  '哈哈',
  '哈哈哈',
  '哈哈哈哈',
  '哈哈哈哈哈',
  '哈哈哈哈哈笑死我了',
  '笑死我了',
  '嘿嘿',
  '嘻嘻',
  '唔舒服',
  '谢谢',
  '多谢',
  '辛苦了',
  '辛苦啦',
  '拜拜',
  '再见',
  '回见',
  '去睡了',
  '我先睡了',
  '晚安啦先去睡了',
  '先去睡了拜拜',
  '我回来啦',
  '回来啦',
  '我们继续',
])

/**
 * Universal kinship / generic conversational honorifics safe to treat as vocative addresses
 * when combined with a pure greeting or turn-yielding tail (never domain nouns!).
 */
const DEFAULT_HONORIFIC_VOCATIVES = new Set([
  'default',
  'assistant',
  'agent',
  'ai',
  '助手',
  '老公',
  '老婆',
  '亲爱的',
  '宝贝',
  '宝',
  '姐',
  '姐姐',
  '哥',
  '哥哥',
])

const TRIVIAL_PURE_PATTERNS: readonly RegExp[] = [
  /^[嗯哦噢啊哈嘿嘻啦呀诶唔~～。，！？!?,.\s]+$/u,
  /^(?:早安|晚安|午安|你好|您好|谢谢|多谢|辛苦了|辛苦啦|收到|好的|好哒|明白|拜拜|再见|回来啦|我回来啦)[呀啦哦呢嘛~～!！,，。.\s]*(?:先去睡了|去睡了|我们继续|继续吧|没问题|辛苦了|辛苦啦)?[呀啦哦呢嘛~～!！?？。.\s]*$/u,
]

const VOCATIVE_TAIL_NORMALIZED_RE =
  /^([\p{Script=Han}a-z0-9_-]{1,12}?)\s*(?:你觉得呢|你怎么看|你说呢|你看呢|觉得呢|觉得怎么样|觉得如何|好不好|行不行|对不对|在吗|在不在|在干嘛|干嘛呢|忙吗|早安|晚安|午安|早上好|下午好|晚上好|你好|您好|谢谢|多谢|辛苦了|辛苦啦|拜拜|再见|回来啦|回来了)(?:\s+(?:我们继续|继续吧|先去睡了))?(?:\s*[呀啦哦呢嘛]+)?$/iu
const MAX_VOCATIVE_UTTERANCE_CHARS = 48

/**
 * Low-information conversational query stopwords excluded from FTS5 query concept units.
 * Cleaned per Step 2B-1 calibration (`'刚'`, `'样'` removed; `'爱'` handled contextually).
 */
const QUERY_STOPWORDS = new Set([
  // English function & question words
  'a',
  'an',
  'the',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'do',
  'does',
  'did',
  'have',
  'has',
  'had',
  'can',
  'could',
  'will',
  'would',
  'should',
  'what',
  'how',
  'why',
  'when',
  'where',
  'who',
  'which',
  'this',
  'that',
  'these',
  'those',
  'it',
  'its',
  'i',
  'me',
  'my',
  'you',
  'your',
  'we',
  'our',
  'they',
  'them',
  'to',
  'of',
  'in',
  'on',
  'for',
  'with',
  'at',
  'by',
  'from',
  'about',
  'please',
  'help',
  'tell',
  'let',
  'like',
  'want',
  'need',
  // Chinese single-char particles, pronouns, prepositions, copulas & auxiliaries
  '我',
  '你',
  '他',
  '她',
  '它',
  '您',
  '咱',
  '这',
  '那',
  '哪',
  '谁',
  '啥',
  '是',
  '的',
  '了',
  '着',
  '过',
  '呢',
  '吗',
  '吧',
  '呀',
  '啦',
  '哦',
  '噢',
  '啊',
  '嘛',
  '呗',
  '用',
  '有',
  '没',
  '无',
  '在',
  '从',
  '向',
  '往',
  '把',
  '被',
  '给',
  '让',
  '叫',
  '跟',
  '和',
  '与',
  '及',
  '或',
  '都',
  '也',
  '还',
  '就',
  '才',
  '又',
  '再',
  '很',
  '太',
  '真',
  '最',
  '更',
  '挺',
  '蛮',
  '好',
  '去',
  '来',
  '到',
  '说',
  '做',
  '弄',
  '搞',
  '看',
  '想',
  '要',
  '会',
  '能',
  // Chinese multi-char pronouns, temporal words, attitude verbs & question scaffolding
  '我们',
  '你们',
  '他们',
  '她们',
  '咱们',
  '自己',
  '大家',
  '这个',
  '那个',
  '这些',
  '那些',
  '这里',
  '那里',
  '这儿',
  '那儿',
  '这么',
  '那么',
  '这样',
  '那样',
  '什么',
  '怎么',
  '怎样',
  '怎么样',
  '为什么',
  '为啥',
  '多少',
  '哪里',
  '哪儿',
  '哪个',
  '哪些',
  '来着',
  '到底',
  '究竟',
  '是不是',
  '有没有',
  '能不能',
  '可不可以',
  '好不好',
  '行不行',
  '今天',
  '明天',
  '昨天',
  '前天',
  '后天',
  '现在',
  '刚才',
  '最近',
  '平时',
  '周末',
  '早上',
  '上午',
  '中午',
  '下午',
  '晚上',
  '夜里',
  '半夜',
  '以前',
  '以后',
  '之前',
  '之后',
  '一会儿',
  '一下',
  '一点',
  '一些',
  '一个',
  '一种',
  '一起',
  '一般',
  '可以',
  '需要',
  '应该',
  '可能',
  '也许',
  '大概',
  '好像',
  '觉得',
  '感觉',
  '喜欢',
  '讨厌',
  '希望',
  '想要',
  '打算',
  '准备',
  '开始',
  '继续',
  '看看',
  '帮我',
  '帮忙',
  '请问',
  '告诉',
  '知道',
  '记得',
  '忘记',
  '如果',
  '要是',
  '因为',
  '所以',
  '但是',
  '不过',
  '虽然',
  '然后',
  '或者',
  '还是',
  '而且',
  '已经',
  '正在',
  '一直',
  '非常',
  '特别',
  '比较',
  '有点',
  '稍微',
])

const ATTITUDE_VERB_CHARS = new Set(['爱'])

export function isTrivialGreetingOrAck(
  rawQuery: string,
  knownVocatives?: Iterable<string>,
): boolean {
  const cleaned = rawQuery
    .trim()
    .toLowerCase()
    .replace(/^[/@#]+/, '')
    .replace(/[\s.,!?;:，。！？；：、~～…"'“”‘’()（）【】[\]]+/gu, ' ')
    .trim()

  if (cleaned.length === 0) return true
  if (TRIVIAL_UTTERANCE_EXACT.has(cleaned)) return true

  const noSpace = cleaned.replace(/\s+/g, '')
  if (noSpace.length <= 1) return true
  if (TRIVIAL_UTTERANCE_EXACT.has(noSpace)) return true
  const rawTrimmed = rawQuery.trim()
  if (TRIVIAL_PURE_PATTERNS.some(re => re.test(rawTrimmed))) return true

  // Linear-time length guard + punctuation collapse avoids regex backtracking on long inputs
  // while cleanly recognizing vocative greetings with `?` / `？` / `~` separators (e.g. "星河在吗？我们继续").
  if (rawTrimmed.length <= MAX_VOCATIVE_UTTERANCE_CHARS) {
    const normalizedVoc = rawTrimmed.replace(/[\s,，、~～!！?？。.…]+/gu, ' ').trim()
    const vocMatch = VOCATIVE_TAIL_NORMALIZED_RE.exec(normalizedVoc)
    if (vocMatch?.[1]) {
      const prefix = vocMatch[1].trim().toLowerCase()
      if (DEFAULT_HONORIFIC_VOCATIVES.has(prefix)) {
        return true
      }
      if (knownVocatives) {
        for (const v of knownVocatives) {
          if (v.trim().toLowerCase() === prefix) {
            return true
          }
        }
      }
    }
  }

  return false
}

/**
 * Segment document text into space-delimited FTS5 index tokens (`unicode61` compatible).
 * Combines ICU word segments with overlapping CJK character bigrams.
 */
export function tokenizeForFtsIndex(text: string): string {
  const tokens = new Set<string>()

  for (const seg of zhWordSegmenter.segment(text)) {
    if (!seg.isWordLike) continue
    const normalized = seg.segment.trim().toLowerCase()
    if (normalized) {
      tokens.add(normalized)
    }
  }

  for (const match of text.matchAll(CJK_RUN_RE)) {
    const chars = [...match[0]]
    for (let i = 0; i < chars.length - 1; i += 1) {
      tokens.add(`${chars[i]!}${chars[i + 1]!}`)
    }
  }

  return [...tokens].join(' ')
}

export type QueryConceptUnitKind = 'word' | 'cjk_run' | 'single_cjk'

export interface QueryConceptUnit {
  readonly kind: QueryConceptUnitKind
  /** Candidate index tokens belonging to this semantic concept unit. */
  readonly tokens: readonly string[]
  /** Raw CJK characters when `kind === 'cjk_run'` (enables DF-aware high-frequency prefix splitting in worker). */
  readonly rawChars?: readonly string[]
}

export interface PreparedFtsQuery {
  readonly conceptUnits: readonly QueryConceptUnit[]
  readonly informativeTerms: readonly string[]
  readonly ftsMatchExpr: string
}

export function extractCjkBigrams(chars: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < chars.length - 1; i += 1) {
    const bg = `${chars[i]!}${chars[i + 1]!}`
    if (!QUERY_STOPWORDS.has(bg)) {
      out.push(bg)
    }
  }
  return out
}

/**
 * Group a natural-language query into semantic **Concept Units**:
 * - Multi-char non-stopword ICU words form `'word'` units (merging adjacent 1-char noun suffixes like `许可+证`);
 * - Consecutive 1-char CJK segments form `'cjk_run'` units carrying `rawChars` so the worker can split
 *   high-DF entity prefixes (`[阿澈] + [显卡]`) dynamically via `fts5vocab`;
 * - Attitude verb `'爱'` before another verb (`爱吃`, `爱喝`, `爱看`) yields the action verb cleanly (`吃`),
 *   while standalone `'林岚爱什么配色'` preserves `'配色'` without bigram dilution.
 */
export function prepareFtsSearchQuery(
  rawQuery: string,
  knownVocatives?: Iterable<string>,
  options?: { readonly bypassGreetingShortCircuit?: boolean },
): PreparedFtsQuery {
  if (!options?.bypassGreetingShortCircuit && isTrivialGreetingOrAck(rawQuery, knownVocatives)) {
    return { conceptUnits: [], informativeTerms: [], ftsMatchExpr: '' }
  }

  const knownSet = new Set<string>()
  if (knownVocatives) {
    for (const v of knownVocatives) {
      const clean = v.trim().toLowerCase()
      if (clean.length >= 2) knownSet.add(clean)
    }
  }

  const conceptUnits: QueryConceptUnit[] = []
  let singleCjkBuf: string[] = []
  let prevWasKeptMultiCjkWord = false
  let lastMultiCjkChar = ''

  const pushCjkRun = (chars: readonly string[]): void => {
    if (chars.length >= 2) {
      const bgs = extractCjkBigrams(chars)
      if (bgs.length > 0) {
        conceptUnits.push({
          kind: 'cjk_run',
          tokens: [...new Set(bgs)],
          rawChars: [...chars],
        })
      }
    } else if (chars.length === 1) {
      const ch = chars[0]!
      if (ATTITUDE_VERB_CHARS.has(ch)) {
        // Standalone `'爱'` before stopwords (`"林岚爱什么配色"`) acts like `'喜欢'` scaffolding unless query has nothing else
        return
      }
      if (prevWasKeptMultiCjkWord && conceptUnits.length > 0) {
        const prev = conceptUnits[conceptUnits.length - 1]!
        // Append only the cross-boundary bigram (`许可` + `证` -> `可证`), NEVER bare single-char `ch`
        // (bare trailing chars like `多`/`并`/`开`/`里`/`下`/`库` would falsely satisfy the entire word unit).
        const merged = new Set<string>([...prev.tokens, `${lastMultiCjkChar}${ch}`])
        conceptUnits[conceptUnits.length - 1] = {
          kind: 'word',
          tokens: [...merged],
        }
      } else {
        conceptUnits.push({ kind: 'single_cjk', tokens: [ch] })
      }
    }
  }

  const flushSingleCjk = (): void => {
    if (singleCjkBuf.length === 0) {
      prevWasKeptMultiCjkWord = false
      lastMultiCjkChar = ''
      return
    }

    // Split known vocative prefix cleanly from following CJK chars (e.g. `阿澈爱吃` -> `阿澈` + `吃`, `阿澈显卡` -> `阿澈` + `显卡`)
    let cursor = 0
    while (cursor < singleCjkBuf.length) {
      let matchedVocLen = 0
      for (let len = Math.min(4, singleCjkBuf.length - cursor); len >= 2; len -= 1) {
        const candidate = singleCjkBuf.slice(cursor, cursor + len).join('')
        if (knownSet.has(candidate)) {
          matchedVocLen = len
          break
        }
      }

      if (matchedVocLen > 0) {
        pushCjkRun(singleCjkBuf.slice(cursor, cursor + matchedVocLen))
        cursor += matchedVocLen
        prevWasKeptMultiCjkWord = false
        lastMultiCjkChar = ''
        continue
      }

      // Strip leading attitude verb `'爱'` when immediately followed by an action verb (`爱吃` -> `吃`)
      if (ATTITUDE_VERB_CHARS.has(singleCjkBuf[cursor]!) && cursor + 1 < singleCjkBuf.length) {
        cursor += 1
        continue
      }

      // Find next known vocative or attitude verb boundary
      let end = singleCjkBuf.length
      for (let j = cursor + 1; j < singleCjkBuf.length; j += 1) {
        if (ATTITUDE_VERB_CHARS.has(singleCjkBuf[j]!)) {
          end = j
          break
        }
      }
      pushCjkRun(singleCjkBuf.slice(cursor, end))
      cursor = end
    }

    singleCjkBuf = []
    prevWasKeptMultiCjkWord = false
    lastMultiCjkChar = ''
  }

  for (const seg of zhWordSegmenter.segment(rawQuery)) {
    if (!seg.isWordLike) {
      flushSingleCjk()
      continue
    }

    const word = seg.segment.trim().toLowerCase()
    if (!word || QUERY_STOPWORDS.has(word)) {
      flushSingleCjk()
      continue
    }

    if (CJK_CHAR_RE.test(word)) {
      const chars = [...word]
      if (chars.length === 1) {
        singleCjkBuf.push(chars[0]!)
      } else {
        flushSingleCjk()
        const unitTokens = new Set<string>([word, ...extractCjkBigrams(chars)])
        conceptUnits.push({ kind: 'word', tokens: [...unitTokens] })
        prevWasKeptMultiCjkWord = true
        lastMultiCjkChar = chars[chars.length - 1]!
      }
    } else {
      flushSingleCjk()
      if (word.length >= 2 || /^\d+$/.test(word)) {
        conceptUnits.push({ kind: 'word', tokens: [word] })
      }
    }
  }
  flushSingleCjk()

  if (conceptUnits.length === 0) {
    return { conceptUnits: [], informativeTerms: [], ftsMatchExpr: '' }
  }

  // Deduplicate identical concept units so repeating a single term in a query
  // (e.g. "WAL 模式 vs journal 模式" or "git rebase 和 git merge") never inflates matched-unit counts.
  // Preserve `rawChars` order for `cjk_run` units so downstream DF-aware prefix splitting stays order-accurate.
  const dedupedUnits: QueryConceptUnit[] = []
  const seenUnitSigs = new Set<string>()
  for (const unit of conceptUnits) {
    const sig =
      unit.kind === 'cjk_run' && unit.rawChars
        ? `cjk_run:${unit.rawChars.join('')}`
        : `${unit.kind}:${[...unit.tokens].sort().join('\u0000')}`
    if (seenUnitSigs.has(sig)) continue
    seenUnitSigs.add(sig)
    dedupedUnits.push(unit)
  }

  const allTokens = new Set<string>()
  for (const unit of dedupedUnits) {
    for (const t of unit.tokens) {
      allTokens.add(t)
    }
  }

  const informativeTerms = [...allTokens]
  const ftsMatchExpr = informativeTerms
    .map(term => `"${term.replace(/"/g, '""')}"`)
    .join(' OR ')

  return {
    conceptUnits: dedupedUnits,
    informativeTerms,
    ftsMatchExpr,
  }
}
