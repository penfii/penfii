import { describe, expect, it } from 'vitest'
import { wrapSelection } from './wrap'

const U = 'penfii:user/0b8a1c5e-3f1d-4a6e-9d2b-7c1e5f3a9b10'
const wrap = (value: string, start: number, end: number, typed: string, direction?: 'forward' | 'backward') => wrapSelection({ value, start, end, direction }, typed)
const done = (value: string, from: string, typed: string) => {
  const start = value.indexOf(from)
  const result = wrap(value, start, start + from.length, typed)
  if (result?.kind !== 'wrap') throw new Error(`not wrapped: ${JSON.stringify(result)}`)
  return { text: result.state.value, selected: result.state.value.slice(result.state.start, result.state.end) }
}

describe('Wrapping a selection (PFI-179)', () => {
  it.each([
    ['(', '(word)'],
    ['[', '[word]'],
    ['{', '{word}'],
    ['"', '"word"'],
    ["'", "'word'"],
    ['“', '“word”'],
  ])('wraps with %s and keeps the word selected', (typed, wrapped) => {
    const { text, selected } = done('a word here', 'word', typed)
    expect(text).toBe(`a ${wrapped} here`)
    expect(selected).toBe('word')
  })

  it('keeps the direction and wraps again on a repeated input', () => {
    const first = wrap('say word', 4, 8, '"', 'backward')
    if (first?.kind !== 'wrap') throw new Error('not wrapped')
    expect(first.state).toMatchObject({ value: 'say "word"', start: 5, end: 9, direction: 'backward' })
    const second = wrapSelection(first.state, '"')
    if (second?.kind !== 'wrap') throw new Error('not wrapped')
    expect(second.state).toMatchObject({ value: 'say ""word""', start: 6, end: 10, direction: 'backward' })
  })

  it('does nothing for no selection, a closing character or a letter', () => {
    expect(wrap('word', 2, 2, '(')).toBeNull()
    expect(wrap('word', 0, 4, ')')).toBeNull()
    expect(wrap('word', 0, 4, 'x')).toBeNull()
    expect(wrap('word', 0, 4, ' ')).toBeNull()
  })

  it('wraps a line in an inline code span, longer than any run inside', () => {
    expect(done('use foo now', 'foo', '`')).toEqual({ text: 'use `foo` now', selected: 'foo' })
    expect(done('use a`b now', 'a`b', '`').text).toBe('use ``a`b`` now')
    expect(done('use a``b`c now', 'a``b`c', '`').text).toBe('use ```a``b`c``` now')
  })

  it('pads the delimiters when the body starts or ends with a backtick, or starts and ends with a space', () => {
    expect(done('x `a y', '`a', '`')).toEqual({ text: 'x `` `a `` y', selected: '`a' })
    expect(done('x a` y', 'a`', '`').text).toBe('x `` a` `` y')
    expect(done('x  a  y', ' a ', '`')).toEqual({ text: 'x `  a  ` y', selected: ' a ' })
    // Only one side with a space is kept as it is, and spaces alone are not stripped.
    expect(done('x a  y', 'a ', '`').text).toBe('x `a ` y')
    expect(done('x   y', '   ', '`').text).toBe('x`   `y')
  })

  it('wraps several lines in a fenced block of its own, longer than any run inside', () => {
    expect(wrap('one\ntwo', 0, 7, '`')).toMatchObject({ state: { value: '```\none\ntwo\n```', start: 4, end: 11 } })
    expect(done('before one\ntwo after', 'one\ntwo', '`').text).toBe('before \n```\none\ntwo\n```\n after')
    expect(done('a\n``b\nc\nd', '``b\nc', '`').text).toBe('a\n```\n``b\nc\n```\nd')
    expect(done('a\n```x\ny\nd', '```x\ny', '`').text).toBe('a\n````\n```x\ny\n````\nd')
  })

  it('does not double a newline the selection already ends with', () => {
    const result = wrap('a\nb\nnext', 0, 4, '`')
    if (result?.kind !== 'wrap') throw new Error('not wrapped')
    expect(result.state.value).toBe('```\na\nb\n```\nnext')
    expect(result.state.value.slice(result.state.start, result.state.end)).toBe('a\nb\n')
  })

  it('leaves a selection that is inside a fenced block alone for several lines', () => {
    expect(wrap('```\nabc\ndef\n```', 4, 11, '`')).toEqual({ kind: 'keep' })
  })

  it('leaves everything alone when a boundary falls inside a reference, and keeps whole references', () => {
    const value = `ask [@Ada Lovelace](${U}) now`
    const open = value.indexOf('[@')
    const close = value.indexOf(')') + 1
    expect(wrap(value, open + 3, close + 2, '"')).toEqual({ kind: 'keep' })
    expect(wrap(value, open - 2, close - 4, '(')).toEqual({ kind: 'keep' })
    const whole = wrap(value, open, close, '(')
    if (whole?.kind !== 'wrap') throw new Error('not wrapped')
    expect(whole.state.value).toBe(`ask ([@Ada Lovelace](${U})) now`)
    expect(whole.state.value.slice(whole.state.start, whole.state.end)).toBe(`[@Ada Lovelace](${U})`)
  })

  it('never wraps a reference in code, in a line or in a block', () => {
    const value = `see [#MOB-2 title](penfii:ticket/0b8a1c5e-3f1d-4a6e-9d2b-7c1e5f3a9b10) there`
    expect(wrap(value, 0, value.length, '`')).toEqual({ kind: 'keep' })
    expect(wrap(`${value}\nnext`, 0, value.length + 5, '`')).toEqual({ kind: 'keep' })
    expect(wrap(`[restricted](penfii:restricted/abcdEFGH1234)\nx`, 0, 44, '`')).toEqual({ kind: 'keep' })
    expect(wrap('[a](https://example.com/penfii:user/1)', 0, 38, '`')).toMatchObject({ kind: 'wrap' })
  })
})
