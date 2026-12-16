import { describe, expect, it } from 'vitest'
import { detectTrigger } from './triggers'

const at = (text: string) => detectTrigger(text, text.length)

describe('triggers', () => {
  it('opens / at the start of a line and after a space, with a query of one word and one argument', () => {
    expect(at('/')).toEqual({ kind: '/', start: 0, query: '' })
    expect(at('hello /ta')).toEqual({ kind: '/', start: 6, query: 'ta' })
    expect(at('a\n/표')).toEqual({ kind: '/', start: 2, query: '표' })
    expect(at('/table 4x3')?.query).toBe('table 4x3')
    expect(at('/table 4x3 more')).toBeNull()
  })
  it('does not open / inside a URL, a path or a word', () => {
    expect(at('see https://a.b/c')).toBeNull()
    expect(at('a/b')).toBeNull()
    expect(at('/usr/bin')).toBeNull()
    expect(at('and/or')).toBeNull()
    expect(at('\\/')).toBeNull()
  })
  it('opens @ at a start, a space, a bracket or a quote, never after a letter (an address) or inside a URL', () => {
    expect(at('hi @al')).toEqual({ kind: '@', start: 3, query: 'al' })
    expect(at('(@x')?.kind).toBe('@')
    expect(at('a@b.com')).toBeNull()
    expect(at('https://a.b/@al')).toBeNull()
    expect(at('hi @a b')).toBeNull()
  })
  it('opens : after a space with two or more name characters, never in a time or a scheme', () => {
    expect(at('ok :sm')).toEqual({ kind: ':', start: 3, query: 'sm' })
    expect(at(':웃')).toBeNull()
    expect(at(':웃음')?.query).toBe('웃음')
    expect(at('at 10:30')).toBeNull()
    expect(at('http://x')).toBeNull()
    expect(at('a :')).toBeNull()
  })
  it('opens nothing in code', () => {
    expect(at('```\n/table')).toBeNull()
    expect(at('`a /tab')).toBeNull()
    expect(at('`x` /tab')?.kind).toBe('/')
  })
  it('takes the Hangul being typed as part of the query', () => {
    expect(at('/ㅍ')?.query).toBe('ㅍ')
    expect(at('@홍')?.query).toBe('홍')
  })
})
