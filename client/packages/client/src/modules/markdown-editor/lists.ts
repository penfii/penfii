import { inFence, lineEnd, lineStart, type EditState } from './format'

// List continuation and indent for the Enter / Tab keys. Pure: the caller applies the result as one edit, so one undo reverts one step.

const ITEM = /^(\s*)((?:>[ \t]?)+|[-*+] \[[ xX]\][ \t]|[-*+][ \t]|\d{1,9}[.)][ \t])(.*)$/

type Item = { indent: string; marker: string; rest: string }

function parse(line: string): Item | null {
  const match = ITEM.exec(line)
  return match ? { indent: match[1]!, marker: match[2]!, rest: match[3]! } : null
}

/** The marker the next line starts with: a task is unchecked again, a number goes up by one, a quote keeps its depth. */
function nextMarker(marker: string): string {
  if (/^[-*+] \[[ xX]\]/.test(marker)) return `${marker[0]} [ ] `
  const ordered = /^(\d{1,9})([.)])/.exec(marker)
  if (ordered) return `${Number(ordered[1]) + 1}${ordered[2]} `
  if (marker.startsWith('>')) return marker.endsWith(' ') ? marker : `${marker} `
  return marker
}

/**
 * Enter where Enter makes a newline. Returns the new state, or null when the caret is not in a list item or quote
 * (the browser's own newline then runs). On an empty item the marker is removed, which ends the list.
 */
export function continueList(state: EditState): EditState | null {
  const { value, start, end } = state
  if (start !== end || inFence(value, start)) return null
  const from = lineStart(value, start)
  const line = value.slice(from, lineEnd(value, start))
  const item = parse(line)
  if (!item) return null
  const markerEnd = from + item.indent.length + item.marker.length
  if (start < markerEnd) return null // caret inside the marker or the indent: a plain newline
  if (item.rest.trim() === '' && start >= from + line.length) {
    const next = value.slice(0, from) + value.slice(from + line.length)
    return { value: next, start: from, end: from }
  }
  const insert = `\n${item.indent}${nextMarker(item.marker)}`
  const tail = value.slice(start)
  // A caret in the middle splits the item; the text after it moves to the new item.
  const next = value.slice(0, start) + insert + tail
  const caret = start + insert.length
  return { value: next, start: caret, end: caret }
}

const unitOf = (item: Item) => (/^\d/.test(item.marker) ? item.marker.length : 2)

/** The list items above a line, nearest first, up to the first line that is neither an item, blank nor indented text. */
function itemsAbove(lines: string[]): Item[] {
  const found: Item[] = []
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!
    const item = parse(line)
    if (item && !item.marker.startsWith('>')) found.push(item)
    else if (line.trim() !== '' && !/^\s/.test(line)) break
  }
  return found
}

/**
 * The number an ordered item gets at `indent`: one more than the item above at that indent in the same list, else 1. A
 * nested list that does not start at 1 cannot interrupt the text of the item above, so it would not render as a list (CC-05).
 */
function numberAt(above: Item[], indent: number): number {
  for (const item of above) {
    if (item.indent.length < indent) break
    if (item.indent.length === indent) {
      const number = /^(\d{1,9})[.)]/.exec(item.marker)
      return number ? Number(number[1]) + 1 : 1
    }
  }
  return 1
}

/** Where a moved item goes: under the text of the item above (Tab), or level with the item it was under (Shift+Tab). */
function movedIndent(item: Item, above: Item[], outdent: boolean): number | null {
  const indent = item.indent.length
  if (outdent) {
    const parent = above.find((other) => other.indent.length < indent)
    if (parent) return parent.indent.length
    const spaces = /^ */.exec(item.indent)![0].length // only spaces: a tab is left alone
    return spaces > 0 ? indent - Math.min(unitOf(item), spaces) : null
  }
  const parent = above.find((other) => other.indent.length <= indent)
  if (parent && parent.indent.length === indent) return indent + parent.marker.length
  return indent + unitOf(item)
}

/**
 * Tab / Shift+Tab on list items of the selected lines. Null when no selected line is a list item (Tab then keeps its
 * normal job of moving focus). A quote line is not indented. A numbered item is numbered again for the list it joins.
 */
export function indentList(state: EditState, outdent: boolean): EditState | null {
  const { value, start, end } = state
  if (inFence(value, start)) return null
  const first = lineStart(value, start)
  const last = lineEnd(value, end > start && value[end - 1] === '\n' ? end - 1 : end)
  const lines = value.slice(first, last).split('\n')
  const before = value.slice(0, first).split('\n').slice(0, -1)
  let changed = false
  let startShift = 0
  let endShift = 0
  let offset = first
  const out: string[] = []
  for (const line of lines) {
    const item = parse(line)
    const lineFrom = offset
    offset += line.length + 1
    const target = item && !item.marker.startsWith('>') ? movedIndent(item, itemsAbove([...before, ...out]), outdent) : null
    if (!item || target === null || target === item.indent.length) { out.push(line); continue }
    const ordered = /^\d{1,9}([.)])/.exec(item.marker)
    const marker = ordered ? `${String(numberAt(itemsAbove([...before, ...out]), target))}${ordered[1]!}${item.marker.slice(ordered[0].length)}` : item.marker
    const next = ' '.repeat(target) + marker + item.rest
    const delta = next.length - line.length
    changed = true
    if (start >= lineFrom) startShift += delta
    if (end >= lineFrom) endShift += delta
    out.push(next)
  }
  if (!changed) return outdent && lines.some((l) => parse(l) && !parse(l)!.marker.startsWith('>')) ? { value, start, end } : null
  const nextValue = value.slice(0, first) + out.join('\n') + value.slice(last)
  const clamp = (n: number) => Math.max(first, n)
  return { value: nextValue, start: clamp(start + startShift), end: clamp(end + endShift) }
}
