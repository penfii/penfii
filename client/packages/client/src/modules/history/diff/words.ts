import { matchLines } from '../../markdown-editor/mergeText'

/** Which words of two passages are only in one of them (PFI-347). Words, never single characters. */

export type Piece = { type: 'same' | 'add' | 'del'; text: string }

type Segmenter = { segment: (text: string) => Iterable<{ segment: string }> }
const Words = (Intl as unknown as { Segmenter?: new (locale: undefined, options: { granularity: 'word' }) => Segmenter }).Segmenter
const segmenter = Words ? new Words(undefined, { granularity: 'word' }) : null

/** The words with the spaces and marks between them: joined, they are the text again. */
export function splitWords(text: string): string[] {
  if (!segmenter) return text.split(/(\s+)/).filter(Boolean)
  return Array.from(segmenter.segment(text), (part) => part.segment)
}

export type WordDiff = { pieces: Piece[]; complete: boolean }

export function wordDiff(before: string, after: string): WordDiff {
  const a = splitWords(before)
  const b = splitWords(after)
  const { match, complete } = matchLines(a, b)
  const pieces: Piece[] = []
  let removed = ''
  let added = ''
  const flush = () => {
    if (removed) pieces.push({ type: 'del', text: removed })
    if (added) pieces.push({ type: 'add', text: added })
    removed = added = ''
  }
  let j = 0
  for (let i = 0; i <= a.length; i++) {
    const to = i === a.length ? b.length : match[i]!
    if (to < 0) {
      removed += a[i]
      continue
    }
    added += b.slice(j, to).join('')
    if (i === a.length) break
    const word = a[i]!
    j = to + 1
    // A space kept between two changed words belongs to the change: two marks read as one phrase.
    const between = !word.trim() && (removed || added) && i + 1 < a.length && !(match[i + 1]! === j)
    if (between) {
      removed += word
      added += word
      continue
    }
    flush()
    const last = pieces.at(-1)
    if (last?.type === 'same') last.text += word
    else pieces.push({ type: 'same', text: word })
  }
  flush()
  return { pieces, complete }
}

export const wordsIn = (text: string) => splitWords(text).filter((word) => /[\p{L}\p{N}]/u.test(word))

/** The share of the words of the longer passage that the other one has too (both as `wordsIn` gives them). */
export function share(a: readonly string[], b: readonly string[]): number {
  const left = new Map<string, number>()
  for (const word of a) left.set(word, (left.get(word) ?? 0) + 1)
  let both = 0
  for (const word of b) {
    const n = left.get(word) ?? 0
    if (n === 0) continue
    both++
    left.set(word, n - 1)
  }
  return both / Math.max(a.length, b.length, 1)
}

export const overlap = (before: string, after: string) => (before === after ? 1 : share(wordsIn(before), wordsIn(after)))

/** Whether marks within one passage would be harder to read than the old passage above the new one. */
export function rewritten(before: string, pieces: readonly Piece[]): boolean {
  const kept = pieces.filter((piece) => piece.type === 'same').reduce((n, piece) => n + wordsIn(piece.text).length, 0)
  let places = 0
  for (const [index, piece] of pieces.entries()) if (piece.type !== 'same' && (index === 0 || pieces[index - 1]!.type === 'same')) places++
  return kept * 2 < wordsIn(before).length || places > 8
}
