import assert from 'node:assert/strict'
import test from 'node:test'
import { wrap } from '../src/lettering.ts'
const measure = (s) => Array.from(s).length
test('Break by clause rather than leaving a final 了。', () => {
  assert.deepEqual(wrap('等这颗星转回来，雨就小了。', measure, 11), ['等这颗星转回来，', '雨就小了。'])
})
test('Conserve English words without a one-word trailing line', () => {
  const msg = 'Just enough sunset left for a postage stamp.'
  const lines = wrap(msg, measure, 23)
  assert.equal(lines.join(' '), msg)
  assert.ok(lines.every((s) => s.length <= 23 && s.includes(' ')))
})
test('A complex emoji is one glyph and a single long word can wrap', () => {
  const family = '👩‍👧‍👧'
  const msg = family.repeat(5)
  assert.ok(wrap(msg, measure, 9).every((s) => s === family))
  const id = 'ThisIsAVeryLongWordWithNoSpaces'
  const lines = wrap(id, measure, 8)
  assert.equal(lines.join(''), id)
  assert.ok(lines.every((s) => s.length <= 8))
})
test('Keep the original short message, trimming surrounding whitespace', () => {
  assert.deepEqual(wrap('  你那边呢？  ', measure, 11), ['你那边呢？'])
  assert.deepEqual(wrap('    ', measure, 8), [])
})
