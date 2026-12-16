import { beforeEach, describe, expect, it } from 'vitest'
import {
  HIGHLIGHT_CACHE_BUDGET_BYTES,
  HIGHLIGHT_CACHE_ENTRIES,
  HIGHLIGHT_ENTRY_MAX_BYTES,
  HIGHLIGHT_LINE_OVERHEAD_BYTES,
  HIGHLIGHT_TOKEN_OVERHEAD_BYTES,
  clearHighlightCache,
  estimateHighlightBytes,
  highlightGeneration,
  readHighlight,
  storeHighlight,
  type HighlightLines,
} from './highlightCache'

/** `tokens` tokens of `width` characters, ten to a line. */
function block(tokens: number, width = 8): HighlightLines {
  const lines: HighlightLines = []
  for (let index = 0; index < tokens; index += 10) {
    lines.push(Array.from({ length: Math.min(10, tokens - index) }, () => ({ text: 'x'.repeat(width), color: '#D73A49' })))
  }
  return lines
}

function store(key: string, lines: HighlightLines) {
  storeHighlight(key, lines, highlightGeneration())
}

/** Which of `keys` are kept (reading counts as a use, so call it last). */
function kept(keys: string[]): string[] {
  return keys.filter((key) => readHighlight(key) !== undefined)
}

describe('the highlight cache', () => {
  beforeEach(() => clearHighlightCache())

  it('estimates the key, the token texts, and a fixed cost per token and per line', () => {
    const lines: HighlightLines = [[{ text: 'const', color: '#D73A49' }, { text: ' n' }], [{ text: '1' }]]
    expect(estimateHighlightBytes('key', lines)).toBe(
      (3 + 5 + 2 + 1) * 2 + 3 * HIGHLIGHT_TOKEN_OVERHEAD_BYTES + 2 * HIGHLIGHT_LINE_OVERHEAD_BYTES,
    )
  })

  it('keeps 80 blocks and counts a read as a use', () => {
    const keys = Array.from({ length: HIGHLIGHT_CACHE_ENTRIES }, (_, index) => `k${index}`)
    const first = block(1)
    for (const key of keys) store(key, key === 'k0' ? first : block(1))
    expect(readHighlight('k0')).toBe(first)
    store('one more', block(1))
    expect(kept([...keys, 'one more'])).toEqual([...keys.filter((key) => key !== 'k1'), 'one more'])
  })

  it('keeps the total under the byte budget by dropping the least recently used', () => {
    const lines = block(9_000)
    const each = estimateHighlightBytes('b00', lines)
    expect(each).toBeLessThan(HIGHLIGHT_ENTRY_MAX_BYTES)
    const keys = Array.from({ length: 20 }, (_, index) => `b${String(index).padStart(2, '0')}`)
    for (const key of keys) store(key, lines)
    const fit = Math.floor(HIGHLIGHT_CACHE_BUDGET_BYTES / each)
    expect(fit).toBeLessThan(20)
    expect(kept(keys)).toEqual(keys.slice(20 - fit))
  })

  it('does not keep a block over the entry limit, and the small ones stay', () => {
    const small = Array.from({ length: 10 }, (_, index) => `small${index}`)
    for (const key of small) store(key, block(20))
    const huge = block(20_000)
    expect(estimateHighlightBytes('huge', huge)).toBeGreaterThan(HIGHLIGHT_ENTRY_MAX_BYTES)
    store('huge', huge)
    // A key (the source) longer than the limit is refused before its tokens are counted.
    const longKey = 's'.repeat(HIGHLIGHT_ENTRY_MAX_BYTES)
    store(longKey, [[{ text: 's' }]])
    expect(kept(['huge', longKey])).toEqual([])
    expect(kept(small)).toEqual(small)
  })

  it('counts a block stored twice once', () => {
    const lines = block(9_000)
    const fit = Math.floor(HIGHLIGHT_CACHE_BUDGET_BYTES / estimateHighlightBytes('b00', lines))
    const keys = Array.from({ length: fit }, (_, index) => `b${String(index).padStart(2, '0')}`)
    for (const key of keys) store(key, lines)
    store(keys[fit - 1], lines)
    expect(kept(keys)).toEqual(keys)
  })

  it('empties on clear and refuses what work started before the clear brings back', () => {
    store('a', block(3))
    const startedIn = highlightGeneration()
    clearHighlightCache()
    expect(readHighlight('a')).toBeUndefined()
    storeHighlight('late', block(3), startedIn)
    expect(readHighlight('late')).toBeUndefined()
    storeHighlight('fresh', block(3), highlightGeneration())
    expect(readHighlight('fresh')).toBeDefined()
  })
})
