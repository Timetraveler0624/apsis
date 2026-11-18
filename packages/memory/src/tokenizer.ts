/**
 * Zero-dependency multilingual tokenizer combining built-in `Intl.Segmenter('zh')`
 * with Concept-Unit CJK character bigrams (so out-of-vocabulary proper nouns like "星回", "团子", "澄澄"
 * never suffer segment-boundary misses AND cross-word bigrams never dilute recall coverage).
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
  '在吗',
  '在不在',
  '忙吗',
  '在干嘛',
  '干嘛呢',
  '嗯',
  '嗯嗯',
  '哦',
  '噢',
  '好',
  '好的',
  '好呀',
  '好哒',
  '好嘞',
  '行',
  '可以',
  '没问题',
  '收到',
  '明白',
  '知道了',
  '了解',
  '哈哈',
  '哈哈哈',
  '哈哈哈哈',
  '嘿嘿',
  '嘻嘻',
  '谢谢',
  '多谢',
  '辛苦了',
  '辛苦啦',
  '拜拜',
  '再见',
  '回见',
  '去睡了',
  '我先睡了',
  '我回来啦',
  '回来啦',
])

const TRIVIAL_UTTERANCE_PATTERNS: readonly RegExp[] = [
  /^[嗯哦噢啊哈嘿嘻啦呀诶唔~～。，！？!?,.\s]+$/u,
  /^(?:早安|晚安|午安|你好|您好|谢谢|多谢|辛苦了|辛苦啦|收到|好的|明白|拜拜|再见)[呀啦哦呢嘛~～!！。.\s]*$/u,
  // Vocative address + greeting / turn-yielding prompt with zero factual topic (e.g. "澄澄你觉得呢", "洛洛早安~", "团子辛苦了")
  /^[\p{Script=Han}a-z0-9_-]{1,6}[，,、\s]*(?:你觉得呢|你怎么看|你说呢|你看呢|觉得呢|觉得怎么样|觉得如何|好不好|行不行|对不对|在吗|在不在|在干嘛|干嘛呢|忙吗|早安|晚安|午安|早上好|下午好|晚上好|你好|您好|谢谢|多谢|辛苦了|辛苦啦|拜拜|再见)[呀啦哦呢嘛~～!！?？。.\s]*$/iu,
]

/**
 * Low-information conversational query stopwords excluded from FTS5 query concept units
 * so generic questions ("今天吃什么", "为什么这么慢" scaffolding, "喜欢什么" attitude verbs)
 * never trigger false-positive recalls or dilute entity coverage.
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
  // Chinese single-char particles, prepositions, copulas & auxiliaries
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
  '刚',
  '样',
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
  '爱',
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

export function isTrivialGreetingOrAck(rawQuery: string): boolean {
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
  if (TRIVIAL_UTTERANCE_PATTERNS.some(re => re.test(rawQuery.trim()))) return true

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
  /**
   * Structural kind of this concept unit (`R-P1-1`):
   * - `'word'`: Multi-char ICU word (or compound noun with attached 1-char suffix such as `许可+证`);
   * - `'cjk_run'`: Contiguous 1-char CJK sequence (e.g. proper nouns `团子`, `澄澄`, `星回`, scored fractionally by bigrams);
   * - `'single_cjk'`: Standalone 1-char CJK content predicate (e.g. `吃`, `慢`, cannot pass recall alone without a second hit).
   */
  readonly kind: QueryConceptUnitKind
  /** Candidate index tokens belonging to this semantic concept unit. */
  readonly tokens: readonly string[]
}

export interface PreparedFtsQuery {
  /** Grouped semantic concept units used as the coverage denominator (prevents cross-word bigram dilution). */
  readonly conceptUnits: readonly QueryConceptUnit[]
  /** Flattened unique FTS5 search tokens across all concept units. */
  readonly informativeTerms: readonly string[]
  /** Safe quoted FTS5 `MATCH` expression (`""` when query holds zero informative units). */
  readonly ftsMatchExpr: string
}

function extractCjkBigrams(chars: readonly string[]): string[] {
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
 * Group a natural-language query into semantic **Concept Units** (`P1-5` + `R-P1-1`):
 * - Multi-char non-stopword ICU words form `'word'` units (merging immediately adjacent 1-char noun suffixes like `许可+证`);
 * - Consecutive 1-char CJK segments (unsegmented proper nouns like `团子`, `澄澄`, `星回`) form `'cjk_run'` units scored by bigram fraction;
 * - Standalone 1-char CJK content predicates (`吃`, `慢`) form `'single_cjk'` units that combine with entity anchors without firing alone.
 */
export function prepareFtsSearchQuery(rawQuery: string): PreparedFtsQuery {
  if (isTrivialGreetingOrAck(rawQuery)) {
    return { conceptUnits: [], informativeTerms: [], ftsMatchExpr: '' }
  }

  const conceptUnits: QueryConceptUnit[] = []
  let singleCjkBuf: string[] = []
  let prevWasKeptMultiCjkWord = false
  let lastMultiCjkChar = ''

  const flushSingleCjk = (): void => {
    if (singleCjkBuf.length >= 2) {
      const bgs = extractCjkBigrams(singleCjkBuf)
      if (bgs.length > 0) {
        conceptUnits.push({ kind: 'cjk_run', tokens: [...new Set(bgs)] })
      }
    } else if (singleCjkBuf.length === 1) {
      const ch = singleCjkBuf[0]!
      if (prevWasKeptMultiCjkWord && conceptUnits.length > 0) {
        const prev = conceptUnits[conceptUnits.length - 1]!
        const merged = new Set<string>([...prev.tokens, `${lastMultiCjkChar}${ch}`, ch])
        conceptUnits[conceptUnits.length - 1] = {
          kind: 'word',
          tokens: [...merged],
        }
      } else {
        conceptUnits.push({ kind: 'single_cjk', tokens: [ch] })
      }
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

  const allTokens = new Set<string>()
  for (const unit of conceptUnits) {
    for (const t of unit.tokens) {
      allTokens.add(t)
    }
  }

  const informativeTerms = [...allTokens]
  const ftsMatchExpr = informativeTerms
    .map(term => `"${term.replace(/"/g, '""')}"`)
    .join(' OR ')

  return {
    conceptUnits,
    informativeTerms,
    ftsMatchExpr,
  }
}
