import { describe, expect, it } from 'vitest'
import { shortLength, shortState, shortText } from './shortCount'

describe('shortLength counts as the server does (trim as Rust trims, one per Unicode scalar)', () => {
  it.each([
    ['Korean syllables', '한국어', 3],
    ['an emoji', '👍', 1],
    ['an emoji with a skin tone', '👍🏽', 2],
    ['a ZWJ family', '👨‍👩‍👧‍👦', 7],
    ['a combining mark', 'é', 2],
    ['Markdown markup', '**굵게** `x`', 10],
    ['a line break', 'a\nb', 3],
    ['a CRLF line break', 'a\r\nb', 4],
    ['spaces around', '  ab \n\t', 2],
    ['an ideographic space around', '　ab　', 2],
    ['U+0085 around (Rust trims it, JavaScript does not)', '\u0085ab\u0085', 2],
    ['U+FEFF around (JavaScript trims it, Rust does not)', '﻿ab﻿', 4],
    ['blank', ' \n ', 0],
  ])('%s', (_name, text, expected) => {
    expect(shortLength(text)).toBe(expected)
  })

  it('keeps everything inside the text, trims only its ends', () => {
    expect(shortText('  a \n b  ')).toBe('a \n b')
    expect(shortText('﻿a')).toBe('﻿a')
  })
})

describe('shortState', () => {
  it('is near from the last tenth of the limit, the limit itself included, and over past it', () => {
    expect(shortState(449, 500)).toBe('normal')
    expect(shortState(450, 500)).toBe('near')
    expect(shortState(500, 500)).toBe('near')
    expect(shortState(501, 500)).toBe('over')
    expect(shortState(1799, 2000)).toBe('normal')
    expect(shortState(1800, 2000)).toBe('near')
    expect(shortState(0, 500)).toBe('normal')
  })
})
