import { describe, expect, it } from 'vitest'
import type { SearchResult } from '@penfii/contracts'
import { resultHref } from './resultHref'

const file = (fields: Record<string, unknown>): SearchResult => ({ kind: 'file', id: 'f1', title: 'a.txt', subtitle: null, snippet: [], createdAt: null, fields })

describe('where a file result opens', () => {
  it('opens the message of a message file (in place, in its thread for a reply) and the Ticket of a Ticket file', () => {
    expect(resultHref('w1', file({ conversationId: 'c1', messageId: 'm1' }))).toBe('/w/w1/c/c1?message=m1')
    expect(resultHref('w1', file({ conversationId: 'c1', messageId: 'm1', threadRootId: 'r1' }))).toBe('/w/w1/c/c1/t/r1?message=m1')
    expect(resultHref('w1', file({ ticketId: 't1', projectId: 'p1' }))).toBe('/w/w1/projects/p1/work?panel=ticket:t1')
    expect(resultHref('w1', file({}))).toBeNull()
  })

  it('opens a Doc file at the file in the body, or at its comment', () => {
    expect(resultHref('w1', file({ docId: 'd1', commentId: null }))).toBe('/w/w1/docs?doc=d1&file=f1')
    expect(resultHref('w1', file({ docId: 'd1', commentId: 'k1' }))).toBe('/w/w1/docs?doc=d1&comment=k1')
    // The fields name one place; a message or a Ticket is the place when there is one.
    expect(resultHref('w1', file({ conversationId: 'c1', docId: null }))).toBe('/w/w1/c/c1')
    expect(resultHref('w1', file({ ticketId: 't1', projectId: 'p1', docId: null }))).toBe('/w/w1/projects/p1/work?panel=ticket:t1')
  })
})
