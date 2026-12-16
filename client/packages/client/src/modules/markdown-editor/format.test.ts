import { describe, expect, it } from 'vitest'
import { clampTable, diffReplace, inFence, inInlineCode, isActive, runFormat, type EditState, type FormatCommand, type FormatLabels, linkAddress, templateCaret } from './format'

const labels: FormatLabels = { bold: 'bold text', italic: 'italic text', strike: 'struck', code: 'code', link: 'link text', url: 'https://', column: 'Column', heading: 'Heading' }
const at = (value: string, start = value.length, end = start): EditState => ({ value, start, end })
const run = (command: FormatCommand, state: EditState) => runFormat(command, state, labels)
const picked = (s: EditState) => s.value.slice(s.start, s.end)

describe('inline marks', () => {
  it('wraps the selection and keeps it selected', () => {
    const next = run({ kind: 'bold' }, at('say hello now', 4, 9))
    expect(next.value).toBe('say** hello** now'.replace('** hello**', ' **hello**'))
    expect(picked(next)).toBe('hello')
  })
  it('puts a placeholder, selected, where nothing was selected', () => {
    const next = run({ kind: 'bold' }, at('a '))
    expect(next.value).toBe('a **bold text**')
    expect(picked(next)).toBe('bold text')
  })
  it('takes the marks off when they sit around or inside the selection (a toggle)', () => {
    expect(run({ kind: 'bold' }, at('x **hi** y', 4, 6)).value).toBe('x hi y')
    expect(run({ kind: 'bold' }, at('x **hi** y', 2, 8)).value).toBe('x hi y')
  })
  it('italic is written with stars (M37), never mistakes a bold mark for its own, and takes off stars or underscores', () => {
    // Inside a Korean word an underscore is not emphasis (CommonMark), a star is (CC-03).
    expect(run({ kind: 'italic' }, at('한국어입니다', 1, 3)).value).toBe('한*국어*입니다')
    expect(run({ kind: 'italic' }, at('**a**', 2, 3)).value).toBe('***a***')
    expect(run({ kind: 'italic' }, at('***a***', 3, 4)).value).toBe('**a**')
    expect(run({ kind: 'italic' }, at('*a*', 1, 2)).value).toBe('a')
    expect(run({ kind: 'italic' }, at('_a_', 1, 2)).value).toBe('a')
    expect(run({ kind: 'italic' }, at('x _a_ y', 2, 5)).value).toBe('x a y')
    expect(run({ kind: 'italic' }, at('a ')).value).toBe('a *italic text*')
    // Bold around a selection is not italic: its stars stay.
    expect(run({ kind: 'bold' }, at('***a***', 3, 4)).value).toBe('*a*')
    expect(run({ kind: 'strike' }, at('a', 0, 1)).value).toBe('~~a~~')
    expect(run({ kind: 'code' }, at('a', 0, 1)).value).toBe('`a`')
  })
  it('reports which mark is on, also for a caret inside the marked words', () => {
    expect(isActive('bold', at('**hi**', 2, 4))).toBe(true)
    expect(isActive('bold', at('hi', 0, 2))).toBe(false)
    expect(isActive('bold', at('a **hi** b', 5))).toBe(true)
    expect(isActive('bold', at('a **hi** b', 9))).toBe(false)
    expect(isActive('italic', at('a *hi* b', 4))).toBe(true)
    expect(isActive('italic', at('a _hi_ b', 4))).toBe(true)
    expect(isActive('italic', at('a **hi** b', 5))).toBe(false)
    expect(isActive('italic', at('***hi***', 4))).toBe(true)
  })
  it('the same key again with nothing selected steps out of the marks it just made, or takes empty marks off (CC-06)', () => {
    // Ctrl+B, type, Ctrl+B: the caret leaves the bold words, and what is typed next is plain.
    const typed = at('say **loud**', 10)
    expect(run({ kind: 'bold' }, typed)).toEqual({ value: 'say **loud**', start: 12, end: 12 })
    expect(run({ kind: 'italic' }, at('a *b* c', 4))).toEqual({ value: 'a *b* c', start: 5, end: 5 })
    expect(run({ kind: 'strike' }, at('~~x~~', 3))).toEqual({ value: '~~x~~', start: 5, end: 5 })
    expect(run({ kind: 'code' }, at('`x`', 2))).toEqual({ value: '`x`', start: 3, end: 3 })
    // Empty marks with the caret between them: off again.
    expect(run({ kind: 'bold' }, at('a ****', 4))).toEqual({ value: 'a ', start: 2, end: 2 })
    // Italic does not step out of a bold mark, and bold does not step out of an italic one.
    expect(run({ kind: 'italic' }, at('**b**', 3)).value).toBe('**b*italic text***')
    expect(run({ kind: 'bold' }, at('*b*', 2)).value).toBe('*b**bold text***')
  })
})

describe('links', () => {
  it('selects the url placeholder after the selected words, and the words after a selected url', () => {
    const words = run({ kind: 'link' }, at('see docs', 4, 8))
    expect(words.value).toBe('see [docs](https://)')
    expect(picked(words)).toBe('https://')
    const url = run({ kind: 'link' }, at('https://a.b/c', 0, 13))
    expect(url.value).toBe('[link text](https://a.b/c)')
    expect(picked(url)).toBe('link text')
    expect(picked(run({ kind: 'link' }, at('')))).toBe('link text')
  })
})

