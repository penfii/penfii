/**
 * How the server counts a short text (`mdbody::short_field`, PFI-106/118): the text is trimmed the way Rust's `str::trim`
 * trims (the Unicode White_Space characters, which are not quite JavaScript's: U+0085 is trimmed and U+FEFF is not), then
 * every Unicode scalar value counts as one, markup and line breaks included. So 한 is 1, 👍 is 1, 👍🏽 is 2, e + U+0301 is 2.
 */
const WHITE_SPACE = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000'
const EDGES = new RegExp(`^[${WHITE_SPACE}]+|[${WHITE_SPACE}]+$`, 'gu')

/** The text as the server keeps it: trimmed as Rust trims. A host sends this, so what is sent is what was counted. */
export function shortText(text: string): string {
  return text.replace(EDGES, '')
}

/** Characters as the server counts them (after its trim). */
export function shortLength(text: string): number {
  let count = 0
  for (const _ of shortText(text)) count += 1
  return count
}

export type ShortState = 'normal' | 'near' | 'over'

/** `near` within the last tenth of the limit (450 of 500), the limit itself included; `over` past it. */
export function shortState(length: number, max: number): ShortState {
  if (length > max) return 'over'
  return max - length <= Math.floor(max / 10) ? 'near' : 'normal'
}
