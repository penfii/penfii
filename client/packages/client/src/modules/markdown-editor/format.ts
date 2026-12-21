/**
 * The text edits of the Markdown editor, as pure functions of (text, selection). Toolbar buttons, shortcuts and the slash
 * menu all call `runFormat`, so every way into a format does exactly the same thing. The result is applied to the textarea
 * by `applyState` (apply.ts), which turns the difference into one `insertText`, so one undo reverts one format.
 */

export type EditState = { value: string; start: number; end: number; direction?: 'forward' | 'backward' | 'none' }

export type FormatCommand =
  | { kind: 'bold' | 'italic' | 'strike' | 'code' | 'link' | 'bullet' | 'ordered' | 'task' | 'quote' }
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6 }
  | { kind: 'codeBlock'; language?: string }
  | { kind: 'table'; rows?: number; cols?: number }
  | { kind: 'mermaid'; example?: MermaidExample }
  | { kind: 'text'; text: string }

export type MermaidExample = 'flowchart' | 'sequence' | 'class'

/** Words put in the text where nothing was selected. They are the writer's language, so the caller passes them. */
export type FormatLabels = { bold: string; italic: string; strike: string; code: string; link: string; url: string; column: string; heading: string }

export const TABLE_DEFAULT = { rows: 3, cols: 3 } as const
/** Rows count the header row. */
export const TABLE_LIMITS = { minRows: 2, maxRows: 20, minCols: 1, maxCols: 10 } as const

export const MERMAID_EXAMPLES: Record<MermaidExample, string> = {
  flowchart: 'flowchart TD\n  A[Start] --> B{Check}\n  B -->|Yes| C[Done]\n  B -->|No| A',
  sequence: 'sequenceDiagram\n  participant A as Alice\n  participant B as Bob\n  A->>B: Hello\n  B-->>A: Hi',
  class: 'classDiagram\n  class Order {\n    +id\n    +total()\n  }\n  Order --> Customer',
}

/** Italic is written with stars (M37): an underscore inside a word is not emphasis (CommonMark), which Korean hits often. */
const INLINE_MARK = { bold: '**', italic: '*', strike: '~~', code: '`' } as const
type InlineKind = keyof typeof INLINE_MARK

/** How many `char` there are in a row ending at `index` (backward) or starting at it (forward). */
function runOf(value: string, index: number, char: string, forward: boolean): number {
  let n = 0
  if (forward) while (value[index + n] === char) n += 1
  else while (index - n - 1 >= 0 && value[index - n - 1] === char) n += 1
  return n
}

/**
 * The mark of `kind` that sits right around `from`…`to`, or null. Stars are counted as runs: a run of two is bold, of one
 * italic, of three both, so italic never takes a star of a bold mark. Italic also takes the underscore form off.
 */
function markAround(kind: InlineKind, value: string, from: number, to: number): string | null {
  if (kind === 'bold' || kind === 'italic') {
    const before = runOf(value, from, '*', false)
    const after = runOf(value, to, '*', true)
    if (kind === 'bold') return before >= 2 && after >= 2 ? '**' : null
    if (before % 2 === 1 && after % 2 === 1) return '*'
    return value[from - 1] === '_' && value[to] === '_' && value[from - 2] !== '_' && value[to + 1] !== '_' ? '_' : null
  }
  const mark = INLINE_MARK[kind]
  return value.slice(from - mark.length, from) === mark && value.slice(to, to + mark.length) === mark ? mark : null
}

