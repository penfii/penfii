import { describe, expect, it } from 'vitest'
import { placeFile } from './references'

const IMG = '![a.png](penfii:file/x)'
const DOC = '[a.txt](penfii:file/y)'

describe('where a finished upload goes (CC-24)', () => {
  it('a picture is a paragraph of its own, and the caret waits on the line after it', () => {
    expect(placeFile('그림 앞 문장 그림 뒤 문장', 8, IMG)).toEqual({ value: `그림 앞 문장\n\n${IMG}\n\n그림 뒤 문장`, start: 7 + 2 + IMG.length + 2, end: 7 + 2 + IMG.length + 2 })
    expect(placeFile('', 0, IMG)).toEqual({ value: `${IMG}\n\n`, start: IMG.length + 2, end: IMG.length + 2 })
    expect(placeFile('a\n\nb', 3, IMG).value).toBe(`a\n\n${IMG}\n\nb`)
    expect(placeFile('a\n', 2, IMG).value).toBe(`a\n\n${IMG}\n\n`)
  })

  it('a second picture of the same choice goes under the first', () => {
    const first = placeFile('text', 4, IMG)
    expect(placeFile(first.value, first.start, IMG).value).toBe(`text\n\n${IMG}\n\n${IMG}\n\n`)
  })

  it('another file is a link in the sentence, with a space on each side so the next words do not stick to it', () => {
    expect(placeFile('see docs', 4, DOC)).toEqual({ value: `see ${DOC} docs`, start: 4 + DOC.length + 1, end: 4 + DOC.length + 1 })
    expect(placeFile('see', 3, DOC)).toEqual({ value: `see ${DOC} `, start: 3 + 1 + DOC.length + 1, end: 3 + 1 + DOC.length + 1 })
  })
})
