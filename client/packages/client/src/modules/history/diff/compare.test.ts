import { describe, expect, it } from 'vitest'
import { blocksOf } from './blocks'
import { compareTexts, formChanges, linkChanges, type Row } from './compare'
import { copyable } from './normalize'
import { compareSources } from './source'
import { rewritten, wordDiff } from './words'

const changes = (older: string, newer: string) => compareTexts(older, newer).rows.filter((row) => row.type !== 'same')
const told = (rows: Row[]) => rows.map((row) => [row.type, row.type === 'added' ? row.after.text : row.before.text])
const marks = (before: string, after: string) => wordDiff(before, after).pieces.filter((piece) => piece.type !== 'same').map((piece) => [piece.type, piece.text])
const only = (older: string, newer: string) => {
  const rows = changes(older, newer)
  expect(rows).toHaveLength(1)
  const [row] = rows
  if (row!.type !== 'changed') throw new Error(`not changed: ${row!.type}`)
  return row!
}

describe('words', () => {
  it('marks the changed word alone, and of "128건" only the number', () => {
    expect(marks('회의는 화요일에 합니다.', '회의는 수요일에 합니다.')).toEqual([['del', '화요일에'], ['add', '수요일에']])
    expect(marks('오류는 128건입니다.', '오류는 131건입니다.')).toEqual([['del', '128'], ['add', '131']])
    expect(marks('keep the old name', 'keep the new name')).toEqual([['del', 'old'], ['add', 'new']])
  })

  it('takes a passage mostly written again, or changed in more than eight places, as one for the other', () => {
    expect(rewritten('담당자는 메일로 알립니다.', wordDiff('담당자는 메일로 알립니다.', '배포가 끝나면 결과를 씁니다.').pieces)).toBe(true)
    const before = Array.from({ length: 30 }, (_, i) => `w${i}`).join(' ')
    const places = (n: number) => before.split(' ').map((word, i) => (i % 3 === 0 && i / 3 < n ? `x${i}` : word)).join(' ')
    expect(rewritten(before, wordDiff(before, places(8)).pieces)).toBe(false)
    expect(rewritten(before, wordDiff(before, places(9)).pieces)).toBe(true)
  })
})

