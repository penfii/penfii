import { describe, expect, it } from 'vitest'
import { messageHref, targetMessageOf, withoutTargetMessage } from './messageHref'

const id = '0f8fad5b-d9cb-469f-a165-70867728950e'

describe('links to one message', () => {
  it('keeps the conversation and thread addresses and adds the message to open', () => {
    expect(messageHref('w', { conversationId: 'c' })).toBe('/w/w/c/c')
    expect(messageHref('w', { conversationId: 'c', threadRootId: 'r' })).toBe('/w/w/c/c/t/r')
    expect(messageHref('w', { conversationId: 'c', messageId: 'm' })).toBe('/w/w/c/c?message=m')
    expect(messageHref('w', { conversationId: 'c', threadRootId: 'r', messageId: 'm' })).toBe('/w/w/c/c/t/r?message=m')
  })

  it('reads the message back from the address, and only a well-formed id', () => {
    expect(targetMessageOf(`?message=${id}`)).toBe(id)
    expect(targetMessageOf(`?panel=x&message=${id}`)).toBe(id)
    expect(targetMessageOf('?message=not-an-id')).toBeNull()
    expect(targetMessageOf('')).toBeNull()
  })

  it('drops only the message when going back to the latest', () => {
    expect(withoutTargetMessage(`?message=${id}`)).toBe('')
    expect(withoutTargetMessage(`?panel=ticket%3Ax&message=${id}`)).toBe('?panel=ticket%3Ax')
  })
})
