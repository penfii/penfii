import { inFence, inInlineCode, lineStart } from './format'

/** A menu the text before the caret asks for: `/` commands, `@` mentions and references, `:` emoji. */
export type Trigger = { kind: '/' | '@' | ':'; start: number; query: string }

const FIND = {
  // `@` after a letter is part of a word (an address); it opens at a start, a space, "(" or a quote.
  '@': /(^|[\s("'])@([^\s@]*)$/,
  // `/` opens at the start of a line or after a space, so a path (`a/b`) or an address (`https://`) never opens it.
  // The query may hold one space (`table 4x3`, `code ts`) and no more slashes.
  '/': /(^|\s)\/([^\s/]*(?: [^\s/]*)?)$/,
  // `:` opens after a space or at a start, with two or more name characters: a time (`10:30`) or a scheme never opens it.
  ':': /(^|[\s("'])(:)([\p{L}\p{N}_+-]{2,})$/u,
} as const

export function detectTrigger(value: string, caret: number): Trigger | null {
  const from = lineStart(value, caret)
  const line = value.slice(from, caret)
  if (inFence(value, caret) || inInlineCode(value, caret)) return null
  for (const kind of ['@', '/', ':'] as const) {
    const match = FIND[kind].exec(line)
    if (!match) continue
    const query = kind === ':' ? (match[3] ?? '') : (match[2] ?? '')
    const start = from + match.index + (match[1]?.length ?? 0)
    return { kind, start, query }
  }
  return null
}
