import { describe, expect, it } from 'vitest'
import { isConversationPath, ticketOverHref } from './chatPlace'

describe('isConversationPath', () => {
  it.each([
    '/w/w1/c/c1',
    '/w/w1/c/c1/t/r1',
    '/w/w1/projects/p1/chat/c1',
    '/w/w1/projects/p1/chat/c1/t/r1/',
  ])('%s is a conversation', (path) => expect(isConversationPath(path)).toBe(true))
  it.each([
    '/w/w1',
    '/w/w1/projects/p1',
    '/w/w1/projects/p1/work',
    '/w/w1/docs',
    '/w/w1/chat',
    '/w/w1/c',
  ])('%s is not', (path) => expect(isConversationPath(path)).toBe(false))
})

describe('ticketOverHref', () => {
  it('keeps the path (and so the thread) and other query keys, and sets the panel', () => {
    expect(ticketOverHref({ pathname: '/w/w1/c/c1/t/r1', search: '?m=9' }, 'tk')).toBe('/w/w1/c/c1/t/r1?m=9&panel=ticket%3Atk')
  })
  it('replaces another panel and drops a Create form', () => {
    expect(ticketOverHref({ pathname: '/w/w1/c/c1', search: '?panel=ticket-new&newProject=p&newFromConv=c' }, 'tk')).toBe('/w/w1/c/c1?panel=ticket%3Atk')
  })
})