/** Opening marks of `kind` before `index` on its line that are not closed yet: the caret is inside marked words. */
function openBefore(kind: InlineKind, value: string, index: number): boolean {
  const line = value.slice(lineStart(value, index), index)
  if (kind === 'code') return (line.match(/`/g)?.length ?? 0) % 2 === 1
  if (kind === 'strike') return (line.match(/~~/g)?.length ?? 0) % 2 === 1
  const runs = line.match(/\*+/g) ?? []
  const count = kind === 'bold' ? runs.filter((run) => run.length >= 2).length : runs.filter((run) => run.length % 2 === 1).length
  if (kind === 'italic' && count % 2 === 0) return (line.match(/(^|[^\w_])_(?!_)/g)?.length ?? 0) % 2 === 1
  return count % 2 === 1
}

/** The closing mark of `kind` that starts right at `index`, or null. */
function closingAt(kind: InlineKind, value: string, index: number): string | null {
  if (kind === 'bold' || kind === 'italic') {
    const after = runOf(value, index, '*', true)
    if (kind === 'bold' && after >= 2) return '*'.repeat(after)
    if (kind === 'italic' && after % 2 === 1) return '*'.repeat(after)
    return kind === 'italic' && value[index] === '_' ? '_' : null
  }
  const mark = INLINE_MARK[kind]
  return value.slice(index, index + mark.length) === mark ? mark : null
}

export function clampTable(rows: number | undefined, cols: number | undefined): { rows: number; cols: number } {
  const clamp = (n: number | undefined, min: number, max: number, fallback: number) => (n === undefined || !Number.isFinite(n) ? fallback : Math.min(max, Math.max(min, Math.trunc(n))))
  return {
    rows: clamp(rows, TABLE_LIMITS.minRows, TABLE_LIMITS.maxRows, TABLE_DEFAULT.rows),
    cols: clamp(cols, TABLE_LIMITS.minCols, TABLE_LIMITS.maxCols, TABLE_DEFAULT.cols),
  }
}

function lineStart(value: string, index: number): number {
  return value.lastIndexOf('\n', index - 1) + 1
}
function lineEnd(value: string, index: number): number {
  const found = value.indexOf('\n', index)
  return found === -1 ? value.length : found
}

function splice(state: EditState, from: number, to: number, text: string, start: number, end: number): EditState {
  return { value: state.value.slice(0, from) + text + state.value.slice(to), start, end }
}

function inline(state: EditState, kind: InlineKind, placeholder: string): EditState {
  const { value, start, end } = state
  const selected = value.slice(start, end)
  const mark = INLINE_MARK[kind]
  const m = mark.length
  if (start === end) {
    // Empty marks with the caret between them: off again.
    const empty = markAround(kind, value, start, start)
    if (empty) return splice(state, start - empty.length, start + empty.length, '', start - empty.length, start - empty.length)
    // The same key again right before the closing mark of the words being marked: step out, so what comes next is plain (CC-06).
    const closing = closingAt(kind, value, start)
    if (closing && openBefore(kind, value, start)) return { value, start: start + closing.length, end: start + closing.length }
    return splice(state, start, end, mark + placeholder + mark, start + m, start + m + placeholder.length)
  }
  // The marks sit just around the selection: take them off.
  const around = markAround(kind, value, start, end)
  if (around) return splice(state, start - around.length, end + around.length, selected, start - around.length, end - around.length)
  // The marks are part of the selection: take them off.
  for (const inner of kind === 'italic' ? ['*', '_'] : [mark]) {
    const w = inner.length
    if (selected.length >= 2 * w && selected.startsWith(inner) && selected.endsWith(inner) && markAround(kind, value, start + w, end - w) === inner) {
      const text = selected.slice(w, selected.length - w)
      return splice(state, start, end, text, start, start + text.length)
    }
  }
  return splice(state, start, end, mark + selected + mark, start + m, start + m + selected.length)
}

function link(state: EditState, labels: FormatLabels): EditState {
  const { value, start, end } = state
  const selected = value.slice(start, end)
  if (selected.length === 0) {
    const text = `[${labels.link}](${labels.url})`
    return splice(state, start, end, text, start + 1, start + 1 + labels.link.length)
  }
  if (/^(https?:\/\/|mailto:)\S+$/i.test(selected)) {
    const text = `[${labels.link}](${selected})`
    return splice(state, start, end, text, start + 1, start + 1 + labels.link.length)
  }
  const text = `[${selected}](${labels.url})`
  const urlStart = start + selected.length + 3
  return splice(state, start, end, text, urlStart, urlStart + labels.url.length)
}

const PREFIXES = {
  bullet: /^(\s*)[-*+] (?!\[[ xX]\] )/,
  task: /^(\s*)[-*+] \[[ xX]\] /,
  ordered: /^(\s*)\d+[.)] /,
  quote: /^(\s*)> ?/,
  heading: /^(#{1,6}) /,
} as const

function lines(state: EditState, apply: (lines: string[]) => string[]): EditState {
  const { value, start, end } = state
  const from = lineStart(value, start)
  // A selection that ends right after a line break does not take the next line.
  const to = lineEnd(value, end > start && value[end - 1] === '\n' ? end - 1 : end)
  const before = value.slice(from, to).split('\n')
  const after = apply(before).join('\n')
  const grew = after.length - (to - from)
  if (start === end) {
    const nextStart = Math.max(from, start + (after.length - (to - from)))
    return splice(state, from, to, after, nextStart, nextStart)
  }
  return splice(state, from, to, after, from, to + grew)
}

function prefixed(state: EditState, kind: 'bullet' | 'task' | 'ordered' | 'quote'): EditState {
  const marker = (index: number) => (kind === 'bullet' ? '- ' : kind === 'task' ? '- [ ] ' : kind === 'quote' ? '> ' : `${index + 1}. `)
  return lines(state, (rows) => {
    const content = rows.filter((row) => row.trim().length > 0)
    const all = content.length > 0 && content.every((row) => PREFIXES[kind].test(row))
    if (all) return rows.map((row) => row.replace(PREFIXES[kind], '$1'))
    let n = 0
    return rows.map((row) => {
      if (row.trim().length === 0 && rows.length > 1) return row
      const bare = row.replace(PREFIXES.bullet, '$1').replace(PREFIXES.task, '$1').replace(PREFIXES.ordered, '$1').replace(PREFIXES.quote, '$1')
      const next = marker(n) + bare.replace(/^\s+/, (space) => space)
      n += 1
      return next
    })
  })
}

function heading(state: EditState, level: number, labels: FormatLabels): EditState {
  const hashes = '#'.repeat(level)
  const { value, start, end } = state
  if (start === end && value.slice(lineStart(value, start), lineEnd(value, start)).trim() === '') {
    const from = lineStart(value, start)
    return splice(state, from, lineEnd(value, start), `${hashes} ${labels.heading}`, from + level + 1, from + level + 1 + labels.heading.length)
  }
  return lines(state, (rows) =>
    rows.map((row) => {
      const match = PREFIXES.heading.exec(row)
      if (match && match[1] === hashes) return row.slice(match[0].length)
      return `${hashes} ${match ? row.slice(match[0].length) : row}`
    }),
  )
}

/** Puts a block on lines of its own, with a blank line before it and the caret where `caret` says (offset into `block`). */
function block(state: EditState, text: string, caretFrom: number, caretTo: number): EditState {
  const { value, start, end } = state
  const before = value.slice(0, start)
  const lead = before === '' || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n'
  const tail = value.slice(end).startsWith('\n') ? '' : '\n'
  const base = start + lead.length
  return splice(state, start, end, lead + text + tail, base + caretFrom, base + caretTo)
}

export function codeFence(language = ''): string {
  return '```' + language
}

function codeBlock(state: EditState, language: string | undefined): EditState {
  const { value, start, end } = state
  const open = codeFence(language ?? '')
  if (start !== end) {
    const from = lineStart(value, start)
    const to = lineEnd(value, end)
    const above = value.slice(0, Math.max(0, from - 1)).split('\n').pop() ?? ''
    const below = value.slice(to + 1).split('\n')[0] ?? ''
    // Already fenced on both sides: take the fence off.
    if (from > 0 && /^```/.test(above) && /^```\s*$/.test(below)) {
      const aboveStart = lineStart(value, from - 1)
      const belowEnd = lineEnd(value, to + 1)
      const inner = value.slice(from, to)
      return splice(state, aboveStart, belowEnd, inner, aboveStart, aboveStart + inner.length)
    }
    const inner = value.slice(from, to)
    const text = `${open}\n${inner}\n\`\`\``
    return splice(state, from, to, text, from + open.length + 1, from + open.length + 1 + inner.length)
  }
  return block(state, `${open}\n\n\`\`\``, open.length + 1, open.length + 1)
}

function table(state: EditState, rowsWanted: number | undefined, colsWanted: number | undefined, labels: FormatLabels): EditState {
  const { rows, cols } = clampTable(rowsWanted, colsWanted)
  const names = Array.from({ length: cols }, (_, i) => `${labels.column} ${i + 1}`)
  const head = `| ${names.join(' | ')} |`
  const rule = `| ${names.map(() => '---').join(' | ')} |`
  const empty = `| ${names.map(() => ' ').join(' | ')} |`
  const body = Array.from({ length: rows - 1 }, () => empty)
  return block(state, [head, rule, ...body].join('\n'), 2, 2 + names[0]!.length)
}

function mermaid(state: EditState, example: MermaidExample | undefined): EditState {
  const code = MERMAID_EXAMPLES[example ?? 'flowchart']
  const open = '```mermaid\n'
  return block(state, `${open}${code}\n\`\`\``, open.length, open.length + code.length)
}

export function runFormat(command: FormatCommand, state: EditState, labels: FormatLabels): EditState {
  switch (command.kind) {
    case 'bold':
    case 'italic':
    case 'strike':
    case 'code':
      return inline(state, command.kind, labels[command.kind])
    case 'link':
      return link(state, labels)
    case 'bullet':
    case 'ordered':
    case 'task':
    case 'quote':
      return prefixed(state, command.kind)
    case 'heading':
      return heading(state, command.level, labels)
    case 'codeBlock':
      return codeBlock(state, command.language)
    case 'table':
      return table(state, command.rows, command.cols, labels)
    case 'mermaid':
      return mermaid(state, command.example)
    case 'text':
      return splice(state, state.start, state.end, command.text, state.start + command.text.length, state.start + command.text.length)
  }
}

/** Whether `kind` is switched on at the selection (for aria-pressed): the marks are right around or in the selection, or the line has the prefix. */
export function isActive(kind: FormatCommand['kind'], state: EditState): boolean {
  const { value, start, end } = state
  if (kind === 'bold' || kind === 'italic' || kind === 'strike' || kind === 'code') {
    if (markAround(kind, value, start, end)) return true
    // A caret inside marked words of its line (CC-20): the button shows the mark is on.
    return start === end && openBefore(kind, value, start) && value.slice(start, lineEnd(value, start)).includes(kind === 'italic' && !value.slice(lineStart(value, start), start).includes('*') ? '_' : INLINE_MARK[kind])
  }
  if (kind === 'bullet' || kind === 'task' || kind === 'ordered' || kind === 'quote') {
    return PREFIXES[kind].test(value.slice(lineStart(value, start), lineEnd(value, start)))
  }
  return false
}

/**
 * The smallest single replacement that turns `before` into `after`: what is replaced in `before` and the text put there.
 * Applying that one replacement (not the whole value) is what lets the browser keep a single, small undo step.
 */
export function diffReplace(before: string, after: string): { from: number; to: number; text: string } {
  let prefix = 0
  const max = Math.min(before.length, after.length)
  while (prefix < max && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix += 1
  // Never split a surrogate pair (an emoji) between the kept part and the replaced part.
  if (prefix > 0 && isHigh(before.charCodeAt(prefix - 1))) prefix -= 1
  let suffix = 0
  while (suffix < max - prefix && before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)) suffix += 1
  if (suffix > 0 && isLow(after.charCodeAt(after.length - suffix))) suffix -= 1
  return { from: prefix, to: before.length - suffix, text: after.slice(prefix, after.length - suffix) }
}
const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff

/** True while `index` is inside an open fenced code block (a ``` or ~~~ line above it that has not been closed). */
export function inFence(value: string, index: number): boolean {
  let open: string | null = null
  const upTo = value.slice(0, lineEnd(value, index))
  for (const line of upTo.split('\n')) {
    const match = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (!match) continue
    const mark = match[1]!
    if (open === null) open = mark
    else if (mark[0] === open[0] && mark.length >= open.length && line.trim() === mark) open = null
  }
  return open !== null
}

/** True while `index` is inside an inline code span of its own line (an odd number of backticks before it). */
export function inInlineCode(value: string, index: number): boolean {
  const line = value.slice(lineStart(value, index), index)
  return (line.match(/`/g)?.length ?? 0) % 2 === 1
}

export { lineStart, lineEnd }

/**
 * Tab in the words of a link whose address is still the placeholder (`[words|](https://)`): the address to select, so
 * the writer types it next instead of leaving the field (CC-07). Null anywhere else, where Tab keeps its own job.
 */
export function linkAddress(value: string, start: number, end: number, placeholder: string): { start: number; end: number } | null {
  let open = start - 1
  while (open >= 0 && value[open] !== '[' && value[open] !== ']' && value[open] !== '\n') open -= 1
  if (open < 0 || value[open] !== '[') return null
  let close = end
  while (close < value.length && value[close] !== ']' && value[close] !== '[' && value[close] !== '\n') close += 1
  if (value[close] !== ']' || !value.startsWith(`](${placeholder})`, close)) return null
  return { start: close + 2, end: close + 2 + placeholder.length }
}

/** Where the writing starts in an inserted template (CC-25): the first blank to fill (`일시: `, an empty item), else its start. */
export function templateCaret(text: string): number {
  const blank = /(?:: |^[ \t]*(?:[-*+]|\d{1,9}[.)])(?: \[ \])? )$/m.exec(text)
  return blank ? blank.index + blank[0].length : 0
}
