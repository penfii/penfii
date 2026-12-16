import { describe, expect, it } from 'vitest'
import type { Message } from '@penfii/contracts'
import { firstUnread } from './messages'

const message = (streamSeq: number, authorId: string, deleted = false) => ({ id: `m${streamSeq}`, streamSeq, authorId, deleted }) as unknown as Message

describe('firstUnread (M49)', () => {
  const list = [message(1, 'other'), message(2, 'me'), message(3, 'other', true), message(4, 'other')]
  it('skips my own and deleted messages after the read position', () => {
    expect(firstUnread(list, { fromSeq: 2, manual: false, userId: 'me' })?.id).toBe('m4')
  })
  it('starts exactly where the person marked "unread from here", even at their own message', () => {
    expect(firstUnread(list, { fromSeq: 2, manual: true, userId: 'me' })?.id).toBe('m2')
  })
  it('finds nothing when everything is read', () => {
    expect(firstUnread(list, { fromSeq: 5, manual: false, userId: 'me' })).toBeNull()
  })
})
