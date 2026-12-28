import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '@penfii/contracts'

const api = vi.hoisted(() => ({
  listPeople: vi.fn(), me: vi.fn(), serverInfo: vi.fn(), getTicketActivity: vi.fn(), getTicketComments: vi.fn(), getTicketChildren: vi.fn(),
  getDocComments: vi.fn(), getChannelMembers: vi.fn(), getSpace: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { PersonRow } from '../../search/DirectoryResults'
import { renderWithProviders } from '../../test/renderWithProviders'
import { MessageRow } from '../conversations/MessageRow'
import { DocComments } from '../docs/DocComments'
import { ChannelMembersDialog } from '../spaces/ChannelMembersDialog'
import { ActivityTab } from '../work/ActivityTab'
import { CommentList } from '../work/CommentsTab'
import { HierarchySection } from '../work/HierarchySection'
import { ListLayout } from '../work/ListLayout'
import { TableLayout } from '../work/TableLayout'
import { TicketCard } from '../work/TicketCard'
import { fixtureBoard, fixtureStates, fixtureTicket } from '../work/testFixtures'
import { FacesProvider, PersonAvatar } from './faces'
import { MemberStack } from './MemberStack'

const PHOTO = 'img[src="/v1/users/u1/avatar?v=3"]'
const person = (userId: string, patch: object = {}) => ({ userId, displayName: 'Alice Kim', email: 'a@example.test', role: 'MEMBER', state: 'ACTIVE', jobTitle: null, timeZone: null, statusEmoji: null, statusText: null, statusClearAt: null, hasAvatar: true, avatarRevision: 3, teams: [], ...patch })
const at = '2026-11-05T02:00:00Z'
const assigned = { ...fixtureTicket({ assigneeId: 'u1', assigneeName: 'Alice Kim' }), projectName: 'P', channelName: null, stateName: 'Todo', stateCategory: 'NOT_STARTED' as const }
const noop = () => undefined
const section = [{ id: 's', title: 'Section', hierarchical: false, tickets: [assigned], rows: [{ kind: 'ticket', ticket: assigned, nested: false }] }]
const states = fixtureStates

/** Every place of the ticket's table that shows a person's photo, drawn inside the one provider the shell has. */
const places: Array<[string, () => ReactElement]> = [
  ['a chat message', () => <MessageRow message={{ id: 'm1', conversationId: 'c1', streamSeq: 2, authorId: 'u1', authorDisplayName: 'Alice Kim', authorKind: 'HUMAN', threadRootId: null, replyToId: null, version: 1, bodyMd: 'hi', deleted: false, createdAt: at, editedAt: null, replyCount: 0, reactions: [], attachments: [] } as unknown as Message} currentUserId="u2" names={{}} scrollRoot={null} onVisible={noop} onMessage={noop} onNotFound={noop} onManualUnread={noop} compact={false} />],
  ['the header\'s overlapping people', () => <MemberStack members={[{ userId: 'u1', displayName: 'Alice Kim' }]} />],
  ['a ticket comment', () => <CommentList ticketId="t1" workspaceId="w" />],
  ['ticket activity', () => <ActivityTab ticketId="t1" />],
  ['a board card', () => <TicketCard ticket={assigned as never} state={states[0]} selected={false} moving={false} draggable={false} showSprint={false} onOpen={noop} onMoveBy={noop} onReorder={noop} />],
  ['a list row', () => <ListLayout sections={section as never} selectedId={null} wide={false} states={states} busy={new Set()} canEdit={() => false} onOpen={noop} onState={noop} />],
  ['a table row', () => <TableLayout sections={section as never} columns={['ASSIGNEE']} sort={{ field: 'POSITION' as never, dir: 'ASC' }} selectedId={null} selection={new Set()} states={states} busy={new Set()} canEdit={() => false} onSort={noop} onSelect={noop} onOpen={noop} onState={noop} />],
  ['a child ticket', () => <HierarchySection ticket={fixtureTicket({ childSummary: { total: 1, done: 0, canceled: 0 } })} parent={undefined} ctx={{ board: fixtureBoard([]), labels: [], members: [], types: [], planning: undefined }} canEdit={false} busy={false} onSave={noop} onOpen={noop} />],
  ['a doc comment', () => <DocComments workspaceId="w" docId="d1" userId="u2" canManage={false} refreshTick={0} />],
  ['a person in search and the organization', () => <PersonRow person={{ id: 'u1', displayName: 'Alice Kim', username: null, email: 'a@example.test', organizationId: 'o', organizationName: 'Org', affiliation: [] }} selected={false} onToggle={noop} onOpen={noop} />],
  ['the channel members window', () => <ChannelMembersDialog open onClose={noop} workspaceId="w" channelId="c1" canAdd={false} />],
]

const inShell = (child: ReactElement) => renderWithProviders(<FacesProvider workspaceId="w">{child}</FacesProvider>, { route: '/w/w', path: '/w/:workspaceId' })

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockResolvedValue({ id: 'u2', displayName: 'Me', email: 'me@example.test' })
  api.serverInfo.mockResolvedValue({ features: [], limits: {} })
  api.listPeople.mockResolvedValue([person('u1')])
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.getTicketActivity.mockResolvedValue({ items: [{ id: 'a1', ticketId: 't1', revisionNo: 1, activityKind: 'CREATED', actorUserId: 'u1', actorName: 'Alice Kim', data: {}, changes: [], occurredAt: at }], nextCursor: null })
  api.getTicketComments.mockResolvedValue([{ id: 'k1', ticketId: 't1', authorId: 'u1', authorName: 'Alice Kim', bodyMd: 'ok', version: 1, deleted: false, createdAt: at, editedAt: null, attachments: [] }])
  api.getTicketChildren.mockResolvedValue([fixtureTicket({ id: 't2', key: 'PFI-002', parentId: 't1', hierarchyKind: 'SUBTASK', assigneeId: 'u1', assigneeName: 'Alice Kim' })])
  api.getDocComments.mockResolvedValue({ items: [{ id: 'k2', docId: 'd1', authorId: 'u1', authorName: 'Alice Kim', bodyMd: 'ok', version: 1, deleted: false, createdAt: at, editedAt: null }], truncated: false })
  api.getChannelMembers.mockResolvedValue([{ userId: 'u1', displayName: 'Alice Kim', role: 'MEMBER' }])
})
afterEach(cleanup)

describe('profile photos where a person is shown (PFI-272)', () => {
  it.each(places)('asks for the photo with its version in %s', async (_place, draw) => {
    inShell(draw())
    await waitFor(() => expect(document.body.querySelector(PHOTO)).not.toBeNull())
  })
})

describe('when there is no photo to ask for', () => {
  async function drawn(userId: string) {
    inShell(<><PersonAvatar userId="u1" name="Alice Kim" /><span data-testid="other"><PersonAvatar userId={userId} name="Bora Lee" /></span></>)
    // The list is in once the first person's photo is.
    await waitFor(() => expect(document.body.querySelector(PHOTO)).not.toBeNull())
    return screen.getByTestId('other')
  }

  it.each([
    ['an inactive member', person('u9', { state: 'DISABLED' })],
    ['a member without a photo', person('u9', { hasAvatar: false })],
  ])('shows the letters of %s and asks for no image', async (_who, other) => {
    api.listPeople.mockResolvedValue([person('u1'), other])
    const view = await drawn('u9')
    expect(view.querySelector('img')).toBeNull()
    expect(view.textContent).toBe('BL')
  })

  it('shows the letters of an id the list does not have, and outside the provider', async () => {
    const view = await drawn('u404')
    expect(view.querySelector('img')).toBeNull()
    cleanup()
    renderWithProviders(<PersonAvatar userId="u1" name="Alice Kim" initial />)
    expect(document.body.textContent).toBe('A')
    expect(document.body.querySelector('img')).toBeNull()
  })

  it('asks without a version from a server that names none', async () => {
    api.listPeople.mockResolvedValue([person('u1', { avatarRevision: undefined })])
    inShell(<PersonAvatar userId="u1" name="Alice Kim" />)
    await waitFor(() => expect(document.body.querySelector('img')?.getAttribute('src')).toBe('/v1/users/u1/avatar'))
  })

  it('shows the letters when the image fails, and asks again for a new version', async () => {
    const view = inShell(<PersonAvatar userId="u1" name="Alice Kim" />)
    await waitFor(() => expect(document.body.querySelector(PHOTO)).not.toBeNull())
    fireEvent.error(document.body.querySelector(PHOTO) as HTMLImageElement)
    expect(document.body.querySelector('img')).toBeNull()
    expect(document.body.textContent).toBe('AK')
    api.listPeople.mockResolvedValue([person('u1', { avatarRevision: 4 })])
    await view.client.invalidateQueries()
    await waitFor(() => expect(document.body.querySelector('img[src="/v1/users/u1/avatar?v=4"]')).not.toBeNull())
  })
})
