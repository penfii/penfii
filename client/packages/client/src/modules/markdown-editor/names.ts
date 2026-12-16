/**
 * Names in the writing box (M38). The stored form of a person, Ticket or Doc link has a neutral label (CONTRACT.md 2.2:
 * `[@](penfii:user/<id>)`, `[#](penfii:ticket/<id>)`, `[doc](penfii:doc/<id>)`). In the textarea the writer sees whom
 * and what they wrote about instead: `[@박민호](penfii:user/<id>)`, `[#MOB-002 제목](penfii:ticket/<id>)`,
 * `[문서 제목](penfii:doc/<id>)`, with the names this reader may see. Everything that leaves the Editor goes through
 * `toNeutral` first, so a name is never sent, saved or compared.
 *
 * Exact round trip (5.6): `toNeutral(toNamed(x)) === x` for every stored text. Both directions skip the same places,
 * found the same way in either text (a name adds no line, no indent and no backtick): fences, code spans, and, to be
 * safe, any line indented four or more columns and any block that starts with HTML. A link there keeps whatever it has.
 */
export type NamedKind = 'USER' | 'TICKET' | 'DOC'
export type NameOf = (kind: NamedKind, id: string) => string | undefined
/** One label changed at `at` (an offset in the text it was made from). */
export type LabelEdit = { at: number; from: string; to: string }

const NEUTRAL: Record<NamedKind, string> = { USER: '@', TICKET: '#', DOC: 'doc' }
const KIND: Record<string, NamedKind> = { user: 'USER', ticket: 'TICKET', doc: 'DOC' }
// The label holds no unescaped `[`: as in CommonMark, a `[` inside starts the link instead (`a[`` [#](…)` links `[#]`).
const LINK = /\[((?:[^[\]\\\n]|\\.)*)\]\(penfii:(user|ticket|doc)\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\)/g

/**
 * The label the writing box shows: `@name`, `#KEY title`, `title`. Characters that would end the label are escaped. A
 * backtick is shown as an apostrophe: inside a code span an escape is no escape, so a name's backtick could close a span
 * and change what counts as code, and the name could then leave the Editor (review R1). It is display only.
 */
export function namedLabel(kind: NamedKind, name: string): string {
  const words = name.replace(/[\r\n]+/g, ' ').replace(/`/g, "'").replace(/([\\[\]])/g, '\\$1')
  return kind === 'USER' ? `@${words}` : kind === 'TICKET' ? `#${words}` : words
}

type Range = { from: number; to: number }

/** Where nothing is a reference, or might not be: fences, code spans, indented lines, HTML blocks. Sorted, not overlapping. */
function skipped(text: string): Range[] {
  const out: Range[] = []
  const lines = text.split('\n')
  let offset = 0
  let fence: { char: string; size: number } | null = null
  let html = false
  let paragraph: Range | null = null
  const closeParagraph = () => {
    if (paragraph) out.push(...codeSpans(text, paragraph))
    paragraph = null
  }
  for (const line of lines) {
    const from = offset
    const to = offset + line.length
    offset = to + 1
    if (fence) {
      out.push({ from, to })
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.size) fence = null
      continue
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (open) {
      closeParagraph()
      fence = { char: open[1]![0]!, size: open[1]!.length }
      out.push({ from, to })
      continue
    }
    if (line.trim() === '') {
      closeParagraph()
      html = false
      continue
    }
    if (html || /^ {0,3}<[A-Za-z!/?]/.test(line)) {
      closeParagraph()
      html = true
      out.push({ from, to })
      continue
    }
    if (/^(?: {4}| {0,3}\t)/.test(line)) {
      closeParagraph()
      out.push({ from, to })
      continue
    }
    // A list item, a quote or a heading starts a block of its own: a code span does not reach across it.
    if (/^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)|^ {0,3}>|^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)) closeParagraph()
    paragraph = paragraph ? { from: paragraph.from, to } : { from, to }
  }
  closeParagraph()
  return out.sort((a, b) => a.from - b.from)
}

const escapedAt = (text: string, index: number) => {
  let count = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) count += 1
  return count % 2 === 1
}

/** Code spans of one paragraph: a run of backticks up to the next run of the same length. */
function codeSpans(text: string, within: Range): Range[] {
  const out: Range[] = []
  let i = within.from
  while (i < within.to) {
    if (text[i] !== '`' || escapedAt(text, i)) { i += 1; continue }
    let size = 0
    while (text[i + size] === '`') size += 1
    let j = i + size
    let close = -1
    while (j < within.to) {
      if (text[j] !== '`') { j += 1; continue }
      let run = 0
      while (text[j + run] === '`') run += 1
      if (run === size) { close = j; break }
      j += run
    }
    if (close === -1) { i += size; continue }
    out.push({ from: i, to: close + size })
    i = close + size
  }
  return out
}

function relabel(text: string, label: (kind: NamedKind, id: string, current: string) => string | null): { text: string; edits: LabelEdit[] } {
  if (!text.includes('](penfii:')) return { text, edits: [] }
  const skip = skipped(text)
  const edits: LabelEdit[] = []
  let out = ''
  let last = 0
  let s = 0
  for (const match of text.matchAll(LINK)) {
    const at = match.index
    while (s < skip.length && skip[s]!.to <= at) s += 1
    if (s < skip.length && skip[s]!.from <= at) continue
    if (text[at - 1] === '!' || escapedAt(text, at)) continue
    const current = match[1]!
    const next = label(KIND[match[2]!]!, match[3]!, current)
    if (next === null || next === current) continue
    out += text.slice(last, at + 1) + next
    last = at + 1 + current.length
    edits.push({ at: at + 1, from: current, to: next })
  }
  return { text: edits.length === 0 ? text : out + text.slice(last), edits }
}

/** True where a link is left as it is (code, an indented line, HTML): a pick there is written in the neutral form. */
export function isSkipped(text: string, offset: number): boolean {
  return skipped(text).some((range) => range.from <= offset && offset <= range.to)
}

/** The stored text as the writer sees it: each neutral label this reader can name is named; any other stays as it is. */
export function toNamed(text: string, nameOf: NameOf): { text: string; edits: LabelEdit[] } {
  return relabel(text, (kind, id, current) => {
    if (current !== NEUTRAL[kind]) return null
    const name = nameOf(kind, id)
    return name ? namedLabel(kind, name) : null
  })
}

/** What leaves the Editor: every person, Ticket and Doc link with its neutral label, as the server would store it. */
export function toNeutral(text: string): { text: string; edits: LabelEdit[] } {
  return relabel(text, (kind) => NEUTRAL[kind])
}

/** An offset in the text the edits were made from, in the text they made. Inside a changed label: at its end. */
export function mapOffset(edits: LabelEdit[], offset: number): number {
  let shift = 0
  for (const edit of edits) {
    if (edit.at >= offset) break
    if (edit.at + edit.from.length > offset) return edit.at + shift + edit.to.length
    shift += edit.to.length - edit.from.length
  }
  return offset + shift
}
