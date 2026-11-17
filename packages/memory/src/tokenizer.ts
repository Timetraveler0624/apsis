/**
 * Zero-dependency multilingual tokenizer combining built-in `Intl.Segmenter('zh')`
 * with CJK character bigrams (so out-of-vocabulary proper nouns like "星回", "洛洛", "澄澄"
 * never suffer segment-boundary misses) and conversational greeting/stopword gating.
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
  'good night',
  'gn',
  'gm',
  'bye',
  '你好',
  '您好',
  '嗨',
  '哈喽',
  '早',
  '早安',
  '早上好',
  '午安',
  '下午好',
  '晚上好',
  '晚安',
  '在吗',
  '在不在',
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
  '去睡了',
  '我先睡了',
])

const TRIVIAL_UTTERANCE_PATTERNS: readonly RegExp[] = [
  /^[嗯哦噢啊哈嘿嘻啦呀~～。，！？!?,.\s]+$/u,
  /^(?:早安|晚安|你好|谢谢|辛苦了|收到|好的)[呀啦哦呢~～!！。.\s]*$/u,
]

/**
 * Low-information conversational query stopwords excluded from FTS5 query terms
 * so generic questions like "今天吃什么" or "帮我看看这个怎么弄" never trigger false-positive recalls.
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
  // Chinese high-frequency pronouns, temporal fillers & question scaffolding
  '我',
  '你',
  '他',
  '她',
  '它',
  '我们',
  '你们',
  '他们',
  '咱们',
  '自己',
  '这',
  '那',
  '这个',
  '那个',
  '这些',
  '那些',
  '这里',
  '那里',
  '这儿',
  '那儿',
  '什么',
  '怎么',
  '怎样',
  '为什么',
  '为啥',
  '多少',
  '哪里',
  '哪儿',
  '哪个',
  '是不是',
  '有没有',
  '能不能',
  '可不可以',
  '好不好',
  '今天',
  '明天',
  '昨天',
  '现在',
  '刚才',
  '最近',
  '一下',
  '一点',
  '一些',
  '一个',
  '一种',
  '可以',
  '需要',
  '应该',
  '觉得',
  '感觉',
  '看看',
  '帮我',
  '请问',
  '告诉',
  '知道',
  '如果',
  '因为',
  '所以',
  '但是',
  '不过',
  '然后',
  '或者',
  '还是',
  '已经',
  '正在',
  '非常',
  '比较',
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

export interface PreparedFtsQuery {
  readonly informativeTerms: readonly string[]
  /** Safe quoted FTS5 `MATCH` expression (`""` when query holds zero informative terms). */
  readonly ftsMatchExpr: string
}

/**
 * Extract informative query terms (stripping stopwords and single-char CJK noise)
 * and build an injection-safe FTS5 `MATCH` expression.
 */
export function prepareFtsSearchQuery(rawQuery: string): PreparedFtsQuery {
  if (isTrivialGreetingOrAck(rawQuery)) {
    return { informativeTerms: [], ftsMatchExpr: '' }
  }

  const candidateTerms: string[] = []
  const cleanedRuns: string[] = []

  for (const seg of zhWordSegmenter.segment(rawQuery)) {
    if (!seg.isWordLike) continue
    const word = seg.segment.trim().toLowerCase()
    if (!word || QUERY_STOPWORDS.has(word)) continue

    if (CJK_CHAR_RE.test(word)) {
      cleanedRuns.push(word)
      if ([...word].length >= 2) {
        candidateTerms.push(word)
      }
    } else if (word.length >= 2 || /^\d+$/.test(word)) {
      candidateTerms.push(word)
    }
  }

  // Extract CJK bigrams from contiguous non-stopword CJK runs (catches unsegmented proper nouns like "星回")
  for (const match of rawQuery.matchAll(CJK_RUN_RE)) {
    const run = match[0]
    if (QUERY_STOPWORDS.has(run)) continue
    // Strip leading/trailing common stopwords inside run by also checking segments
    const chars = [...run]
    for (let i = 0; i < chars.length - 1; i += 1) {
      const bg = `${chars[i]!}${chars[i + 1]!}`
      if (!QUERY_STOPWORDS.has(bg)) {
        candidateTerms.push(bg)
      }
    }
  }

  // Filter out cross-boundary bigrams formed purely by adjacent stopwords (e.g. "今天吃什么" -> drop "天吃", "吃什")
  const nonStopJoined = cleanedRuns.join('|')
  const filtered = candidateTerms.filter(term => {
    if (!CJK_CHAR_RE.test(term) || [...term].length !== 2) return true
    // Keep bigram if it appears inside non-stopword segments OR if rawQuery itself is a short 2-4 char noun phrase
    if ([...rawQuery.trim()].length <= 4) return true
    return nonStopJoined.includes(term) || nonStopJoined.replace(/\|/g, '').includes(term)
  })

  const uniqueTerms = [...new Set(filtered)]
  if (uniqueTerms.length === 0) {
    return { informativeTerms: [], ftsMatchExpr: '' }
  }

  const ftsMatchExpr = uniqueTerms
    .map(term => `"${term.replace(/"/g, '""')}"`)
    .join(' OR ')

  return {
    informativeTerms: uniqueTerms,
    ftsMatchExpr,
  }
}
