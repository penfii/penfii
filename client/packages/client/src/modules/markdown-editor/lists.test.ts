import { describe, expect, it } from 'vitest'
import { continueList, indentList } from './lists'

const at = (value: string, caret = value.length) => ({ value, start: caret, end: caret })

describe('continueList (Enter)', () => {
  it.each([
    ['- one', '- one\n- '],
    ['* one', '* one\n* '],
    ['+ one', '+ one\n+ '],
    ['1. one', '1. one\n2. '],
    ['9) one', '9) one\n10) '],
    ['- [ ] todo', '- [ ] todo\n- [ ] '],
    ['- [x] done', '- [x] done\n- [ ] '],
    ['> said', '> said\n> '],
    ['> > deep', '> > deep\n> > '],
    ['  - nested', '  - nested\n  - '],
    ['    3. nested', '    3. nested\n    4. '],
  ])('%j goes on', (before, after) => {
    const next = continueList(at(before))
    expect(next?.value).toBe(after)
    expect(next?.start).toBe(after.length)
  })

  it('ends the list on an empty item, and the quote on an empty quote line', () => {
    expect(continueList(at('- a\n- '))).toEqual({ value: '- a\n', start: 4, end: 4 })
    expect(continueList(at('1. a\n2. '))?.value).toBe('1. a\n')
    expect(continueList(at('- [ ] '))?.value).toBe('')
    expect(continueList(at('> a\n> '))?.value).toBe('> a\n')
    expect(continueList(at('x\n  - '))?.value).toBe('x\n')
  })

  it('splits an item when the caret is in the middle, and leaves a caret in the marker alone', () => {
    const next = continueList(at('- hello world', 7))
    expect(next?.value).toBe('- hello\n-  world')
    expect(next?.start).toBe(10)
    expect(continueList(at('- hello', 1))).toBeNull()
    expect(continueList(at('- hello', 0))).toBeNull()
  })

  it('is not a list: plain text, a selection, a fence, a dash without a space, a bold line', () => {
    expect(continueList(at('plain'))).toBeNull()
    expect(continueList({ value: '- a', start: 0, end: 3 })).toBeNull()
    expect(continueList(at('```\n- a'))).toBeNull()
    expect(continueList(at('-a'))).toBeNull()
    expect(continueList(at('**bold**'))).toBeNull()
    expect(continueList(at('1.5 kg'))).toBeNull()
  })

  it('works on the line of the caret, not the last line', () => {
    const next = continueList(at('- a\nplain\n- b', 3))
    expect(next?.value).toBe('- a\n- \nplain\n- b')
  })
})

describe('indentList (Tab / Shift+Tab)', () => {
  it('indents a bullet by two spaces and an ordered item by its marker width, keeping the caret on the same text', () => {
    expect(indentList(at('- a'), false)).toEqual({ value: '  - a', start: 5, end: 5 })
    expect(indentList(at('1. a'), false)).toEqual({ value: '   1. a', start: 7, end: 7 })
    expect(indentList(at('- [ ] a'), false)?.value).toBe('  - [ ] a')
  })
  it('outdents up to one level, and does nothing visible on an item that is not indented', () => {
    expect(indentList(at('    - a'), true)).toEqual({ value: '  - a', start: 5, end: 5 })
    expect(indentList(at('  - a'), true)?.value).toBe('- a')
    expect(indentList(at('- a'), true)).toEqual(at('- a'))
  })
  it('nests a numbered item under the one above as the first of a new list, which renders as a list (CC-05)', () => {
    // "   3. c" under "2. b" cannot interrupt b's paragraph (only 1 can); it would be read as b's text.
    const value = '1. a\n2. b\n3. c'
    expect(indentList(at(value), false)).toEqual({ value: '1. a\n2. b\n   1. c', start: 17, end: 17 })
    // A second nested item goes on from the first.
    expect(indentList(at('1. a\n   1. b\n2. c'), false)?.value).toBe('1. a\n   1. b\n   2. c')
    // Back out: it continues the outer list.
    expect(indentList(at('1. a\n2. b\n   1. c'), true)?.value).toBe('1. a\n2. b\n3. c')
  })
  it('nests under the text of the item above, whatever its marker width', () => {
    expect(indentList(at('10. a\n- b'), false)?.value).toBe('10. a\n    - b')
    expect(indentList(at('1. a\n- b'), false)?.value).toBe('1. a\n   - b')
    expect(indentList(at('- a\n1. b'), false)?.value).toBe('- a\n  1. b')
    // Out again: level with the item above's own marker.
    expect(indentList(at('10. a\n    - b'), true)?.value).toBe('10. a\n- b')
  })
  it('works on every selected list line and leaves the other lines alone', () => {
    const value = '- a\ntext\n- b'
    const next = indentList({ value, start: 1, end: value.length }, false)
    expect(next?.value).toBe('  - a\ntext\n  - b')
    expect(next?.start).toBe(3)
    expect(next?.end).toBe(value.length + 4)
  })
  it('is not the editor\'s outside a list: a quote, plain text, a fence', () => {
    expect(indentList(at('> a'), false)).toBeNull()
    expect(indentList(at('plain'), false)).toBeNull()
    expect(indentList(at('```\n- a'), false)).toBeNull()
  })
})
