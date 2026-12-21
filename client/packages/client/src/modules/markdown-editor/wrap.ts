import { inFence, type EditState } from './format'

/**
 * Typing an opening bracket, a quote or a backtick over a selection wraps it instead of replacing it (PFI-179). The result is
 * one edit for `applyState`, so one undo step restores the text and the selection of before, and one redo applies it again.
 * The selection stays on the text that was wrapped, in the direction it was made.
 *
 * Reference tokens (`[@name](penfii:user/…)`, a Ticket, Doc or file link, a restricted link) are one piece: a selection that
 * starts or ends inside one is left exactly as it is (the typed character is swallowed, nothing else happens), and a
 * backtick over a selection that holds one is too, because code would stop the reference from resolving. A whole token may
 * be wrapped by a bracket or a quote; its canonical value is untouched.
 */
export type Wrap = { kind: 'wrap'; state: EditState } | { kind: 'keep' }

const PAIRS: Record<string, string> = { '(': ')', '[': ']', '{': '}', '"': '"', "'": "'", '“': '”', '‘': '’' }

/** A link or picture whose address is one of the references the Editor keeps whole (names.ts shows the label, the value keeps the id). */
const TOKEN = /!?\[(?:[^[\]\\\n]|\\.)*\]\(penfii:(?:user|ticket|doc|file|restricted)\/[A-Za-z0-9_-]+\)/g

function tokens(value: string): Array<{ from: number; to: number }> {
  if (!value.includes('penfii:')) return []
  return [...value.matchAll(TOKEN)].map((match) => ({ from: match.index, to: match.index + match[0].length }))
}

/** The longest run of backticks in `text`. */
function longestRun(text: string): number {
  let longest = 0
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length)
  return longest
}

/** Whether `typed` is a character that wraps a selection. */
export const wrapsSelection = (typed: string): boolean => typed === '`' || typed in PAIRS

/**
 * What typing `typed` over the selection of `state` does: `null` when it is an ordinary keystroke (no selection, or a
 * character that does not wrap), `keep` when nothing may change, otherwise the wrapped text with the inner selection.
 */
export function wrapSelection(state: EditState, typed: string): Wrap | null {
  const { value, start, end } = state
  if (start === end || !wrapsSelection(typed)) return null
  const range = tokens(value)
  const bisects = range.some((token) => (start > token.from && start < token.to) || (end > token.from && end < token.to))
  if (bisects) return { kind: 'keep' }
  const body = value.slice(start, end)
  const direction = state.direction
  const result = (text: string, from: number): Wrap => ({
    kind: 'wrap',
    state: { value: value.slice(0, start) + text + value.slice(end), start: from, end: from + body.length, direction },
  })

  const close = PAIRS[typed]
  if (close !== undefined) return result(typed + body + close, start + typed.length)

  // A backtick. Code would hide a reference from the reader and from the server's resolver.
  if (range.some((token) => token.from < end && token.to > start)) return { kind: 'keep' }
  const run = longestRun(body)
  if (!body.includes('\n')) {
    const delimiter = '`'.repeat(run + 1)
    // A body that starts or ends with a backtick needs a space against the delimiter; so does one that starts and ends with a
    // space (CommonMark takes one space off each side of such a span), or its spaces would be lost.
    const pad = body.startsWith('`') || body.endsWith('`') || (body.startsWith(' ') && body.endsWith(' ') && body.trim() !== '') ? ' ' : ''
    return result(delimiter + pad + body + pad + delimiter, start + delimiter.length + pad.length)
  }
  // Several lines are a fenced block, which cannot sit inside another one.
  if (inFence(value.slice(0, start), start)) return { kind: 'keep' }
  const fence = '`'.repeat(Math.max(3, run + 1))
  const lead = start === 0 || value[start - 1] === '\n' ? '' : '\n'
  const before = body.endsWith('\n') ? '' : '\n'
  const tail = end === value.length || value[end] === '\n' ? '' : '\n'
  return result(`${lead}${fence}\n${body}${before}${fence}${tail}`, start + lead.length + fence.length + 1)
}
