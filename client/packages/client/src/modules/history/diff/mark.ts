import { matchLines } from '../../markdown-editor/mergeText'
import { splitWords } from './words'

/**
 * Steps on the drawn tree that mark the words another text does not have (PFI-347): `ins` for what is new, `del` for what
 * is gone. `old` marks the older side, `new` the newer, `both` shows the newer with what is gone put back in its place.
 */
export type MarkSide = 'old' | 'new' | 'both'

type Node = { type: string; tagName?: string; value?: string; children?: Node[]; properties?: Record<string, unknown> }

type Word = { node: Node; from: number; to: number; text: string }

const isWord = (part: string) => part.trim() !== ''
const element = (tagName: string, children: Node[], properties: Record<string, unknown> = {}): Node => ({ type: 'element', tagName, properties, children })
const textNode = (value: string): Node => ({ type: 'text', value })

function textsIn(node: Node, out: Node[] = []): Node[] {
  if (node.type === 'text') out.push(node)
  else for (const child of node.children ?? []) textsIn(child, out)
  return out
}

/** Marks the words under `root` against the words of `other`. */
function markUnder(root: Node, other: string, side: MarkSide): void {
  const texts = textsIn(root)
  const words: Word[] = []
  for (const node of texts) {
    let at = 0
    for (const part of splitWords(node.value!)) {
      if (isWord(part)) words.push({ node, from: at, to: at + part.length, text: part })
      at += part.length
    }
  }
  const theirs = splitWords(other)
  const spots = theirs.flatMap((part, index) => (isWord(part) ? [index] : []))
  const { match } = matchLines(words.map((word) => word.text), spots.map((index) => theirs[index]!))
  /** What is put in front of a word of this tree: the words only the other text has, up to the next shared one. */
  const gone = new Map<number, string>()
  if (side === 'both') {
    let next = 0
    for (let at = 0; at <= words.length; at++) {
      const to = at === words.length ? spots.length : match[at]!
      if (to < 0) continue
      if (to > next) {
        // In front of the first new word of this gap, so that what went comes before what came.
        let first = at
        while (first > 0 && match[first - 1]! < 0) first--
        gone.set(first, theirs.slice(spots[next]!, spots[to - 1]! + 1).join(''))
      }
      next = to + 1
    }
  }
  const tag = side === 'old' ? 'del' : 'ins'
  const replaced = new Map<Node, Node[]>()
  for (const node of texts) {
    const value = node.value!
    const own = words.flatMap((word, index) => (word.node === node ? [{ ...word, index }] : []))
    const parts: Node[] = []
    let done = 0
    for (let i = 0; i < own.length; i++) {
      const word = own[i]!
      const before = gone.get(word.index)
      if (before === undefined && match[word.index]! >= 0) continue
      parts.push(textNode(value.slice(done, word.from)))
      done = word.from
      if (before !== undefined) parts.push(element('del', [textNode(before)]), textNode(' '))
      if (match[word.index]! >= 0) continue
      // New words that stand together are one mark.
      let last = i
      while (last + 1 < own.length && match[own[last + 1]!.index]! < 0 && !gone.has(own[last + 1]!.index)) last++
      parts.push(element(tag, [textNode(value.slice(word.from, own[last]!.to))]))
      done = own[last]!.to
      i = last
    }
    const after = gone.get(words.length)
    const final = after !== undefined && words.at(-1)?.node === node
    if (parts.length === 0 && !final) continue
    parts.push(textNode(value.slice(done)))
    if (final) parts.push(textNode(' '), element('del', [textNode(after)]))
    replaced.set(node, parts.filter((part) => part.type !== 'text' || part.value !== ''))
  }
  const put = (node: Node) => {
    if (!node.children) return
    node.children = node.children.flatMap((child) => replaced.get(child) ?? [child])
    for (const child of node.children) if (child.tagName !== 'ins' && child.tagName !== 'del') put(child)
  }
  put(root)
}

export function rehypeMarkWords({ other, side }: { other: string; side: MarkSide }) {
  return (tree: Node) => markUnder(tree, other, side)
}

const rowsUnder = (node: Node, out: Node[] = []): Node[] => {
  if (node.tagName === 'tr') out.push(node)
  else for (const child of node.children ?? []) rowsUnder(child, out)
  return out
}
const cellsOf = (row: Node) => (row.children ?? []).filter((child) => child.tagName === 'td' || child.tagName === 'th')
const textOf = (node: Node) => textsIn(node).map((text) => text.value).join('').trim()

/** The same for a table with as many columns as the other one: only the cells that changed are marked. */
export function rehypeMarkCells({ cells, side }: { cells: string[][]; side: MarkSide }) {
  return (tree: Node) => {
    const rows = rowsUnder(tree)
    const own = rows.map((row) => cellsOf(row).map(textOf))
    const { match } = matchLines(own.map((row) => row.join('\t')), cells.map((row) => row.join('\t')))
    const mine = side === 'old' ? 'del' : 'ins'
    const whole = (row: Node) => { row.properties = { ...row.properties, className: [`diff-table-${mine === 'del' ? 'del' : 'add'}`] } }
    const removed = new Map<Node, Node[]>()
    let next = 0
    let from = 0
    for (let at = 0; at <= rows.length; at++) {
      const to = at === rows.length ? cells.length : match[at]!
      if (to < 0) continue
      const here = rows.slice(from, at)
      const there = cells.slice(next, to)
      for (const [i, row] of here.entries()) {
        const partner = there[i]
        if (!partner) { whole(row); continue }
        cellsOf(row).forEach((cell, n) => markUnder(cell, partner[n] ?? '', side))
      }
      if (side === 'both' && there.length > here.length) {
        const gone = there.slice(here.length).map((row) => element('tr', row.map((value) => element('td', [element('del', [textNode(value)])])), { className: ['diff-table-del'] }))
        const anchor = rows[at] ?? rows.at(-1)!
        removed.set(anchor, gone)
      }
      next = to + 1
      from = at + 1
    }
    const put = (node: Node) => {
      if (!node.children) return
      node.children = node.children.flatMap((child) => {
        const gone = removed.get(child)
        if (!gone) return [child]
        return match[rows.indexOf(child)]! >= 0 ? [...gone, child] : [child, ...gone]
      })
      node.children.forEach(put)
    }
    put(tree)
  }
}
