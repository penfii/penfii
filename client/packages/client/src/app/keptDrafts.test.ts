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
    expect(keptDrafts()).toEqual({ docs: 4, tickets: 5, comments: 0 })
  })
})