describe('line formats', () => {
  it('prefixes every selected line and takes the prefix off when all have it', () => {
    const on = run({ kind: 'bullet' }, at('a\nb\nc', 0, 5))
    expect(on.value).toBe('- a\n- b\n- c')
    expect(run({ kind: 'bullet' }, at(on.value, 0, on.value.length)).value).toBe('a\nb\nc')
  })
  it('numbers, checks and quotes; switching kind replaces the old prefix', () => {
    expect(run({ kind: 'ordered' }, at('a\nb', 0, 3)).value).toBe('1. a\n2. b')
    expect(run({ kind: 'task' }, at('- a', 0, 3)).value).toBe('- [ ] a')
    expect(run({ kind: 'quote' }, at('a')).value).toBe('> a')
    expect(run({ kind: 'bullet' }, at('1. a', 0, 4)).value).toBe('- a')
  })
  it('works on the line of the caret when nothing is selected, and keeps the caret in the text', () => {
    const next = run({ kind: 'bullet' }, at('one\ntwo', 5))
    expect(next.value).toBe('one\n- two')
    expect(next.start).toBe(7)
  })
  it('a heading toggles its level and replaces another one', () => {
    expect(run({ kind: 'heading', level: 2 }, at('title', 0, 5)).value).toBe('## title')
    expect(run({ kind: 'heading', level: 2 }, at('## title', 0, 8)).value).toBe('title')
    expect(run({ kind: 'heading', level: 3 }, at('## title', 0, 8)).value).toBe('### title')
    const empty = run({ kind: 'heading', level: 1 }, at(''))
    expect(empty.value).toBe('# Heading')
    expect(picked(empty)).toBe('Heading')
  })
})

describe('blocks', () => {
  it('a code block wraps whole lines, or opens an empty one with the caret inside, with a language when given', () => {
    expect(run({ kind: 'codeBlock' }, at('a\nb', 0, 3)).value).toBe('```\na\nb\n```')
    const empty = run({ kind: 'codeBlock', language: 'ts' }, at('text'))
    expect(empty.value).toBe('text\n\n```ts\n\n```\n')
    expect(empty.value.slice(0, empty.start)).toBe('text\n\n```ts\n')
  })
  it('takes a fence off when the selected lines are fenced', () => {
    expect(run({ kind: 'codeBlock' }, at('```\na\n```', 4, 5)).value).toBe('a')
  })
  it('a table counts the header, is 3 by 3 by default, is bounded, and starts on a line of its own', () => {
    const table = run({ kind: 'table' }, at('intro'))
    const rows = table.value.split('\n').filter((line) => line.startsWith('|'))
    expect(rows).toHaveLength(4) // header, rule and two body rows: 3 rows of data with the header counted
    expect(rows[0]).toBe('| Column 1 | Column 2 | Column 3 |')
    expect(rows[1]).toBe('| --- | --- | --- |')
    expect(table.value.startsWith('intro\n\n|')).toBe(true)
    expect(clampTable(0, 0)).toEqual({ rows: 2, cols: 1 })
    expect(clampTable(500, 500)).toEqual({ rows: 20, cols: 10 })
    expect(clampTable(undefined, NaN)).toEqual({ rows: 3, cols: 3 })
    expect(picked(table)).toBe('Column 1')
  })
  it('a mermaid example is a fenced block of its own', () => {
    const next = run({ kind: 'mermaid', example: 'sequence' }, at(''))
    expect(next.value.startsWith('```mermaid\nsequenceDiagram')).toBe(true)
    expect(next.value.trimEnd().endsWith('```')).toBe(true)
  })
})

describe('diffReplace', () => {
  it('is the smallest single replacement, so one insertText is one undo step', () => {
    expect(diffReplace('hello world', 'hello **world**')).toEqual({ from: 6, to: 11, text: '**world**' })
    expect(diffReplace('ab', 'aXb')).toEqual({ from: 1, to: 1, text: 'X' })
    expect(diffReplace('abc', 'ac')).toEqual({ from: 1, to: 2, text: '' })
    expect(diffReplace('same', 'same')).toEqual({ from: 4, to: 4, text: '' })
  })
  it('never splits an emoji', () => {
    const edit = diffReplace('a😀b', 'a😁b')
    expect(edit).toEqual({ from: 1, to: 3, text: '😁' })
  })
})

describe('where a menu must not open', () => {
  it('knows fenced and inline code', () => {
    expect(inFence('```\nabc', 7)).toBe(true)
    expect(inFence('```\nabc\n```\nafter', 16)).toBe(false)
    expect(inFence('~~~\nx', 5)).toBe(true)
    expect(inInlineCode('a `b', 4)).toBe(true)
    expect(inInlineCode('a `b` c', 7)).toBe(false)
  })
})

describe('Tab from the words of a new link to its address (CC-07)', () => {
  it('selects the address still to be written when the caret is in the words', () => {
    const value = 'see [회의록](https://) now'
    expect(linkAddress(value, 8, 8, 'https://')).toEqual({ start: 10, end: 18 })
    expect(linkAddress(value, 5, 8, 'https://')).toEqual({ start: 10, end: 18 })
  })
  it('leaves Tab alone outside the words, and for a link that already has its address', () => {
    expect(linkAddress('see [회의록](https://) now', 2, 2, 'https://')).toBeNull()
    expect(linkAddress('see [회의록](https://a.b) now', 8, 8, 'https://')).toBeNull()
    expect(linkAddress('[a] b](https://)', 2, 2, 'https://')).toBeNull()
  })
})

describe('where the caret goes in an inserted template (CC-25)', () => {
  it('at the first blank: a line ending in ": " or an empty list item; else at the start', () => {
    expect(templateCaret('# 회의록\n\n- 일시: \n- 참석: \n\n| a |\n|---|')).toBe('# 회의록\n\n- 일시: '.length)
    expect(templateCaret('## 할 일\n\n- [ ] \n')).toBe('## 할 일\n\n- [ ] '.length)
    expect(templateCaret('Plain words.')).toBe(0)
  })
})
