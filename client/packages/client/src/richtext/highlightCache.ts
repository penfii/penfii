/**
 * The highlighted lines of code blocks the person has seen, reused while they scroll back and forth. The key holds the
 * whole source, so the cache holds a person's content: the session boundary (app/userBoundary.ts) clears it. This
 * module does not import the highlighter itself, so the boundary can clear it without pulling the grammars into the
 * first load.
 */

export interface HighlightToken {
  text: string
  color?: string
}

export type HighlightLines = HighlightToken[][]

/** At most this many blocks, the most recently used kept. */
export const HIGHLIGHT_CACHE_ENTRIES = 80

/**
 * The engine does not tell how much heap an entry takes, so the cache counts an estimate: every character of the key and
 * of the token texts as 2 bytes (a two-byte string), plus a fixed cost per token (the token object, its slot in the
 * line, the string header) and per line (the array). The fixed costs are on the high side: 80 blocks of 38.7 kB
 * TypeScript (515,000 tokens in all) estimate at 46.5 MB, where Node measured 36.8 MB after a forced GC.
 */
export const HIGHLIGHT_TOKEN_OVERHEAD_BYTES = 64
export const HIGHLIGHT_LINE_OVERHEAD_BYTES = 32

/**
 * What all kept blocks may add up to: 80 blocks of up to about a hundred lines (some 100 kB estimated each), or 14 of
 * the 500-line blocks above.
 */
export const HIGHLIGHT_CACHE_BUDGET_BYTES = 8 * 1024 * 1024

/**
 * A block estimated above this is shown but not kept, so that one very long block does not push out the many
 * ordinary ones that are being reused. Highlighting it again when it comes back costs time, not correctness.
 */
export const HIGHLIGHT_ENTRY_MAX_BYTES = 1024 * 1024

const cache = new Map<string, { lines: HighlightLines; bytes: number }>()
let totalBytes = 0
let generation = 0

export function estimateHighlightBytes(key: string, lines: HighlightLines): number {
  let characters = key.length
  let tokens = 0
  for (const line of lines) {
    tokens += line.length
    for (const token of line) characters += token.text.length
  }
  return characters * 2 + tokens * HIGHLIGHT_TOKEN_OVERHEAD_BYTES + lines.length * HIGHLIGHT_LINE_OVERHEAD_BYTES
}

/** Counts the clears: work started before a clear must not put its result back afterwards. */
export function highlightGeneration(): number {
  return generation
}

/** The kept lines for `key`, which now count as the most recently used. */
export function readHighlight(key: string): HighlightLines | undefined {
  const entry = cache.get(key)
  if (!entry) return undefined
  cache.delete(key)
  cache.set(key, entry)
  return entry.lines
}

/**
 * Keeps `lines` under `key` unless the cache was cleared since the work began (`startedIn`, from
 * `highlightGeneration()`) or the entry alone is over its limit, then drops the least recently used entries until
 * both the count and the byte budget hold.
 */
export function storeHighlight(key: string, lines: HighlightLines, startedIn: number): void {
  if (startedIn !== generation) return
  // The key alone can be over the limit; no need to walk the tokens then.
  if (key.length * 2 > HIGHLIGHT_ENTRY_MAX_BYTES) return
  const bytes = estimateHighlightBytes(key, lines)
  if (bytes > HIGHLIGHT_ENTRY_MAX_BYTES) return
  const previous = cache.get(key)
  if (previous) {
    cache.delete(key)
    totalBytes -= previous.bytes
  }
  cache.set(key, { lines, bytes })
  totalBytes += bytes
  while (cache.size > HIGHLIGHT_CACHE_ENTRIES || totalBytes > HIGHLIGHT_CACHE_BUDGET_BYTES) {
    const oldest = cache.keys().next()
    if (oldest.done) break
    totalBytes -= cache.get(oldest.value)?.bytes ?? 0
    cache.delete(oldest.value)
  }
}

/** Forgets every kept block (the person's code) and refuses results of work started before. The grammars stay loaded. */
export function clearHighlightCache(): void {
  cache.clear()
  totalBytes = 0
  generation += 1
}