describe('parts of a text', () => {
  it('tells an added and a removed part, and a changed one as changed', () => {
    expect(told(changes('one two three\n\nold passage here\n\nlast', 'one two four\n\nlast\n\nbrand new words'))).toEqual([
      ['changed', 'one two three'], ['removed', 'old passage here'], ['added', 'brand new words'],
    ])
  })

  it('does not take numbers that only moved up as changes', () => {
    expect(told(changes('1. apples\n2. pears\n3. plums', '1. pears\n2. plums'))).toEqual([['removed', 'apples']])
  })

  it('tells form that changed without the words: heading level, list kind, indent, task, marks', () => {
    const form = (older: string, newer: string) => { const row = only(older, newer); return formChanges(row.before, row.after) }
    expect(form('## 연락 순서', '### 연락 순서')).toEqual([{ type: 'level', from: 2, to: 3 }])
    expect(form('- apples', '1. apples')).toEqual([{ type: 'list', to: 'number' }])
    expect(form('- [ ] check the page', '- [x] check the page')).toEqual([{ type: 'task', done: true }])
    expect(form('- [x] check the page', '- [ ] check the page')).toEqual([{ type: 'task', done: false }])
    expect(form('- a\n- b', '- a\n  - b')).toEqual([{ type: 'indent' }])
    expect(form('정산 팀에는 반드시 남깁니다.', '정산 팀에는 **반드시** 남깁니다.')).toEqual([{ type: 'format' }])
  })

  it('says only the addresses that changed', () => {
    const row = only('[table](https://a.example/x) and [other](https://a.example/o)', '[table](https://a.example/y) and [other](https://a.example/o)')
    expect(linkChanges(row.before, row.after)).toEqual([{ from: 'https://a.example/x', to: 'https://a.example/y' }])
  })

  it('keeps a table, code, html and a picture as parts of their own', () => {
    expect(blocksOf('| a | b |\n|---|---|\n| 1 | 2 |\n\n```js\nx\n```\n\n<div>x</div>\n\n```mermaid\ngraph TD\n```\n\n![shot](https://a.example/1.png)\n\n> said').map((block) => block.kind))
      .toEqual(['table', 'code', 'html', 'mermaid', 'paragraph', 'quote'])
    expect(only('| a | b |\n|---|---|\n| one | two |', '| a | b |\n|---|---|\n| one | three |').after.cells).toEqual([['a', 'b'], ['one', 'three']])
    expect(linkChanges(...((row) => [row.before, row.after] as const)(only('![shot](https://a.example/1.png)', '![shot](https://a.example/2.png)')))).toHaveLength(1)
  })

  it('tells a part removed here and added word for word there as moved', () => {
    const rows = changes('watch for thirty minutes\n\nfirst\n\nsecond', 'first\n\nsecond\n\nwatch for thirty minutes')
    expect(rows.map((row) => [row.type, 'moved' in row && row.moved])).toEqual([['removed', true], ['added', true]])
  })

  it('keeps reference links working in a part drawn alone', () => {
    expect(blocksOf('see [here][1]\n\n[1]: https://a.example')[0]!.source).toContain('[1]: https://a.example')
  })

  it('finds a change past 2,000 characters', () => {
    const long = 'word '.repeat(600)
    expect(marks(`${long}before`, `${long}after`)).toEqual([['del', 'before'], ['add', 'after']])
    expect(changes(`${long}before`, `${long}after`)).toHaveLength(1)
  })

  it('says when the texts differ in too many places to match one by one', () => {
    const text = (tag: string) => Array.from({ length: 1100 }, (_, i) => `${tag}${i}`).join('\n\n')
    expect(compareTexts(text('a'), text('b')).complete).toBe(false)
    expect(compareSources(text('a'), text('b')).complete).toBe(false)
    expect(compareTexts('a', 'b').complete).toBe(true)
  })
})

describe('hidden references', () => {
  const token = (name: string) => `[restricted](penfii:restricted/${name})`

  it('makes no change of a reference whose token differs', () => {
    const result = compareTexts(`ask ${token('AAAAAAAAAAAA')} today`, `ask ${token('BBBBBBBBBBBB')} today`)
    expect(result.rows.map((row) => row.type)).toEqual(['same'])
    expect(result.onlySpacing, 'and it is not called a difference of spacing').toBe(false)
    expect(compareSources(`ask ${token('AAAAAAAAAAAA')}`, `ask ${token('BBBBBBBBBBBB')}`).lines.map((line) => line.type)).toEqual(['same'])
  })

  it('says spacing only when the sources differ in nothing else', () => {
    expect(compareTexts('one\n\n\ntwo', 'one\n\ntwo').onlySpacing).toBe(true)
    expect(compareTexts('*one*', '_one_').onlySpacing).toBe(false)
  })

  it('copies plain words for one, which can be pasted and saved', () => {
    expect(copyable(`ask ${token('AAAAAAAAAAAA')} and !${token('CCCCCCCCCCCC')}`, '(hidden)')).toBe('ask (hidden) and (hidden)')
  })
})

describe('source lines', () => {
  it('numbers both sides and marks the changed words of a changed line', () => {
    const { lines } = compareSources('# t\nten minutes\nend', '# t\nfive minutes\nmore\nend')
    expect(lines.map((line) => [line.type, line.oldNo, line.newNo])).toEqual([['same', 1, 1], ['del', 2, undefined], ['add', undefined, 2], ['add', undefined, 3], ['same', 3, 4]])
    expect(lines[1]!.pieces?.find((piece) => piece.type === 'del')?.text).toBe('ten')
    expect(lines[2]!.pieces?.find((piece) => piece.type === 'add')?.text).toBe('five')
  })
})
