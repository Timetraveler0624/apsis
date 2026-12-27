const closing = /^[，。！？：；、…—」』》）”’.,?!:;\])]/u
const opening = /[「『《（“‘[(]$/u
const clause = /[，。！？：；、…—.,!?:;]$/u
const segmenter =
  typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : null
const glyphs =
  typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'grapheme' }) : null

/** Fit the fewest lines, then balance them. Prefer clause boundaries over a
 * slightly more even line length, and never strand a closing mark by itself. */
export function wrap(text: string, measure: (s: string) => number, width: number): string[] {
  text = text.trim()
  if (!text) return []
  if (measure(text) <= width) return [text]
  const words = segmenter
    ? Array.from(segmenter.segment(text), (item) => item.segment)
    : text.match(/[a-z0-9’']+|\s+|./giu) || []
  const parts: string[] = []
  for (const word of words) {
    const prev = parts.length - 1
    if (prev >= 0 && (closing.test(word) || opening.test(parts[prev]) || !word.trim())) parts[prev] += word
    else parts.push(word)
  }
  // Allow a single long name, URL or emoticon sequence to break at a glyph.
  const units = parts.flatMap((part) => {
    if (measure(part.trimEnd()) <= width) return [part]
    return glyphs ? Array.from(glyphs.segment(part), (item) => item.segment) : Array.from(part)
  })
  const n = units.length
  const best = Array<number>(n + 1).fill(Infinity)
  const next = Array<number>(n)
  best[n] = 0
  for (let i = n - 1; i >= 0; i--) {
    let line = ''
    for (let j = i; j < n; j++) {
      line += units[j]
      const shown = line.trimEnd()
      const ratio = measure(shown) / width
      if (j > i && ratio > 1.0001) break
      const score = best[j + 1] + 8 + (1 - ratio) ** 2 - (clause.test(shown) ? 0.21 : 0)
      if (score < best[i]) {
        best[i] = score
        next[i] = j + 1
      }
    }
  }
  const lines: string[] = []
  for (let i = 0; i < n; i = next[i]) lines.push(units.slice(i, next[i]).join('').trim())
  return lines
}
