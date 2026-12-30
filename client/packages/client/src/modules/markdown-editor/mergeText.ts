/**
 * Line-based three-way merge for a Doc conflict (M51): my changes since the text I started from, put on top of the
 * latest saved text. Lines only one side changed take that side; a change both made the same way is taken once; where
 * both changed the same lines differently, both versions stay in the text between marker lines and the person decides
 * there. Nothing is ever decided silently, so no line of either side can be lost.
 */

export type MergeLabels = { mine: string; middle: string; theirs: string }
/**
 * `tooDifferent`: the texts differ in more places than are matched line by line (an edit budget, so a long Doc never
 * stalls the page). The result is then one marked block of everything; the caller offers the choice by side instead.
 */
export type MergeResult = { text: string; conflicts: number; tooDifferent?: true }

/**
 * Most line insertions plus removals matched one by one between two texts (Myers). Two small changes far apart in a
 * 20,000-line Doc cost a few edits; the memory is about this number squared over two, the time this number times the length.
 */
const MAX_EDITS = 2_000

type LineMatch = { match: Int32Array; complete: boolean }

/**
 * For each line of `a`, the index of the line of `b` it is matched with in a shortest edit script (Myers' O(ND) diff on
 * interned lines), or -1. The matched pairs are in order on both sides. Past `MAX_EDITS` only the common start and end
 * are matched and `complete` is false.
 */
export function matchLines(a: string[], b: string[]): LineMatch {
  const match = new Int32Array(a.length).fill(-1)
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) {
    match[start] = start
    start++
  }
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
    match[endA] = endB
  }
  const n = endA - start
  const m = endB - start
  if (n === 0 || m === 0) return { match, complete: true }
  // Lines become numbers once, so the inner loop compares integers.
  const ids = new Map<string, number>()
  const intern = (line: string) => {
    let id = ids.get(line)
    if (id === undefined) {
      id = ids.size
      ids.set(line, id)
    }
    return id
  }
  const A = Int32Array.from({ length: n }, (_, i) => intern(a[start + i]!))
  const B = Int32Array.from({ length: m }, (_, j) => intern(b[start + j]!))
  const max = Math.min(n + m, MAX_EDITS)
  const offset = max + 1
  const v = new Int32Array(2 * max + 3)
  // trace[d]: the furthest x on diagonals -d-1..d+1 before step d, for walking back.
  const trace: Int32Array[] = []
  let found = -1
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2))
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1
      let y = x - k
      while (x < n && y < m && A[x] === B[y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        found = d
        break
      }
    }
  }
  if (found < 0) return { match, complete: false }
  let x = n
  let y = m
  for (let d = found; d > 0; d--) {
    const before = trace[d]!
    const at = (k: number) => before[k + d + 1]!
    const k = x - y
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1
    const prevX = at(prevK)
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      x--
      y--
      match[start + x] = start + y
    }
    x = prevX
    y = prevY
  }
  while (x > 0 && y > 0) {
    x--
    y--
    match[start + x] = start + y
  }
  return { match, complete: true }
}

/** The matched line pairs of two texts given as lines (see `matchLines`); unmatched lines are -1. */
export function lineMatch(a: string[], b: string[]): Int32Array {
  return matchLines(a, b).match
}

const same = (x: string[], y: string[]) => x.length === y.length && x.every((line, index) => line === y[index])

export function mergeText(base: string, mine: string, theirs: string, labels: MergeLabels): MergeResult {
  const o = base.split('\n')
  const a = mine.split('\n')
  const b = theirs.split('\n')
  const matchA = matchLines(o, a)
  const matchB = matchLines(o, b)
  const toA = matchA.match
  const toB = matchB.match
  const out: string[] = []
  let conflicts = 0
  let i = 0
  let ia = 0
  let ib = 0
  const chunk = (endO: number, endA: number, endB: number) => {
    const co = o.slice(i, endO)
    const ca = a.slice(ia, endA)
    const cb = b.slice(ib, endB)
    if (same(ca, co)) out.push(...cb)
    else if (same(cb, co) || same(ca, cb)) out.push(...ca)
    else {
      // Lines both sides wrote the same around the change are not part of the disagreement.
      let head = 0
      while (head < ca.length && head < cb.length && ca[head] === cb[head]) head++
      let tail = 0
      while (tail < ca.length - head && tail < cb.length - head && ca[ca.length - 1 - tail] === cb[cb.length - 1 - tail]) tail++
      out.push(...ca.slice(0, head), labels.mine, ...ca.slice(head, ca.length - tail), labels.middle, ...cb.slice(head, cb.length - tail), labels.theirs, ...ca.slice(ca.length - tail))
      conflicts++
    }
  }
  while (i < o.length) {
    // The next line of the base that both sides still have, in order.
    let j = i
    while (j < o.length && !(toA[j]! >= ia && toB[j]! >= ib)) j++
    if (j === o.length) break
    if (j > i || toA[j] !== ia || toB[j] !== ib) chunk(j, toA[j]!, toB[j]!)
    out.push(o[j]!)
    i = j + 1
    ia = toA[j]! + 1
    ib = toB[j]! + 1
  }
  chunk(o.length, a.length, b.length)
  const tooDifferent = !matchA.complete || !matchB.complete
  return { text: out.join('\n'), conflicts, ...(tooDifferent ? { tooDifferent: true as const } : {}) }
}

/** The text still holds a disagreement the person has not settled. */
export function hasMarkers(text: string, labels: MergeLabels): boolean {
  return text.split('\n').some((line) => line === labels.mine || line === labels.theirs)
}

/**
 * The marker lines that open the parts still to settle ("<<<<<<< mine"), and how many there are; when only closing lines
 * are left (the person deleted the opening ones), those are counted instead.
 */
export function markedParts(text: string, labels: MergeLabels): { lines: string[]; count: number } {
  const lines = text.split('\n')
  const mine = lines.filter((line) => line === labels.mine).length
  if (mine > 0) return { lines: [labels.mine], count: mine }
  return { lines: [labels.theirs], count: lines.filter((line) => line === labels.theirs).length }
}

/** For each line of `text`, whether `other` lacks it (for marking the differences in a side-by-side view). */
export function lineChanges(text: string, other: string): boolean[] {
  return Array.from(matchLines(text.split('\n'), other.split('\n')).match, (index) => index < 0)
}
