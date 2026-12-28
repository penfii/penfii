import { diffReplace, inFence, type EditState } from './format'

/**
 * Moving through a GFM table as in a sheet (CC-08): Tab and Shift+Tab select the next and the previous cell (the
 * delimiter row is passed over), Tab in the last cell and Enter at the end of the last row add a row, and Enter on an
 * empty last row ends the table. Null where the caret is not in a table row: the key keeps its other jobs.
 */
type Line = { from: number; to: number; text: string }
/** The words of a cell (`from`..`to`) and the bars around it (`left`, `right`), as offsets in the text. */
type Cell = { from: number; to: number; left: number; right: number }

const DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/
const isRow = (text: string) => /^\s*\|.*\|\s*$/.test(text)

function linesOf(value: string): Line[] {
  const out: Line[] = []
  let from = 0
  for (const text of value.split('\n')) {
    out.push({ from, to: from + text.length, text })
    from += text.length + 1
  }
  return out
}

/** The rows of the table around line `index` (header, delimiter, body), or null when that line is not in one. */
function tableAround(lines: Line[], index: number): { first: number; last: number } | null {
  if (!isRow(lines[index]!.text)) return null
  let first = index
  while (first > 0 && isRow(lines[first - 1]!.text)) first -= 1
  let last = index
  while (last < lines.length - 1 && isRow(lines[last + 1]!.text)) last += 1
  if (last === first || !DELIMITER.test(lines[first + 1]!.text)) return null
  return { first, last }
}

/** The cells of a row: between unescaped bars, the words without the spaces around them. */
function cellsOf(line: Line): Cell[] {
  const bars: number[] = []
  for (let i = 0; i < line.text.length; i += 1) {
    if (line.text[i] !== '|') continue
    let slashes = 0
    for (let j = i - 1; j >= 0 && line.text[j] === '\\'; j -= 1) slashes += 1
    if (slashes % 2 === 0) bars.push(i)
  }
  const cells: Cell[] = []
  for (let k = 0; k + 1 < bars.length; k += 1) {
    let from = bars[k]! + 1
    let to = bars[k + 1]!
    while (from < to && line.text[from] === ' ') from += 1
    while (to > from && line.text[to - 1] === ' ') to -= 1
    // An empty cell: the caret goes after the space that follows the bar.
    if (from === to) from = to = Math.min(bars[k]! + 2, bars[k + 1]!)
    cells.push({ from: line.from + from, to: line.from + to, left: line.from + bars[k]!, right: line.from + bars[k + 1]! })
  }
  return cells
}

const emptyRow = (columns: number) => `|${'  |'.repeat(columns)}`

function where(state: EditState) {
  if (inFence(state.value, state.start)) return null
  const lines = linesOf(state.value)
  const index = lines.findIndex((line) => state.start >= line.from && state.start <= line.to)
  if (index === -1) return null
  const table = tableAround(lines, index)
  return table && index !== table.first + 1 ? { lines, index, table } : null
}

/** A table move; `added` is the offset of the row line the move wrote, where it wrote one. */
export type TableMove = EditState & { added?: number }

export function tableTab(state: EditState, back: boolean): TableMove | null {
  const found = where(state)
  if (!found) return null
  const { lines, index, table } = found
  const rows = [] as Array<{ index: number; cells: Cell[] }>
  for (let i = table.first; i <= table.last; i += 1) if (i !== table.first + 1) rows.push({ index: i, cells: cellsOf(lines[i]!) })
  const all = rows.flatMap((row) => row.cells)
  const current = rows.find((row) => row.index === index)!.cells
  const inside = current.findIndex((c) => state.start > c.left && state.start <= c.right)
  const position = inside !== -1 ? inside : state.start <= current[0]!.left ? 0 : current.length - 1
  const flat = all.indexOf(current[position]!)
  const target = flat + (back ? -1 : 1)
  if (target < 0) return null
  if (target < all.length) return { value: state.value, start: all[target]!.from, end: all[target]!.to }
  // Past the last cell: a new row, as wide as the header.
  const end = lines[table.last]!.to
  const row = emptyRow(rows[0]!.cells.length)
  const caret = end + 1 + 2
  return { value: `${state.value.slice(0, end)}\n${row}${state.value.slice(end)}`, start: caret, end: caret, added: end + 1 }
}

export function tableEnter(state: EditState): TableMove | null {
  if (state.start !== state.end) return null
  const found = where(state)
  if (!found) return null
  const { lines, index, table } = found
  const line = lines[index]!
  if (index !== table.last) return null
  const empty = cellsOf(line).every((c) => c.from === c.to)
  // The row the first Enter added has the caret in its first cell, not at its end: an empty row is left from anywhere in it.
  if (state.start !== line.to && !empty) return null
  if (empty && index > table.first + 1) {
    // An empty last row ends the table: it is taken away and a blank line follows the table.
    const value = `${state.value.slice(0, line.from)}\n${state.value.slice(line.to)}`
    return { value, start: line.from + 1, end: line.from + 1 }
  }
  const row = emptyRow(cellsOf(lines[table.first]!).length)
  const caret = line.to + 1 + 2
  return { value: `${state.value.slice(0, line.to)}\n${row}${state.value.slice(line.to)}`, start: caret, end: caret, added: line.to + 1 }
}

/**
 * The row the add-row tool wrote in THIS edit (PFI-109): where its line starts and the exact text it wrote. Nothing else is ever
 * armed: a row saved before, pasted, inserted with a table, or written by someone else has no such mark.
 */
export type ArmedRow = { offset: number; text: string }

/** The line of the armed row while it is still what the tool wrote: the last line of its table, every cell empty. Null otherwise. */
export function emptyTrailingRow(value: string, armed: ArmedRow): { from: number; to: number } | null {
  if (inFence(value, armed.offset)) return null
  const lines = linesOf(value)
  const index = lines.findIndex((line) => line.from === armed.offset)
  if (index === -1) return null
  const line = lines[index]!
  // The tool's own text, and nothing typed into it: no character, not even a space more or less.
  if (line.text !== armed.text || !/^\|(  \|)+$/.test(line.text)) return null
  const table = tableAround(lines, index)
  if (!table || index !== table.last || index <= table.first + 1) return null
  if (cellsOf(line).length !== cellsOf(lines[table.first]!).length) return null
  return { from: line.from, to: line.to }
}

/** The text without that row's line and its line break; every other byte stays. The caret goes to the end of the line above. */
export function removeRow(value: string, armed: ArmedRow): EditState | null {
  const row = emptyTrailingRow(value, armed)
  if (!row) return null
  const caret = row.from - 1
  return { value: `${value.slice(0, caret)}${value.slice(row.to)}`, start: caret, end: caret }
}

/** Puts a removed row back (Undo): the line break and the exact text, where it was. */
export function restoreRow(value: string, armed: ArmedRow): EditState | null {
  if (armed.offset < 1 || armed.offset - 1 > value.length) return null
  const at = armed.offset - 1
  const caret = at + 1 + 2
  return { value: `${value.slice(0, at)}\n${armed.text}${value.slice(at)}`, start: caret, end: caret }
}

/**
 * The armed row after the person's own edit of the text (`before` to `after`), still at its line start; null as soon as it is
 * not exactly what the tool wrote, last in its table. An edit above it moves it; an edit in it or below it is judged by the row itself.
 */
export function followArmed(armed: ArmedRow, before: string, after: string): ArmedRow | null {
  const change = diffReplace(before, after)
  const moved = change.to < armed.offset ? { ...armed, offset: armed.offset + change.text.length - (change.to - change.from) } : armed
  return emptyTrailingRow(after, moved) ? moved : null
}
