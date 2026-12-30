import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({
  getInbox: vi.fn(), inboxCommand: vi.fn(), inboxReadAll: vi.fn(),
  getSubscription: vi.fn(), watch: vi.fn(), unwatch: vi.fn(),
  search: vi.fn(), getSpace: vi.fn(), getProjectWorkflow: vi.fn(),
  getProjectLabels: vi.fn(), getProjectCalendar: vi.fn(), listLabelGroups: vi.fn(), listTicketTemplates: vi.fn(), getProjectBoard: vi.fn(), getProjectPermissions: vi.fn(), searchDirectory: vi.fn(), setProjectGrant: vi.fn(), removeProjectGrant: vi.fn(), linkProjectTeam: vi.fn(), unlinkProjectTeam: vi.fn(), setProjectTeamRole: vi.fn(), getProjectTeamMembers: vi.fn(), setDesignation: vi.fn(), getProjectPins: vi.fn(),
  getNotificationPreferences: vi.fn(), saveNotificationPreferences: vi.fn(), getMutedChannels: vi.fn(), muteChannel: vi.fn(),
  getFavorites: vi.fn(), getFavoriteFolders: vi.fn(), createFavoriteFolder: vi.fn(), deleteFavoriteFolder: vi.fn(), moveFavorite: vi.fn(), renameFavoriteFolder: vi.fn(),
  orderFavorites: vi.fn(), removeFavorite: vi.fn(), getLater: vi.fn(), setReminder: vi.fn(), cancelReminder: vi.fn(), updateLater: vi.fn(), removeLater: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { InboxPage, inboxHref } from './InboxPage'
import { WatchButton } from './WatchButton'
import { SearchPage } from '../search/SearchPage'
import { resultHref } from '../search/resultHref'
import { ProjectSettings } from './ProjectSettings'
import { NotificationSettings } from './NotificationSettings'
import { SavedPage } from '../personal/SavedPage'
import { reminderPresets } from './reminderTimes'
import { renderWithProviders } from '../../test/renderWithProviders'

function Where() {
  const location = useLocation()
  return <output data-testid="where">{location.pathname + location.search}</output>
}

function mount(path: string, route: string, element: React.ReactNode) {
  return renderWithProviders(<Routes>
      <Route path={route} element={element} />
      <Route path="*" element={<Where />} />
      </Routes>, { route: path })
}

const item = (over: object = {}) => ({
  id: 'i1', kind: 'ticket.assigned', state: 'UNREAD', snoozedUntil: null, createdAt: '2026-10-22T07:00:00Z', version: 1,
  actor: { id: 'u2', name: 'Mina' }, subject: { kind: 'TICKET', id: 't1', title: 'PEN-1 Fix login' }, params: {},
  link: { type: 'ticket', ticketId: 't1', projectId: 'p1' }, ...over,
})

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getProjectLabels.mockResolvedValue([])
  api.listLabelGroups.mockResolvedValue([])
  api.listTicketTemplates.mockResolvedValue([])
  api.searchDirectory.mockResolvedValue({ query: '', results: [] })
  api.getInbox.mockResolvedValue({ items: [], nextCursor: null, unreadCount: 0, unreadCapped: false })
  api.getFavorites.mockResolvedValue([])
  api.getFavoriteFolders.mockResolvedValue([])
  api.getLater.mockResolvedValue([])
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.getProjectCalendar.mockRejectedValue(new Error('no calendar in this test'))
})
afterEach(cleanup)

