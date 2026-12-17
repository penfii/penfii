import { describe, expect, it } from 'vitest'
import type { Space } from '@penfii/contracts'
import { chatUnread, conversationInPath, conversationPlace, documentTitle } from './documentTitle'

const space = {
  teams: [],
  projects: [],
  channels: [{ conversationId: '11111111-1111-1111-1111-111111111111', name: 'general', unreadCount: 3 }],
  dms: [{ conversationId: '22222222-2222-2222-2222-222222222222', peers: [{ displayName: 'Kim' }, { displayName: 'Lee' }], unreadCount: 2 }],
} as unknown as Space

describe('the browser tab title (CA-04)', () => {
  it('says the unread count, the Workspace first, the place and the app (PFI-154)', () => {
    expect(documentTitle({ unread: 5, place: '#general', workspace: 'Acme', app: 'Penfii' })).toBe('(5) Acme – #general – Penfii')
    expect(documentTitle({ unread: 0, place: 'Inbox', workspace: 'Acme', app: 'Penfii' })).toBe('Acme – Inbox – Penfii')
    expect(documentTitle({ unread: 0, place: 'Inbox', workspace: null, app: 'Penfii' })).toBe('Inbox – Penfii')
    expect(documentTitle({ unread: 0, place: null, workspace: null, app: 'Penfii' })).toBe('Penfii')
  })

  it('does not say the app name twice when the Workspace has it', () => {
    expect(documentTitle({ unread: 0, place: 'Home', workspace: 'Penfii', app: 'Penfii' })).toBe('Penfii – Home')
    expect(documentTitle({ unread: 2, place: null, workspace: 'penfii', app: 'Penfii' })).toBe('(2) penfii')
  })

  it('names a channel or a DM from the address, in Chat and in a Project', () => {
    expect(conversationPlace(space, conversationInPath('/w/x/c/11111111-1111-1111-1111-111111111111/t/33333333-3333-3333-3333-333333333333'))).toBe('#general')
    expect(conversationPlace(space, conversationInPath('/w/x/projects/p/chat/22222222-2222-2222-2222-222222222222'))).toBe('Kim, Lee')
    expect(conversationPlace(space, conversationInPath('/w/x/inbox'))).toBeNull()
    expect(chatUnread(space)).toBe(5)
  })
})
