import { afterEach, describe, expect, it } from 'vitest'
import { forgetUnsent, noteUnsent, unsentTexts } from './unsent'

afterEach(() => forgetUnsent())

describe('unsent text (M53)', () => {
  it('keeps what is typed per object and box, and drops it when the box is emptied', () => {
    noteUnsent('ticket:t1', 'comment', '확인 부탁')
    noteUnsent('ticket:t1', 'description', '새 설명')
    noteUnsent('conversation:c1', 'message', '보낼 말')
    expect(unsentTexts('ticket:t1').map((entry) => entry.part)).toEqual(['comment', 'description'])
    noteUnsent('ticket:t1', 'comment', '  ')
    expect(unsentTexts('ticket:t1').map((entry) => entry.part)).toEqual(['description'])
    expect(unsentTexts(null)).toHaveLength(2)
  })

  it('is gone when the session ends', () => {
    noteUnsent('ticket:t1', 'comment', '확인 부탁')
    forgetUnsent()
    expect(unsentTexts(null)).toEqual([])
  })
})
