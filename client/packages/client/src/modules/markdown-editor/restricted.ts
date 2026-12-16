/**
 * `penfii:restricted/<token>` links (CONTRACT.md 4): a reference the viewer may not see, issued by the server for this
 * viewer, object and revision. The Editor treats each one as one opaque piece: it is deleted or moved whole, never edited
 * inside, and never made up or reused from another revision.
 */
const TOKEN_LINK = /!?\[restricted\]\(penfii:restricted\/[A-Za-z0-9_-]{8,64}\)/g

export type Range = { from: number; to: number }

export function restrictedRanges(value: string): Range[] {
  const out: Range[] = []
  for (const match of value.matchAll(TOKEN_LINK)) out.push({ from: match.index, to: match.index + match[0].length })
  return out
}

/** Whether the host must send `expectedRevision` with a save (CONTRACT.md 4.4). */
export function hasRestricted(value: string): boolean {
  return value.includes('penfii:restricted/') && restrictedRanges(value).length > 0
}

export function restrictedCount(value: string): number {
  return restrictedRanges(value).length
}

/**
 * A selection whose ends fall inside a token is moved out of it: a caret goes to the nearer edge (toward `direction` when it
 * is in the middle), a range grows to take the whole token. Returns the same numbers when nothing is inside a token.
 */
export function snapSelection(value: string, start: number, end: number, direction: 'back' | 'forward' = 'forward'): { start: number; end: number } {
  const ranges = restrictedRanges(value)
  if (ranges.length === 0) return { start, end }
  const inside = (index: number) => ranges.find((range) => index > range.from && index < range.to)
  if (start === end) {
    const hit = inside(start)
    if (!hit) return { start, end }
    const edge = start - hit.from < hit.to - start ? hit.from : hit.to
    const tie = start - hit.from === hit.to - start
    const at = tie ? (direction === 'back' ? hit.from : hit.to) : edge
    return { start: at, end: at }
  }
  const first = inside(start)
  const last = inside(end)
  return { start: first ? first.from : start, end: last ? last.to : end }
}

/** The token a Backspace (`back`) or Delete (`forward`) at a collapsed caret would cut into, so it can be removed whole. */
export function tokenAtCaret(value: string, caret: number, direction: 'back' | 'forward'): Range | null {
  return restrictedRanges(value).find((range) => (direction === 'back' ? range.to === caret : range.from === caret)) ?? null
}

/**
 * After a stale-revision reload (CONTRACT.md 4.4, decision I3): the text the writer had typed holds tokens of the OLD
 * revision, which are never valid again. They are taken out (the surrounding text stays) and counted so the writer is told
 * how many hidden references this text no longer carries. The fresh text's own tokens are not touched or mixed in.
 */
export function dropStaleRestricted(unsaved: string): { text: string; dropped: number } {
  let dropped = 0
  const text = unsaved.replace(TOKEN_LINK, () => {
    dropped += 1
    return ''
  })
  return { text, dropped }
}
