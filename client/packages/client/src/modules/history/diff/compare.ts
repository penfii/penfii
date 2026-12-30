import { matchLines } from '../../markdown-editor/mergeText'
import { blocksOf, type Block } from './blocks'
import { comparable } from './normalize'
import { share, wordsIn } from './words'

/** Two texts part by part: what is as it was, added, removed or changed (PFI-347). Always from the older to the newer. */

export type Row =
  | { type: 'same'; before: Block; after: Block }
  | { type: 'changed'; before: Block; after: Block }
  | { type: 'added'; after: Block; moved?: true }
  | { type: 'removed'; before: Block; moved?: true }

export type Comparison = {
  rows: Row[]
  /** False when the texts differ in more places than are matched one by one: the middle is then told as all changed. */
  complete: boolean
  /** Nothing a reader sees differs, and the two sources differ only in spaces or line breaks. */
  onlySpacing: boolean
}

/** The number of a numbered item is not in it: numbers that only moved up are no change. */
const keyOf = (block: Block) => JSON.stringify([block.kind, block.shape, block.text, block.links])

/** A part can have been changed into one of the same family. */
const family = (block: Block) => (block.kind === 'mermaid' ? 'code' : block.kind)

const words = new WeakMap<Block, string[]>()
const wordsOf = (block: Block) => words.get(block) ?? words.set(block, wordsIn(block.text)).get(block)!

const alike = (a: Block, b: Block) => family(a) === family(b)
  && (a.text === b.text ? a.text !== '' || a.links.join() === b.links.join() : share(wordsOf(a), wordsOf(b)) >= 0.3)

/** How far ahead a changed part is looked for, so that a long run of new parts does not try every old one. */
const AHEAD = 40

/** The parts between two unchanged ones: paired in order where they are alike, else removed and added. */
function between(before: Block[], after: Block[], rows: Row[]) {
  let next = 0
  // New parts wait until what went before them has been told.
  let added: Row[] = []
  const removedTo = (end: number) => {
    for (; next < end; next++) rows.push({ type: 'removed', before: before[next]! })
  }
  for (const block of after) {
    let found = -1
    for (let i = next; i < Math.min(before.length, next + AHEAD); i++) {
      if (alike(before[i]!, block)) { found = i; break }
    }
    if (found < 0) {
      added.push({ type: 'added', after: block })
      continue
    }
    removedTo(found)
    rows.push(...added, { type: 'changed', before: before[found]!, after: block })
    added = []
    next = found + 1
  }
  removedTo(before.length)
  rows.push(...added)
}

/** A part removed in one place and added word for word in another is told as moved, on both sides. */
function markMoved(rows: Row[]) {
  const removed = new Map<string, Extract<Row, { type: 'removed' }>[]>()
  for (const row of rows) if (row.type === 'removed') removed.set(keyOf(row.before), [...(removed.get(keyOf(row.before)) ?? []), row])
  for (const row of rows) {
    if (row.type !== 'added') continue
    const from = removed.get(keyOf(row.after))?.shift()
    if (from) from.moved = row.moved = true
  }
}

export function compareTexts(older: string, newer: string): Comparison {
  const sourceA = comparable(older)
  const sourceB = comparable(newer)
  const a = blocksOf(sourceA)
  const b = blocksOf(sourceB)
  const { match, complete } = matchLines(a.map(keyOf), b.map(keyOf))
  const rows: Row[] = []
  let i = 0
  let j = 0
  for (let at = 0; at <= a.length; at++) {
    const to = at === a.length ? b.length : match[at]!
    if (to < 0) continue
    // Past the limit nothing is claimed to correspond: the old parts are told as removed and the new ones as added.
    if (complete) between(a.slice(i, at), b.slice(j, to), rows)
    else rows.push(...a.slice(i, at).map((before): Row => ({ type: 'removed', before })), ...b.slice(j, to).map((after): Row => ({ type: 'added', after })))
    if (at === a.length) break
    rows.push({ type: 'same', before: a[at]!, after: b[to]! })
    i = at + 1
    j = to + 1
  }
  markMoved(rows)
  const onlySpacing = rows.every((row) => row.type === 'same') && sourceA !== sourceB && sourceA.replace(/\s/g, '') === sourceB.replace(/\s/g, '')
  return { rows, complete, onlySpacing }
}

/** A change the words do not show. */
export type FormChange =
  | { type: 'level'; from: number; to: number }
  | { type: 'list'; to: 'bullet' | 'number' }
  | { type: 'task'; done: boolean }
  | { type: 'indent' }
  | { type: 'format' }

export function formChanges(before: Block, after: Block): FormChange[] {
  const out: FormChange[] = []
  if (before.level !== undefined && after.level !== undefined && before.level !== after.level) out.push({ type: 'level', from: before.level, to: after.level })
  if (before.list && after.list && before.list !== after.list) out.push({ type: 'list', to: after.list })
  if (after.checked !== undefined && before.checked !== after.checked) out.push({ type: 'task', done: after.checked })
  if (before.depth !== after.depth) out.push({ type: 'indent' })
  if (out.length === 0 && before.text === after.text && before.shape !== after.shape) out.push({ type: 'format' })
  return out
}

/** The addresses that changed, in order; an unchanged one is not said. */
export function linkChanges(before: Block, after: Block): { from?: string; to?: string }[] {
  const left = [...before.links]
  const added = after.links.filter((url) => {
    const at = left.indexOf(url)
    if (at < 0) return true
    left.splice(at, 1)
    return false
  })
  return Array.from({ length: Math.max(left.length, added.length) }, (_, i) => ({ from: left[i], to: added[i] }))
}
