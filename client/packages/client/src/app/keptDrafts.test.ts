// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { keptDrafts } from './keptDrafts'

afterEach(() => localStorage.clear())

describe('what a sign-out says it removes (M62)', () => {
  it('counts each ticket form by its origin, each new Doc by its tab, and one object once across tabs', () => {
    for (const key of [
      'penfii.ticketDraft.v1:u:w:p:project:tab1',
      'penfii.ticketDraft.v1:u:w:p:project:tab2',
      'penfii.ticketDraft.v1:u:w:p:chat:m1:tab1',
      'penfii.ticketDraft.v1:u:w:p:chat:m2:tab1',
      'penfii.ticketDraft.v1:u:w:p:doc:d1:tab1',
      'penfii.ticketDraft.v1:u:w:p:parent:t1:tab1',
      'penfii.doc.newDraft.v1:u:w:tab1',
      'penfii.doc.newDraft.v1:u:w:tab2',
      'penfii.doc.newDraft.v1:u:w2',
      'penfii.doc.editDraft.v2:u:d1:tab1',
      'penfii.doc.editDraft.v2:u:d1:tab2',
      'penfii.draftSource:penfii.doc.editDraft.v2:u:d1:tab2',
    ]) localStorage.setItem(key, '{}')
    expect(keptDrafts()).toEqual({ docs: 4, tickets: 5, comments: 0, messages: 0, descriptions: 0, fields: 0 })
  })

  it('names an edit of a message and of a Ticket description as what it is, not as a comment', () => {
    const kept = JSON.stringify({ savedAt: new Date().toISOString() })
    for (const key of [
      'penfii.keptEdit.v1:u:message:m1:tab1',
      'penfii.keptEdit.v1:u:message:m1:tab2',
      'penfii.keptEdit.v1:u:ticket-description:t1:tab1',
      'penfii.keptEdit.v1:u:ticket-comment:c1:tab1',
      'penfii.keptEdit.v1:u:doc-comment:c2:tab1',
    ]) localStorage.setItem(key, kept)
    expect(keptDrafts()).toEqual({ docs: 0, tickets: 0, comments: 2, messages: 1, descriptions: 1, fields: 0 })
  })
})