describe('Inbox', () => {
  it('lists what happened, opens an item, and marks it read when it is opened', async () => {
    api.getInbox.mockResolvedValue({ items: [item(), item({ id: 'i2', kind: 'mention.user', state: 'READ', version: 3, subject: { kind: 'MESSAGE', id: 'm1', title: 'please look' }, link: { type: 'message', messageId: 'm1', conversationId: 'c1', threadRootId: null } })], nextCursor: null, unreadCount: 1, unreadCapped: false })
    api.inboxCommand.mockResolvedValue({ id: 'i1', state: 'READ', version: 2 })
    mount('/w/w/inbox', '/w/:workspaceId/inbox', <InboxPage />)
    expect(await screen.findByText('Mina assigned a Task to you')).toBeTruthy()
    expect(screen.getByText('PEN-1 Fix login')).toBeTruthy()
    fireEvent.click(screen.getByText('Mina assigned a Task to you'))
    await waitFor(() => expect(api.inboxCommand).toHaveBeenCalledWith('i1', 'read', { expectedVersion: 1, until: undefined }))
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/w/w/projects/p1/work?panel=ticket:t1'))
  })

  it('tells a rule that a closed channel stopped from one that lost its approval, and opens the rule (PFI-178)', async () => {
    const stopped = (id: string, params: object) => item({ id, kind: 'automation.rule_suspended', subject: { kind: 'PROJECT', id: 'p1', title: 'Alpha' }, link: { type: 'project', projectId: 'p1' }, actor: null, params: { ruleId: 'r1', ruleName: 'Announce releases', projectId: 'p1', ...params } })
    api.getInbox.mockResolvedValue({ items: [
      stopped('a', { reason: 'TARGET_ARCHIVED', targetKind: 'CHANNEL', targetId: 'c1', targetName: 'release-notice' }),
      stopped('b', { reason: 'TARGET_ARCHIVED', targetKind: 'CHANNEL', targetId: 'c1' }),
      stopped('c', { reason: 'APPROVAL_LOST' }),
    ], nextCursor: null, unreadCount: 3, unreadCapped: false })
    api.inboxCommand.mockResolvedValue({ id: 'a', state: 'READ', version: 2 })
    mount('/w/w/inbox', '/w/:workspaceId/inbox', <InboxPage />)
    expect(await screen.findByText('Announce releases · Stopped: its channel #release-notice was archived.')).toBeTruthy()
    expect(screen.getByText('Announce releases · Stopped: a channel it writes to is archived or in the trash.')).toBeTruthy()
    expect(screen.getByText('Announce releases · Stopped: the approver lost the authority.')).toBeTruthy()
    fireEvent.click(screen.getByText('Announce releases · Stopped: its channel #release-notice was archived.'))
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/w/w/automation/r1'))
  })

  it('keeps loading while a page only adds to one DM row, so the list never shows a lone row and a dead Load more', async () => {
    const dm = (page: number) => Array.from({ length: 30 }, (_, index) => item({
      id: `d${String(page)}-${String(index)}`, kind: 'dm.message', subject: { kind: 'MESSAGE', id: `m${String(page)}-${String(index)}`, title: 'hi' },
      link: { type: 'message', messageId: `m${String(page)}-${String(index)}`, conversationId: 'c1', threadRootId: null },
    }))
    const pages: Record<string, unknown> = {
      start: { items: dm(0), nextCursor: 'p1', unreadCount: 90, unreadCapped: false },
      p1: { items: dm(1), nextCursor: 'p2', unreadCount: 90, unreadCapped: false },
      p2: { items: dm(2), nextCursor: 'p3', unreadCount: 90, unreadCapped: false },
      p3: { items: [item({ id: 'last' })], nextCursor: null, unreadCount: 91, unreadCapped: false },
    }
    api.getInbox.mockImplementation((_workspace: string, query: { cursor?: string }) => Promise.resolve(pages[query.cursor ?? 'start']))
    mount('/w/w/inbox', '/w/:workspaceId/inbox', <InboxPage />)
    expect(await screen.findByText('Mina assigned a Task to you')).toBeTruthy()
    expect(screen.getByText('90 messages')).toBeTruthy()
    expect(api.getInbox).toHaveBeenCalledTimes(4)
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
  })

  it('says where a message was written (L23)', async () => {
    api.getInbox.mockResolvedValue({ items: [
      item({ id: 'i3', kind: 'mention.user', subject: { kind: 'MESSAGE', id: 'm3', title: 'ask @Mina' }, link: { type: 'message', messageId: 'm3', conversationId: 'c1', threadRootId: 'r1' }, place: { kind: 'CHANNEL', name: 'general', thread: true } }),
      item({ id: 'i4', kind: 'mention.user', subject: { kind: 'MESSAGE', id: 'm4', title: 'in a DM' }, link: { type: 'message', messageId: 'm4', conversationId: 'c2', threadRootId: null }, place: { kind: 'DM', name: null, thread: false } }),
    ], nextCursor: null, unreadCount: 2, unreadCapped: false })
    mount('/w/w/inbox', '/w/:workspaceId/inbox', <InboxPage />)
    expect(await screen.findByText('#general · Thread')).toBeTruthy()
    expect(screen.getByText('DM')).toBeTruthy()
  })

  it('does not mark an already read item again', async () => {
    api.getInbox.mockResolvedValue({ items: [item({ state: 'READ' })], nextCursor: null, unreadCount: 0, unreadCapped: false })
    mount('/w/w/inbox', '/w/:workspaceId/inbox', <InboxPage />)
    fireEvent.click(await screen.findByText('Mina assigned a Task to you'))
    await waitFor(() => expect(screen.getByTestId('where').textContent).toContain('/projects/p1/work'))
    expect(api.inboxCommand).not.toHaveBeenCalled()
  })

  it('snoozes, archives and marks everything read', async () => {
    api.getInbox.mockResolvedValue({ items: [item()], nextCursor: null, unreadCount: 1, unreadCapped: false })
    api.inboxCommand.mockResolvedValue({ id: 'i1', state: 'UNREAD', version: 2 })
    api.inboxReadAll.mockResolvedValue({ changed: 1 })
    mount('/w/w/inbox', '/w/:workspaceId/inbox', <InboxPage />)
    await screen.findByText('Mina assigned a Task to you')
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
    await waitFor(() => expect(api.inboxCommand).toHaveBeenCalledWith('i1', 'archive', { expectedVersion: 1, until: undefined }))
    fireEvent.click(screen.getByRole('button', { name: 'Snooze: In 1 hour' }))
    await waitFor(() => expect(api.inboxCommand).toHaveBeenCalledWith('i1', 'snooze', expect.objectContaining({ expectedVersion: 1, until: expect.any(String) })))
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }))
    await waitFor(() => expect(api.inboxReadAll).toHaveBeenCalledWith('w', undefined))
  })

  it('offers to undo an archive and restores the unread state it had', async () => {
    api.getInbox.mockResolvedValue({ items: [item()], nextCursor: null, unreadCount: 1, unreadCapped: false })
    api.inboxCommand.mockResolvedValueOnce({ id: 'i1', state: 'ARCHIVED', version: 2 }).mockResolvedValueOnce({ id: 'i1', state: 'READ', version: 3 }).mockResolvedValueOnce({ id: 'i1', state: 'UNREAD', version: 4 })
    mount('/w/w/inbox', '/w/:workspaceId/inbox', <InboxPage />)
    await screen.findByText('Mina assigned a Task to you')
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
    expect(await screen.findByText('Archived')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(api.inboxCommand).toHaveBeenCalledWith('i1', 'unarchive', { expectedVersion: 2 }))
    await waitFor(() => expect(api.inboxCommand).toHaveBeenCalledWith('i1', 'unread', { expectedVersion: 3 }))
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
  })

  it('does not offer an undo for the read toggle, which stays on the row', async () => {
    api.getInbox.mockResolvedValue({ items: [item()], nextCursor: null, unreadCount: 1, unreadCapped: false })
    api.inboxCommand.mockResolvedValue({ id: 'i1', state: 'READ', version: 2 })
    mount('/w/w/inbox', '/w/:workspaceId/inbox', <InboxPage />)
    await screen.findByText('Mina assigned a Task to you')
    fireEvent.click(screen.getByRole('button', { name: 'Mark read' }))
    await waitFor(() => expect(api.inboxCommand).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
  })

  it('says the Invitations filter is empty because no producer exists', async () => {
    mount('/w/w/inbox?box=invitations', '/w/:workspaceId/inbox', <InboxPage />)
    expect(await screen.findByText('This server does not create invitation notices yet.')).toBeTruthy()
    await waitFor(() => expect(api.getInbox).toHaveBeenCalledWith('w', expect.objectContaining({ filter: ['invitations'] })))
  })

  it('sends the unread Filter as state and ORs several types into one filter', async () => {
    mount('/w/w/inbox?view=inbox&type=mentions,replies&unread=1', '/w/:workspaceId/inbox', <InboxPage />)
    await waitFor(() => expect(api.getInbox).toHaveBeenCalledWith('w', expect.objectContaining({ view: 'inbox', filter: ['mentions', 'replies'], state: 'unread' })))
  })

  it('lets the unread Filter win over "show read", and keeps the View Options on this device', async () => {
    mount('/w/w/inbox?view=inbox', '/w/:workspaceId/inbox', <InboxPage />)
    await waitFor(() => expect(api.getInbox).toHaveBeenCalledWith('w', expect.objectContaining({ state: 'all' })))
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByLabelText('Show read notifications'))
    await waitFor(() => expect(api.getInbox).toHaveBeenCalledWith('w', expect.objectContaining({ state: 'unread' })))
    fireEvent.click(screen.getByLabelText('Show snoozed notifications'))
    await waitFor(() => expect(api.getInbox).toHaveBeenCalledWith('w', expect.objectContaining({ includeSnoozed: true })))
    expect(JSON.parse(localStorage.getItem('penfii.inbox.viewOptions') ?? '{}')).toEqual({ showRead: false, showSnoozed: true, groupByDay: true })
  })

  it('opens the archive, lists archived items by archivedAt and restores one with unarchive', async () => {
    api.getInbox.mockResolvedValue({ items: [item({ state: 'ARCHIVED', archivedAt: '2026-10-23T07:00:00Z' })], nextCursor: null, unreadCount: 0, unreadCapped: false })
    api.inboxCommand.mockResolvedValue({ id: 'i1', state: 'READ', version: 3 })
    mount('/w/w/inbox?view=archived', '/w/:workspaceId/inbox', <InboxPage />)
    await screen.findByText('Mina assigned a Task to you')
    expect(api.getInbox).toHaveBeenCalledWith('w', expect.objectContaining({ view: 'archived', state: 'all' }))
    expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Unread' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Restore to Inbox' }))
    await waitFor(() => expect(api.inboxCommand).toHaveBeenCalledWith('i1', 'unarchive', { expectedVersion: 1, until: undefined }))
  })

  it('tells an empty Inbox from a filter with no match', async () => {
    mount('/w/w/inbox?view=inbox', '/w/:workspaceId/inbox', <InboxPage />)
    expect(await screen.findByText('Your inbox is empty.')).toBeTruthy()
    cleanup()
    mount('/w/w/inbox?view=inbox&type=mentions', '/w/:workspaceId/inbox', <InboxPage />)
    expect(await screen.findByText('No notifications match')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Clear filters' })).toBeTruthy()
  })

  it('says how late a reminder arrived', async () => {
    api.getInbox.mockResolvedValue({ items: [item({ kind: 'reminder.due', params: { lateSeconds: 600 } })], nextCursor: null, unreadCount: 1, unreadCapped: false })
    mount('/w/w/inbox?box=reminders', '/w/:workspaceId/inbox', <InboxPage />)
    expect(await screen.findByText(/Arrived 10 min late/)).toBeTruthy()
  })

  it('builds links without leaking anything that was not given', () => {
    expect(inboxHref('w', { type: 'message', messageId: 'm', conversationId: 'c', threadRootId: 'r' })).toBe('/w/w/c/c/t/r?message=m')
    expect(inboxHref('w', { type: 'message', messageId: 'm', conversationId: 'c', threadRootId: null })).toBe('/w/w/c/c?message=m')
    expect(inboxHref('w', { type: 'message', messageId: 'm', conversationId: null, threadRootId: null })).toBeNull()
    expect(inboxHref('w', { type: 'project', projectId: 'p' })).toBe('/w/w/projects/p')
    expect(inboxHref('w', { type: 'ticket', ticketId: 't', projectId: 'p' })).toBe('/w/w/projects/p/work?panel=ticket:t')
    expect(inboxHref('w', { type: 'ticket', ticketId: 't', projectId: 'p', commentId: 'c' })).toBe('/w/w/projects/p/work?panel=ticket:t&comment=c')
  })
})

