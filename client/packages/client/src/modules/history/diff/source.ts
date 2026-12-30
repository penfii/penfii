import { matchLines } from '../../markdown-editor/mergeText'
import { comparable } from './normalize'
import { overlap, wordDiff, type Piece } from './words'

/** Two sources line by line, with the changed words of a changed line marked (PFI-347). */

export type Line = { type: 'same' | 'add' | 'del'; text: string; oldNo?: number; newNo?: number; pieces?: Piece[] }

export type SourceComparison = { lines: Line[]; complete: boolean }

export function compareSources(older: string, newer: string): SourceComparison {
  const a = comparable(older).split('\n')
  const b = comparable(newer).split('\n')
  const { match, complete } = matchLines(a, b)
  const lines: Line[] = []
  let i = 0
  let j = 0
  for (let at = 0; at <= a.length; at++) {
    const to = at === a.length ? b.length : match[at]!
    if (to < 0) continue
    const removed: Line[] = a.slice(i, at).map((text, n) => ({ type: 'del', text, oldNo: i + n + 1 }))
    const added: Line[] = b.slice(j, to).map((text, n) => ({ type: 'add', text, newNo: j + n + 1 }))
    for (let n = 0; n < Math.min(removed.length, added.length); n++) {
      const old = removed[n]!
      const now = added[n]!
      if (overlap(old.text, now.text) < 0.3) continue
      const { pieces } = wordDiff(old.text, now.text)
      old.pieces = pieces.filter((piece) => piece.type !== 'add')
      now.pieces = pieces.filter((piece) => piece.type !== 'del')
    }
    lines.push(...removed, ...added)
    if (at === a.length) break
    lines.push({ type: 'same', text: a[at]!, oldNo: at + 1, newNo: to + 1 })
    i = at + 1
    j = to + 1
  }
  return { lines, complete }
}