describe('Watch button', () => {
  it('follows and stops following, and the label says what it will do', async () => {
    api.getSubscription.mockResolvedValue({ targetKind: 'TICKET', targetId: 't1', mode: 'NONE', watching: false, version: 0 })
    api.watch.mockResolvedValue({ watching: true })
    mount('/x', '/x', <WatchButton kind="TICKET" targetId="t1" />)
    const button = await screen.findByRole('button', { name: 'Watch: get ordinary updates for this item' })
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(button)
    await waitFor(() => expect(api.watch).toHaveBeenCalledWith('TICKET', 't1'))
  })

  it('shows a followed item as pressed and unwatches it', async () => {
    api.getSubscription.mockResolvedValue({ targetKind: 'THREAD', targetId: 'r', mode: 'AUTO', watching: true, version: 1 })
    api.unwatch.mockResolvedValue({ watching: false })
    mount('/x', '/x', <WatchButton kind="THREAD" targetId="r" />)
    const button = await screen.findByRole('button', { name: 'Stop watching' })
    expect(button.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(button)
    await waitFor(() => expect(api.unwatch).toHaveBeenCalledWith('THREAD', 'r'))
  })
})

const response = (results: object[] = [], extra: object = {}) => ({ query: '', normalized: {}, results, nextCursor: null, status: { ready: true, unavailableKinds: [], stale: false }, ...extra })

describe('Search', () => {
  it('asks for nothing until something is typed', async () => {
    mount('/w/w/search', '/w/:workspaceId/search', <SearchPage />)
    await screen.findAllByText(/You only see what you can open/)
    expect(api.search).not.toHaveBeenCalled()
  })

  it('shows highlighted words and where each result leads', async () => {
    api.search.mockResolvedValue(response([
      { kind: 'ticket', id: 't1', title: 'PEN-1 Fix login', subtitle: 'PEN-1 · Alpha', snippet: [{ text: 'login', hit: true }, { text: ' broken', hit: false }], createdAt: null, fields: { projectId: 'p1', key: 'PEN-1' } },
      { kind: 'message', id: 'm1', title: 'Mina', subtitle: 'general', snippet: [], createdAt: null, fields: { conversationId: 'c1', threadRootId: null } },
    ]))
    mount('/w/w/search?q=login', '/w/:workspaceId/search', <SearchPage />)
    const mark = await screen.findByText('login', { selector: 'mark' })
    expect(mark).toBeTruthy()
    expect(api.search).toHaveBeenCalledWith('w', expect.objectContaining({ q: 'login', kind: 'all' }))
    expect(screen.getByText('PEN-1 Fix login').closest('a')?.getAttribute('href')).toBe('/w/w/projects/p1/work?panel=ticket:t1')
    expect(screen.getByText('Mina').closest('a')?.getAttribute('href')).toBe('/w/w/c/c1?message=m1')
  })

  it('turns a chip into the same text a person could type', async () => {
    api.search.mockResolvedValue(response())
    mount('/w/w/search?q=deploy', '/w/:workspaceId/search', <SearchPage />)
    await screen.findByText('No results.')
    fireEvent.click(screen.getByRole('button', { name: 'Assigned to me' }))
    await waitFor(() => expect(api.search).toHaveBeenCalledWith('w', expect.objectContaining({ q: 'deploy assignee:me' })))
  })

  it('explains an invalid status and points to the State chip', async () => {
    api.search.mockRejectedValue(new ApiError(400, 'invalid_status', 'x', { token: 'status:review' }))
    mount('/w/w/search?q=status:review', '/w/:workspaceId/search', <SearchPage />)
    expect(await screen.findByText(/status:review.*not-started, in-progress, done or canceled/)).toBeTruthy()
  })

  it('says search is unavailable without blaming the query, and offers a retry', async () => {
    api.search.mockRejectedValue(new ApiError(503, 'search_unavailable', 'x', { retryable: true }))
    mount('/w/w/search?q=anything', '/w/:workspaceId/search', <SearchPage />)
    expect(await screen.findByText(/Search is not available right now/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('lets a person settle an ambiguous name by choosing one', async () => {
    api.search.mockRejectedValueOnce(new ApiError(400, 'ambiguous_filter', 'x', { token: 'from:kim', candidates: [{ id: 'u1', name: 'Kim A' }, { id: 'u2', name: 'Kim B' }] }))
    api.search.mockResolvedValue(response())
    mount('/w/w/search?q=from:kim', '/w/:workspaceId/search', <SearchPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Kim B' }))
    await waitFor(() => expect(api.search).toHaveBeenLastCalledWith('w', expect.objectContaining({ q: 'from:u2' })))
  })

  it('tells which kinds are still being indexed', async () => {
    api.search.mockResolvedValue(response([], { status: { ready: false, unavailableKinds: ['ticket'], stale: false } }))
    mount('/w/w/search?q=x', '/w/:workspaceId/search', <SearchPage />)
    expect(await screen.findByText(/Ticket is still being indexed/)).toBeTruthy()
  })

  it('leads each kind of result to its place', () => {
    const base = { title: 't', subtitle: null, snippet: [], createdAt: null }
    expect(resultHref('w', { ...base, kind: 'space', id: 'c1', fields: { spaceKind: 'CHANNEL', projectId: 'p' } })).toBe('/w/w/projects/p/chat/c1')
    expect(resultHref('w', { ...base, kind: 'space', id: 'tm', fields: { spaceKind: 'TEAM' } })).toBe('/w/w/teams/tm')
    expect(resultHref('w', { ...base, kind: 'view', id: 'v', fields: { targetKind: 'WORKSPACE' } })).toBe('/w/w/my-work?v=v')
    expect(resultHref('w', { ...base, kind: 'file', id: 'f', fields: { conversationId: 'c', threadRootId: 'r' } })).toBe('/w/w/c/c/t/r')
    expect(resultHref('w', { ...base, kind: 'message', id: 'm', fields: { conversationId: 'c', threadRootId: null } })).toBe('/w/w/c/c?message=m')
    expect(resultHref('w', { ...base, kind: 'message', id: 'm', fields: { conversationId: 'c', threadRootId: 'r' } })).toBe('/w/w/c/c/t/r?message=m')
  })
})

describe('Project permissions', () => {
  const permissions = {
    members: [
      { userId: 'a', displayName: 'Admin', role: 'ADMIN', source: 'DIRECT', canWaiveDependencies: false, canManagePins: false, designatable: false },
      { userId: 'e', displayName: 'Edie', role: 'EDITOR', source: 'DIRECT', canWaiveDependencies: false, canManagePins: true, designatable: true },
      { userId: 'v', displayName: 'Vic', role: 'VIEWER', source: 'DIRECT', canWaiveDependencies: false, canManagePins: false, designatable: false },
    ],
    viaGroups: [], teams: [{ teamId: 't', name: 'Builders', role: 'EDITOR', memberCount: 3 }, { teamId: 'q', name: 'Linked', role: null, memberCount: 2 }],
    capabilities: ['dependency_waiver', 'pin_management'],
    recentChanges: [{ at: '2026-10-22T07:00:00Z', actorName: 'Admin', userName: 'Edie', userId: 'e', before: { canWaiveDependencies: false, canManagePins: false }, after: { canWaiveDependencies: false, canManagePins: true } }],
  }

  it('lets an admin designate only a direct editor and shows the trail', async () => {
    api.getProjectBoard.mockResolvedValue({ canManageWorkflow: true, states: [] })
    api.getProjectPermissions.mockResolvedValue(permissions)
    api.setDesignation.mockResolvedValue({})
    mount('/w/w/projects/p/settings', '/w/:workspaceId/projects/:projectId/settings', <ProjectSettings workspaceId="w" projectId="p" />)
    const waive = await screen.findByRole('checkbox', { name: 'Edie: Waive dependencies' })
    expect(screen.queryByRole('checkbox', { name: /Vic/ })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: /Admin/ })).toBeNull()
    expect((screen.getByRole('checkbox', { name: 'Edie: Manage Pins' }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(waive)
    await waitFor(() => expect(api.setDesignation).toHaveBeenCalledWith('p', 'e', { canWaiveDependencies: true, canManagePins: true }))
    expect(screen.getByText(/Admin changed Edie’s abilities: none → Manage Pins/)).toBeTruthy()
    expect(screen.getByText(/Builders · 3 people/)).toBeTruthy()
    expect((screen.getByLabelText('Builders: Team role') as HTMLSelectElement).value).toBe('EDITOR')
    expect((screen.getByLabelText('Linked: Team role') as HTMLSelectElement).value).toBe('')
  })

  it('shows the choice at once, locks that row while it saves, then reloads from the server', async () => {
    api.getProjectBoard.mockResolvedValue({ canManageWorkflow: true, states: [] })
    api.getProjectPermissions.mockResolvedValue(permissions)
    api.getProjectPins.mockResolvedValue({ pins: [], canManage: true })
    let finish: (value: unknown) => void = () => undefined
    api.setDesignation.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    mount('/w/w/projects/p/settings', '/w/:workspaceId/projects/:projectId/settings', <ProjectSettings workspaceId="w" projectId="p" />)
    const waive = (await screen.findByRole('checkbox', { name: 'Edie: Waive dependencies' })) as HTMLInputElement
    fireEvent.click(waive)
    await waitFor(() => expect(waive.disabled).toBe(true))
    expect(waive.checked).toBe(true)
    const loads = api.getProjectPermissions.mock.calls.length
    finish({})
    await waitFor(() => expect(waive.disabled).toBe(false))
    expect(api.getProjectPermissions.mock.calls.length).toBeGreaterThan(loads)
    // The server still says no, so the reloaded row shows what it stores.
    expect(waive.checked).toBe(false)
  })

  // The refusal and the return to the saved role are one update (same rule as the last team manager's role).
  it('never shows the refused role next to the refusal to change a Project member\'s role', async () => {
    api.getProjectBoard.mockResolvedValue({ canManageWorkflow: true, states: [] })
    api.getProjectPermissions.mockResolvedValue(permissions)
    api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
    api.setProjectGrant.mockRejectedValue(new ApiError(409, 'last_project_admin', 'a Project keeps one admin'))
    const view = mount('/w/w/projects/p/settings', '/w/:workspaceId/projects/:projectId/settings', <ProjectSettings workspaceId="w" projectId="p" />)
    const select = (await screen.findByLabelText('Vic: Role')) as HTMLSelectElement
    const saved = select.value
    const together: string[] = []
    const watch = new MutationObserver(() => {
      if (/keeps at least one admin/.test(view.container.textContent ?? '') && select.value !== saved) together.push(select.value)
    })
    watch.observe(view.container, { childList: true, subtree: true, characterData: true, attributes: true })
    fireEvent.change(select, { target: { value: saved === 'EDITOR' ? 'VIEWER' : 'EDITOR' } })
    expect(await screen.findByText(/keeps at least one admin/)).toBeTruthy()
    await waitFor(() => expect(select.value).toBe(saved))
    await new Promise((resolve) => setTimeout(resolve, 0))
    watch.disconnect()
    expect(together, 'the refused role was shown while its refusal was').toEqual([])
  })

  it('manages direct roles, Team links and the role a Team gives, one separate action each', async () => {
    api.getProjectBoard.mockResolvedValue({ canManageWorkflow: true, states: [] })
    api.getProjectPermissions.mockResolvedValue(permissions)
    api.getSpace.mockResolvedValue({ teams: [{ id: 't', name: 'Builders' }, { id: 'q', name: 'Linked' }, { id: 'z', name: 'Free' }], projects: [], channels: [], dms: [] })
    api.searchDirectory.mockResolvedValue({ results: [{ type: 'person', person: { id: 'n', displayName: 'Nina', username: 'nina', email: 'n@x', organizationId: 'o', organizationName: 'O', affiliation: [] } }] })
    for (const call of [api.setProjectGrant, api.removeProjectGrant, api.linkProjectTeam, api.unlinkProjectTeam, api.setProjectTeamRole]) call.mockResolvedValue(undefined)
    mount('/w/w/projects/p/settings', '/w/:workspaceId/projects/:projectId/settings', <ProjectSettings workspaceId="w" projectId="p" />)
    fireEvent.change(await screen.findByLabelText('Vic: Role'), { target: { value: 'EDITOR' } })
    await waitFor(() => expect(api.setProjectGrant).toHaveBeenCalledWith('p', 'v', 'EDITOR', 'VIEWER'))
    fireEvent.click(screen.getByRole('button', { name: 'Remove Vic' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove access' }))
    await waitFor(() => expect(api.removeProjectGrant).toHaveBeenCalledWith('p', 'v'))
    // A new person is given the chosen role: the select is labelled Role on the page and starts at the least access (PR-05).
    const newRole = screen.getByLabelText('Role') as HTMLSelectElement
    expect(newRole.closest('label')?.textContent).toContain('Role')
    expect(newRole.value).toBe('VIEWER')
    fireEvent.change(newRole, { target: { value: 'EDITOR' } })
    fireEvent.click(await screen.findByRole('button', { name: /Nina/ }))
    await waitFor(() => expect(api.setProjectGrant).toHaveBeenCalledWith('p', 'n', 'EDITOR', null))
    // Linking a Team gives nothing; a role is a second step, and ending it keeps the link.
    fireEvent.change(screen.getByLabelText('Team to link'), { target: { value: 'z' } })
    fireEvent.click(screen.getByRole('button', { name: 'Link team' }))
    await waitFor(() => expect(api.linkProjectTeam).toHaveBeenCalledWith('p', 'z'))
    expect(api.setProjectTeamRole).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Linked: Team role'), { target: { value: 'VIEWER' } })
    await waitFor(() => expect(api.setProjectTeamRole).toHaveBeenCalledWith('p', 'q', 'VIEWER', null))
    fireEvent.change(screen.getByLabelText('Builders: Team role'), { target: { value: '' } })
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove access' }))
    await waitFor(() => expect(api.setProjectTeamRole).toHaveBeenCalledWith('p', 't', null, 'EDITOR'))
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Builders' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove access' }))
    await waitFor(() => expect(api.unlinkProjectTeam).toHaveBeenCalledWith('p', 't'))
    // A Team linked without a role gives nothing, so unlinking it asks nothing.
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Linked' }))
    await waitFor(() => expect(api.unlinkProjectTeam).toHaveBeenCalledWith('p', 'q'))
  })

  // PFI-239: a grant someone else changed first is refused; the person is told and sees the value that stands.
  it('says that a role was changed by someone else and shows the one that stands', async () => {
    api.getProjectBoard.mockResolvedValue({ canManageWorkflow: true, states: [] })
    api.getProjectPermissions.mockResolvedValue(permissions)
    api.setProjectGrant.mockImplementation(() => {
      api.getProjectPermissions.mockResolvedValue({ ...permissions, members: permissions.members.map((member) => (member.userId === 'v' ? { ...member, role: 'ADMIN' } : member)) })
      return Promise.reject(new ApiError(409, 'version_conflict', 'conflict'))
    })
    mount('/w/w/projects/p/settings', '/w/:workspaceId/projects/:projectId/settings', <ProjectSettings workspaceId="w" projectId="p" />)
    fireEvent.change(await screen.findByLabelText('Vic: Role'), { target: { value: 'EDITOR' } })
    expect(await screen.findByText('Someone else changed this first. The latest values are loaded. Try again.')).toBeTruthy()
    await waitFor(() => expect((screen.getByLabelText('Vic: Role') as HTMLSelectElement).value).toBe('ADMIN'))
  })

  it('says who loses access before a change takes it away, and changes nothing on Go back (PR-21)', async () => {
    api.getProjectBoard.mockResolvedValue({ canManageWorkflow: true, states: [] })
    api.getProjectPermissions.mockResolvedValue(permissions)
    for (const call of [api.removeProjectGrant, api.unlinkProjectTeam, api.setProjectTeamRole]) call.mockResolvedValue(undefined)
    mount('/w/w/projects/p/settings', '/w/:workspaceId/projects/:projectId/settings', <ProjectSettings workspaceId="w" projectId="p" />)
    const role = (await screen.findByLabelText('Builders: Team role')) as HTMLSelectElement
    fireEvent.change(role, { target: { value: '' } })
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('The 3 people of Builders lose the access this Team gives them')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Go back' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(role.value).toBe('EDITOR')
    fireEvent.click(screen.getByRole('button', { name: 'Remove Vic' }))
    expect((await screen.findByRole('dialog')).textContent).toContain('Vic loses the role given here')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Go back' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.removeProjectGrant).not.toHaveBeenCalled()
    expect(api.setProjectTeamRole).not.toHaveBeenCalled()
    // Giving a Team another role keeps its people in: nothing to confirm.
    fireEvent.change(role, { target: { value: 'VIEWER' } })
    await waitFor(() => expect(api.setProjectTeamRole).toHaveBeenCalledWith('p', 't', 'VIEWER', 'EDITOR'))
  })

  it('invites a whole team as team access, or picked members as direct roles', async () => {
    api.getProjectBoard.mockResolvedValue({ canManageWorkflow: true, states: [] })
    api.getProjectPermissions.mockResolvedValue(permissions)
    api.getSpace.mockResolvedValue({ teams: [{ id: 't', name: 'Builders' }, { id: 'q', name: 'Linked' }, { id: 'z', name: 'Free' }], projects: [], channels: [], dms: [] })
    api.searchDirectory.mockResolvedValue({ results: [] })
    api.getProjectTeamMembers.mockResolvedValue([{ userId: 'm1', displayName: 'Mina' }, { userId: 'v', displayName: 'Vic' }])
    for (const call of [api.setProjectGrant, api.linkProjectTeam, api.setProjectTeamRole]) call.mockResolvedValue(undefined)
    mount('/w/w/projects/p/settings', '/w/:workspaceId/projects/:projectId/settings', <ProjectSettings workspaceId="w" projectId="p" />)
    // The whole team: any team, linked first when needed, then a team role. No direct grant is made.
    fireEvent.change(await screen.findByLabelText('Team'), { target: { value: 'z' } })
    fireEvent.change(screen.getByLabelText('Invite role'), { target: { value: 'EDITOR' } })
    fireEvent.click(screen.getByRole('button', { name: 'Invite the whole team' }))
    await waitFor(() => expect(api.setProjectTeamRole).toHaveBeenCalledWith('p', 'z', 'EDITOR', null))
    expect(api.linkProjectTeam).toHaveBeenCalledWith('p', 'z')
    expect(api.setProjectGrant).not.toHaveBeenCalled()
    // Picked members: only linked teams are offered, those who already have a direct role are not, and each pick is a direct grant.
    fireEvent.click(screen.getByLabelText('Pick people from a team'))
    const options = Array.from((screen.getByLabelText('Team') as HTMLSelectElement).options).map((option) => option.textContent)
    expect(options).toEqual(['—', 'Builders', 'Linked'])
    fireEvent.change(screen.getByLabelText('Team'), { target: { value: 't' } })
    expect(await screen.findByLabelText('Mina')).toBeTruthy()
    expect(screen.queryByLabelText('Vic')).toBeNull()
    fireEvent.click(screen.getByLabelText('Mina'))
    fireEvent.click(screen.getByRole('button', { name: 'Add the people picked' }))
    await waitFor(() => expect(api.setProjectGrant).toHaveBeenCalledWith('p', 'm1', 'EDITOR', null))
    expect(api.setProjectTeamRole).toHaveBeenCalledTimes(1)
  })

  // PFI-308: a person somebody else gave a role meanwhile keeps it, and does not stop the people after them.
  it('adds the others past a person who got a role meanwhile, and changes that one only over the role shown', async () => {
    const refused = () => Promise.reject(new ApiError(409, 'version_conflict', 'conflict'))
    const bea = (role: string) => ({ ...permissions, members: [...permissions.members, { ...permissions.members[0], userId: 'b', displayName: 'Bea', role }] })
    api.getProjectBoard.mockResolvedValue({ canManageWorkflow: true, states: [] })
    api.getProjectPermissions.mockResolvedValue(permissions)
    api.getSpace.mockResolvedValue({ teams: [{ id: 't', name: 'Builders' }], projects: [], channels: [], dms: [] })
    api.searchDirectory.mockResolvedValue({ results: [] })
    api.getProjectTeamMembers.mockResolvedValue([{ userId: 'a1', displayName: 'Ana' }, { userId: 'b', displayName: 'Bea' }, { userId: 'c', displayName: 'Cy' }])
    api.setProjectGrant.mockImplementation((_project: string, userId: string) => {
      if (userId !== 'b') return Promise.resolve()
      api.getProjectPermissions.mockResolvedValue(bea('ADMIN'))
      return refused()
    })
    mount('/w/w/projects/p/settings', '/w/:workspaceId/projects/:projectId/settings', <ProjectSettings workspaceId="w" projectId="p" />)
    fireEvent.click(await screen.findByLabelText('Pick people from a team'))
    fireEvent.change(screen.getByLabelText('Team'), { target: { value: 't' } })
    for (const name of ['Ana', 'Bea', 'Cy']) fireEvent.click(await screen.findByLabelText(name))
    fireEvent.click(screen.getByRole('button', { name: 'Add the people picked' }))
    expect(await screen.findByText('Added 2.')).toBeTruthy()
    expect(api.setProjectGrant.mock.calls.map((call) => [call[1], call[3]])).toEqual([['a1', null], ['b', null], ['c', null]])
    expect(screen.getByText('Already has a direct role; not changed (now: Admin)')).toBeTruthy()
    // Changed again just before the press: refused, and the row shows the newer role.
    api.setProjectGrant.mockImplementation(() => {
      api.getProjectPermissions.mockResolvedValue(bea('EDITOR'))
      return refused()
    })
    const use = () => screen.getByRole('button', { name: 'Change to the chosen role: Bea' }) as HTMLButtonElement
    await waitFor(() => expect(use().disabled).toBe(false))
    fireEvent.click(use())
    expect(await screen.findByText('Already has a direct role; not changed (now: Editor)')).toBeTruthy()
    expect(api.setProjectGrant).toHaveBeenLastCalledWith('p', 'b', 'VIEWER', 'ADMIN')
    api.setProjectGrant.mockResolvedValue(undefined)
    await waitFor(() => expect(use().disabled).toBe(false))
    fireEvent.click(use())
    expect(await screen.findByText('Role changed')).toBeTruthy()
    expect(api.setProjectGrant).toHaveBeenLastCalledWith('p', 'b', 'VIEWER', 'EDITOR')
    // The list goes when the Team changes.
    fireEvent.change(screen.getByLabelText('Team'), { target: { value: '' } })
    expect(screen.queryByText('Added 2.')).toBeNull()
  })

  it('lists a picked person who got a direct role before the press, and keeps the row when changing it fails', async () => {
    const withBea = { ...permissions, members: [...permissions.members, { ...permissions.members[0], userId: 'b', displayName: 'Bea', role: 'ADMIN' }] }
    api.getProjectBoard.mockResolvedValue({ canManageWorkflow: true, states: [] })
    api.getProjectPermissions.mockResolvedValue(permissions)
    api.getSpace.mockResolvedValue({ teams: [{ id: 't', name: 'Builders' }], projects: [], channels: [], dms: [] })
    api.searchDirectory.mockResolvedValue({ results: [] })
    api.getProjectTeamMembers.mockResolvedValue([{ userId: 'a1', displayName: 'Ana' }, { userId: 'b', displayName: 'Bea' }])
    api.setProjectGrant.mockResolvedValue(undefined)
    // Another change on the page reads the permissions again, and Bea has a role by then.
    api.setProjectTeamRole.mockImplementation(() => {
      api.getProjectPermissions.mockResolvedValue(withBea)
      return Promise.resolve()
    })
    mount('/w/w/projects/p/settings', '/w/:workspaceId/projects/:projectId/settings', <ProjectSettings workspaceId="w" projectId="p" />)
    fireEvent.click(await screen.findByLabelText('Pick people from a team'))
    fireEvent.change(screen.getByLabelText('Team'), { target: { value: 't' } })
    for (const name of ['Ana', 'Bea']) fireEvent.click(await screen.findByLabelText(name))
    fireEvent.change(screen.getByLabelText('Linked: Team role'), { target: { value: 'VIEWER' } })
    await screen.findByLabelText('Bea: Role')
    fireEvent.click(screen.getByRole('button', { name: 'Add the people picked' }))
    expect(await screen.findByText('Added 1.')).toBeTruthy()
    expect(screen.getByText('Already has a direct role; not changed (now: Admin)')).toBeTruthy()
    expect(api.setProjectGrant.mock.calls.map((call) => call[1])).toEqual(['a1'])
    api.setProjectGrant.mockRejectedValue(new ApiError(409, 'last_project_admin', 'last admin'))
    const use = () => screen.getByRole('button', { name: 'Change to the chosen role: Bea' }) as HTMLButtonElement
    await waitFor(() => expect(use().disabled).toBe(false))
    fireEvent.click(use())
    expect(await screen.findByText('The role could not be changed')).toBeTruthy()
    expect(screen.getByText('Already has a direct role; not changed (now: Admin)')).toBeTruthy()
    expect(screen.queryByText('Could not be added')).toBeNull()
    expect(use()).toBeTruthy()
  })

  it('sends nobody who is no longer shown, and offers no button without a Team', async () => {
    let linked = true
    api.getProjectBoard.mockResolvedValue({ canManageWorkflow: true, states: [] })
    api.getProjectPermissions.mockImplementation(() => Promise.resolve(linked ? permissions : { ...permissions, teams: [] }))
    api.getSpace.mockResolvedValue({ teams: [{ id: 't', name: 'Builders' }], projects: [], channels: [], dms: [] })
    api.searchDirectory.mockResolvedValue({ results: [] })
    api.getProjectTeamMembers.mockResolvedValue([{ userId: 'a1', displayName: 'Ana' }, { userId: 'b', displayName: 'Bea' }])
    api.setProjectGrant.mockResolvedValue(undefined)
    const { client: queryClient } = mount('/w/w/projects/p/settings', '/w/:workspaceId/projects/:projectId/settings', <ProjectSettings workspaceId="w" projectId="p" />)
    fireEvent.click(await screen.findByLabelText('Pick people from a team'))
    fireEvent.change(screen.getByLabelText('Team'), { target: { value: 't' } })
    for (const name of ['Ana', 'Bea']) fireEvent.click(await screen.findByLabelText(name))
    // Bea leaves the Team, and the roster is read again.
    api.getProjectTeamMembers.mockResolvedValue([{ userId: 'a1', displayName: 'Ana' }])
    await act(() => queryClient.invalidateQueries())
    await waitFor(() => expect(screen.queryByLabelText('Bea')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Add the people picked' }))
    expect(await screen.findByText('Added 1.')).toBeTruthy()
    expect(screen.getByText('Could not be added')).toBeTruthy()
    expect(api.setProjectGrant.mock.calls.map((call) => call[1])).toEqual(['a1'])
    // The Team is unlinked while somebody is picked.
    fireEvent.click(await screen.findByLabelText('Ana'))
    linked = false
    await act(() => queryClient.invalidateQueries())
    await waitFor(() => expect((screen.getByRole('button', { name: 'Add the people picked' }) as HTMLButtonElement).disabled).toBe(true))
  })

  it('keeps the role another admin gave a whole Team meanwhile, and says so', async () => {
    api.getProjectBoard.mockResolvedValue({ canManageWorkflow: true, states: [] })
    api.getProjectPermissions.mockResolvedValue(permissions)
    api.getSpace.mockResolvedValue({ teams: [{ id: 'z', name: 'Free' }], projects: [], channels: [], dms: [] })
    api.searchDirectory.mockResolvedValue({ results: [] })
    api.linkProjectTeam.mockResolvedValue(undefined)
    api.setProjectTeamRole.mockRejectedValue(new ApiError(409, 'version_conflict', 'conflict'))
    mount('/w/w/projects/p/settings', '/w/:workspaceId/projects/:projectId/settings', <ProjectSettings workspaceId="w" projectId="p" />)
    fireEvent.change(await screen.findByLabelText('Team'), { target: { value: 'z' } })
    fireEvent.click(screen.getByRole('button', { name: 'Invite the whole team' }))
    expect(await screen.findByText('Someone else changed this first. The latest values are loaded. Try again.')).toBeTruthy()
    expect(api.setProjectTeamRole).toHaveBeenCalledTimes(1)
    expect(api.setProjectTeamRole).toHaveBeenCalledWith('p', 'z', 'VIEWER', null)
  })

  it.each([
    ['is refused', new ApiError(409, 'other', 'x'), 'Could not change permissions'],
    ['has no answer', new ApiError(502, 'error', 'HTTP 502'), /we do not know whether it was done/],
  ])('says what is known when a designation %s', async (_why, cause, text) => {
    api.getProjectBoard.mockResolvedValue({ canManageWorkflow: true, states: [] })
    api.getProjectPermissions.mockResolvedValue(permissions)
    api.getProjectPins.mockResolvedValue({ pins: [], canManage: true })
    api.setDesignation.mockRejectedValue(cause)
    mount('/w/w/projects/p/settings', '/w/:workspaceId/projects/:projectId/settings', <ProjectSettings workspaceId="w" projectId="p" />)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Edie: Waive dependencies' }))
    expect(await screen.findByText(text)).toBeTruthy()
  })

  it('keeps the settings of an archived Project for its admin, although the Board answers that nothing can be changed (PFI-156)', async () => {
    api.getProjectBoard.mockResolvedValue({ canManageWorkflow: false, canEdit: false, states: [] })
    api.getSpace.mockResolvedValue({ teams: [], channels: [], dms: [], projects: [{ id: 'p', name: 'Old', archivedAt: '2026-12-01T00:00:00Z', canManage: true }] })
    api.getProjectPermissions.mockResolvedValue(permissions)
    api.getProjectPins.mockResolvedValue({ pins: [], canManage: true })
    api.getProjectLabels.mockResolvedValue([])
    api.listLabelGroups.mockResolvedValue([])
    api.listTicketTemplates.mockResolvedValue([])
    mount('/w/w/projects/p/settings', '/w/:workspaceId/projects/:projectId/settings', <ProjectSettings workspaceId="w" projectId="p" />)
    expect(await screen.findByRole('note', { name: 'Archived' })).toBeTruthy()
    expect(screen.queryByText('Only a Project admin can see these settings.')).toBeNull()
    // Templates and labels are shown, but frozen with the other cards: nothing in them can be reached or changed.
    expect(await screen.findByRole('heading', { name: 'Labels' })).toBeTruthy()
    expect(document.querySelector('.life-frozen')?.hasAttribute('inert')).toBe(true)
    expect(document.querySelector('.life-frozen')?.querySelector('.templates-card')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'New group' })).toBeNull()
  })

  it('shows the templates, labels, estimate unit and calendar of an archived Project as values with a read-only state, without pickers or arrows (PFI-178)', async () => {
    api.getProjectBoard.mockResolvedValue({ canManageWorkflow: false, canEdit: false, states: [], estimateUnit: 'POINTS' })
    api.getSpace.mockResolvedValue({ teams: [], channels: [], dms: [], projects: [{ id: 'p', name: 'Old', archivedAt: '2026-12-01T00:00:00Z', canManage: true }] })
    api.getProjectPermissions.mockResolvedValue(permissions)
    api.getProjectPins.mockResolvedValue({ pins: [], canManage: true })
    api.getProjectLabels.mockResolvedValue([{ id: 'l1', name: 'bug', groupId: null }])
    api.listLabelGroups.mockResolvedValue([])
    api.listTicketTemplates.mockResolvedValue([{ id: 'tt1', name: 'Bug report', summary: 'for bugs', isDefault: true, version: 1, unavailable: [], labelIds: [] }])
    api.getProjectCalendar.mockResolvedValue({ calendar: { version: 2, timeZone: 'Asia/Seoul', definition: { version: 1, week: { mon: [{ from: '09:00', to: '18:00' }] }, holidays: [] } }, suggestion: null, canManage: true })
    mount('/w/w/projects/p/settings', '/w/:workspaceId/projects/:projectId/settings', <ProjectSettings workspaceId="w" projectId="p" />)
    expect(await screen.findByText('Bug report')).toBeTruthy()
    const frozen = document.querySelector('.life-frozen') as HTMLElement
    await waitFor(() => expect(frozen.querySelector('.calendar-settings .prop-frozen')).not.toBeNull())
    // One read-only state on each card, the values as text, and nothing that opens, adds or changes.
    expect(within(frozen).getAllByText('Read only')).toHaveLength(4)
    expect(frozen.querySelectorAll('select, input, textarea')).toHaveLength(0)
    expect(within(frozen).queryByRole('button')).toBeNull()
    expect(within(frozen).getByText('Asia/Seoul')).toBeTruthy()
    expect(within(frozen).getByText('09:00–18:00')).toBeTruthy()
    expect(within(frozen).getByText('Default')).toBeTruthy()
  })

  it('shows a person the Space does not list as an admin of the archived Project only the labels, to read (PFI-169)', async () => {
    api.getProjectBoard.mockResolvedValue({ canManageWorkflow: false, canEdit: false, states: [] })
    api.getSpace.mockResolvedValue({ teams: [], channels: [], dms: [], projects: [{ id: 'p', name: 'Old', archivedAt: '2026-12-01T00:00:00Z', canManage: false }] })
    api.getProjectLabels.mockResolvedValue([])
    api.listLabelGroups.mockResolvedValue([])
    mount('/w/w/projects/p/settings', '/w/:workspaceId/projects/:projectId/settings', <ProjectSettings workspaceId="w" projectId="p" />)
    expect(await screen.findByRole('heading', { name: 'Labels' })).toBeTruthy()
    expect(screen.queryByText('Only a Project admin can see these settings.')).toBeNull()
    expect(api.getProjectPermissions).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'New group' })).toBeNull()
  })

  it('shows someone who is not an admin only the cards they may use, not the permissions', async () => {
    api.getProjectBoard.mockResolvedValue({ canManageWorkflow: false, canEdit: false })
    api.getProjectLabels.mockResolvedValue([])
    api.listLabelGroups.mockResolvedValue([])
    mount('/w/w/projects/p/settings', '/w/:workspaceId/projects/:projectId/settings', <ProjectSettings workspaceId="w" projectId="p" />)
    expect(await screen.findByRole('heading', { name: 'Labels' })).toBeTruthy()
    expect(screen.queryByText('Only a Project admin can see these settings.')).toBeNull()
    expect(api.getProjectPermissions).not.toHaveBeenCalled()
  })
})

describe('Notification settings', () => {
  it('keeps Save and its message in one action row that sticks to the bottom of a long form', async () => {
    api.getNotificationPreferences.mockResolvedValue({ level: 'ALL', dnd: { enabled: false, schedule: null, snoozeUntil: null }, external: {}, version: 4, dndActive: false })
    api.getMutedChannels.mockResolvedValue({ channelIds: [] })
    api.saveNotificationPreferences.mockResolvedValue({})
    mount('/x', '/x', <NotificationSettings />)
    const save = await screen.findByRole('button', { name: 'Save notification settings' })
    const row = save.closest('.settings-actions')
    expect(row).not.toBeNull()
    fireEvent.click(save)
    await waitFor(() => expect(row?.querySelector('[role="status"]')).not.toBeNull())
  })

  it('saves the level with the version it was read at', async () => {
    api.getNotificationPreferences.mockResolvedValue({ level: 'ALL', dnd: { enabled: false, schedule: null, snoozeUntil: null }, external: {}, version: 4, dndActive: false })
    api.getMutedChannels.mockResolvedValue({ channelIds: [] })
    api.saveNotificationPreferences.mockResolvedValue({})
    mount('/x', '/x', <NotificationSettings />)
    fireEvent.click(await screen.findByLabelText('Only what is addressed to me'))
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))
    await waitFor(() => expect(api.saveNotificationPreferences).toHaveBeenCalledWith(expect.objectContaining({ level: 'DIRECT_ONLY', expectedVersion: 4 })))
  })

  it('unmutes a channel', async () => {
    api.getNotificationPreferences.mockResolvedValue({ level: 'ALL', dnd: { enabled: false, schedule: null, snoozeUntil: null }, external: {}, version: 1, dndActive: false })
    api.getMutedChannels.mockResolvedValue({ channelIds: ['c1'] })
    api.muteChannel.mockResolvedValue(undefined)
    mount('/x', '/x', <NotificationSettings />)
    fireEvent.click(await screen.findByRole('button', { name: 'Unmute' }))
    await waitFor(() => expect(api.muteChannel).toHaveBeenCalledWith('c1', false))
  })
})

describe('Favorite folders and Later reminders', () => {
  const fav = (targetId: string, title: string, folderId: string | null = null) => ({ kind: 'PROJECT', targetId, available: true, title, subtitle: null, projectId: targetId, teamId: null, viewTarget: null, layout: null, position: 1, createdAt: '', folderId })

  it('shows a folder with its Favorites, moves one in, and deletes a folder without losing the Favorites', async () => {
    api.getFavorites.mockResolvedValue([fav('p1', 'Alpha', 'f1'), fav('p2', 'Beta')])
    api.getFavoriteFolders.mockResolvedValue([{ id: 'f1', name: 'Daily', position: 1 }])
    api.moveFavorite.mockResolvedValue(undefined)
    api.deleteFavoriteFolder.mockResolvedValue({ movedToTopLevel: 1 })
    mount('/w/w/saved', '/w/:workspaceId/saved', <SavedPage workspaceId="w" />)
    const folder = await screen.findByRole('region', { name: 'Daily' })
    expect(within(folder).getByText('Alpha')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Move Beta to a folder'), { target: { value: 'f1' } })
    await waitFor(() => expect(api.moveFavorite).toHaveBeenCalledWith('w', 'PROJECT', 'p2', 'f1'))
    fireEvent.click(within(folder).getByRole('button', { name: 'Delete folder' }))
    await waitFor(() => expect(api.deleteFavoriteFolder).toHaveBeenCalledWith('f1'))
    expect(await screen.findByText('Moved 1 to the top level')).toBeTruthy()
  })

  it('creates a folder and reports a duplicate name', async () => {
    api.createFavoriteFolder.mockRejectedValue(new ApiError(409, 'folder_name_taken', 'x'))
    mount('/w/w/saved', '/w/:workspaceId/saved', <SavedPage workspaceId="w" />)
    fireEvent.change(await screen.findByLabelText('Folder name'), { target: { value: 'Daily' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create folder' }))
    await waitFor(() => expect(api.createFavoriteFolder).toHaveBeenCalledWith('w', 'Daily'))
    expect(await screen.findByText('A folder with this name already exists')).toBeTruthy()
  })

  it('sets a reminder from a preset on a Later card', async () => {
    api.getLater.mockResolvedValue([{ id: 'l1', kind: 'MESSAGE', targetId: 'm1', available: true, title: 'ping me', subtitle: 'Mina · #general', projectId: null, teamId: null, viewTarget: null, layout: null, conversationId: 'c1', note: null, state: 'ACTIVE', version: 1, createdAt: '', updatedAt: '', reminder: null }])
    api.setReminder.mockResolvedValue({})
    mount('/w/w/saved', '/w/:workspaceId/saved', <SavedPage workspaceId="w" />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Later' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remind me' }))
    fireEvent.click(await screen.findByRole('button', { name: 'In 10 minutes' }))
    await waitFor(() => expect(api.setReminder).toHaveBeenCalledWith('l1', expect.objectContaining({ dueAt: expect.any(String), timeZone: expect.any(String) })))
  })
})

describe('Reminder times', () => {
  it('offers only times that are still ahead, in the person’s own clock', () => {
    const noon = new Date(2026, 9, 21, 12, 0, 0)
    const ids = reminderPresets(noon).map((p) => p.id)
    expect(ids).toEqual(['in10', 'later', 'tomorrow', 'nextWeek'])
    const lateEvening = new Date(2026, 9, 21, 19, 0, 0)
    expect(reminderPresets(lateEvening).map((p) => p.id)).toEqual(['in10', 'tomorrow', 'nextWeek'])
    const monday = reminderPresets(noon).find((p) => p.id === 'nextWeek')!.at
    expect(monday.getDay()).toBe(1)
    expect(monday.getTime()).toBeGreaterThan(noon.getTime())
  })
})
