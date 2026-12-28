import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({
  listSpaceTrash: vi.fn(), listSpaceArchive: vi.fn(), listWorkspaceTicketTrash: vi.fn(), listWorkspaceTicketArchive: vi.fn(),
  projectLifecycle: vi.fn(), channelLifecycle: vi.fn(), getSpace: vi.fn(), getFavorites: vi.fn(), getTrashSettings: vi.fn(),
  getDocTrash: vi.fn(), restoreDoc: vi.fn(),
  restoreTicketFromTrash: vi.fn(), unarchiveTicket: vi.fn(), trashTicket: vi.fn(), purgeTicket: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))
const notices = vi.hoisted(() => ({ notify: vi.fn() }))
vi.mock('../../design/notices', async (original) => ({ ...(await original<typeof import('../../design/notices')>()), notify: notices.notify }))

import { SpaceTrashScreen } from './SpaceTrashScreen'
import { renderWithProviders } from '../../test/renderWithProviders'
import { createQueryClient } from '../../data/queryClient'

const item = (over: object) => ({
  kind: 'PROJECT', id: 'p1', name: 'Apollo', ticketPrefix: 'APO', visibility: null, projectId: null, projectName: null,
  trashedAt: '2026-12-03T09:00:00Z', trashedBy: 'u1', trashedByName: 'Ada', restoresTo: 'ACTIVE', ...over,
})
const items = [
  item({}),
  item({ id: 'p2', name: 'Borealis', ticketPrefix: 'BOR', trashedAt: '2026-12-01T09:00:00Z', restoresTo: 'ARCHIVED' }),
  item({ kind: 'CHANNEL', id: 'c1', name: 'ops', ticketPrefix: null, visibility: 'PUBLIC', projectId: 'p9', projectName: 'Zephyr', trashedAt: '2026-12-02T09:00:00Z' }),
]
const lifecycle = { kind: 'PROJECT', archivedAt: null, trashedAt: null }
const ticket = (over: object) => ({
  id: 't1', key: 'APO-7', title: 'Fix login', hierarchyKind: 'TASK', trashedAt: '2026-12-04T09:00:00Z', trashedBy: 'u1', trashedByName: 'Ada',
  archived: false, purgeAt: null, purgeBlocked: null, projectId: 'p1', projectName: 'Apollo', ...over,
})
const archived = (over: object) => ({
  kind: 'PROJECT', id: 'a1', name: 'Legacy', ticketPrefix: 'LEG', visibility: null, projectId: null, projectName: null, projectArchived: false,
  ticketCount: 12, archivedAt: '2026-11-03T09:00:00Z', archivedBy: 'u1', archivedByName: 'Ada', ...over,
})
const archivedTicket = (over: object) => ({
  id: 'at1', key: 'APO-3', title: 'Old task', hierarchyKind: 'TASK', archivedAt: '2026-11-04T09:00:00Z', archivedBy: 'u2', archivedByName: 'Bo',
  trashed: false, projectId: 'p1', projectName: 'Apollo', ...over,
})
const page = (items: object[], over: object = {}) => ({ items, nextCursor: null, matched: items.length, total: items.length, ...over })
const settings = (over: object) => ({
  spaceCleanupEnabled: false, spaceCleanupDays: 30, version: 0, updatedAt: null, updatedBy: null, canManage: true, ticketRetentionDays: 0,
  lastRunAt: null, lastRunPurged: null, lastRunHeld: null, lastRunFailed: null, ...over,
})

// The app's own client: it is what reads a list again after a first read that was on its way (`followFirstReads`).
function mount() {
  return renderWithProviders(<SpaceTrashScreen workspaceId="w" />, { route: '/w/w/settings/space-trash', client: createQueryClient() })
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.listSpaceTrash.mockResolvedValue(items)
  api.listSpaceArchive.mockResolvedValue([])
  api.getDocTrash.mockResolvedValue({ items: [], nextCursor: null })
  api.restoreDoc.mockResolvedValue(undefined)
  api.listWorkspaceTicketTrash.mockResolvedValue(page([]))
  api.listWorkspaceTicketArchive.mockResolvedValue(page([]))
  api.restoreTicketFromTrash.mockResolvedValue(undefined)
  api.unarchiveTicket.mockResolvedValue(undefined)
  api.trashTicket.mockResolvedValue(undefined)
  api.purgeTicket.mockResolvedValue(undefined)
  api.projectLifecycle.mockResolvedValue(lifecycle)
  api.channelLifecycle.mockResolvedValue(lifecycle)
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.getFavorites.mockResolvedValue([])
  api.getTrashSettings.mockResolvedValue(settings({}))
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('The archive and the trash of the Workspace (PFI-156, PFI-194)', () => {
  const ready = (name: string) => waitFor(() => expect(rowNames()).toContain(name))
  const rowNamed = (name: string) => [...document.querySelectorAll('.life-trash-list > li')].find((row) => row.querySelector('strong')?.textContent === name)
  const rowNames = () => [...document.querySelectorAll('.life-trash-list > li')].map((row) => row.querySelector('strong')?.textContent)

  it('lists Projects, channels and Tickets together, newest first, with the counts of both tabs', async () => {
    api.listWorkspaceTicketTrash.mockImplementation((_w: string, query: { limit?: number }) => Promise.resolve(page([ticket({})], { total: 1, matched: 1 })).then((value) => (query.limit === 1 ? { ...value, items: [] } : value)))
    api.listSpaceArchive.mockResolvedValue([archived({})])
    api.listWorkspaceTicketArchive.mockResolvedValue(page([archivedTicket({})]))
    mount()
    await ready('Apollo')
    expect(rowNames()).toEqual(['APO-7 Fix login', 'Apollo', '# ops', 'Borealis'])
    expect(screen.getByRole('tab', { name: 'Trash 4' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Archived 2' })).toBeTruthy()
    const rows = [...document.querySelectorAll('.life-trash-list > li')]
    expect(rows[3]?.textContent).toContain('archived')
  })

  it('narrows by name, kind and Project, says what matched nothing, and puts the focus in the search field when the filters are cleared', async () => {
    api.listWorkspaceTicketTrash.mockImplementation((_w: string, query: { q?: string; projectId?: string | null }) =>
      Promise.resolve(page([ticket({})].filter((one) => (!query.q || one.title.toLowerCase().includes(query.q.toLowerCase())) && (!query.projectId || query.projectId === one.projectId)))))
    mount()
    await ready('Borealis')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search by name' }), { target: { value: 'zzz' } })
    expect(await screen.findByText('Nothing found.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clear search and filters' }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Search by name' })))
    fireEvent.change(screen.getByRole('combobox', { name: 'Kind' }), { target: { value: 'TICKET' } })
    await waitFor(() => expect(rowNames()).toEqual(['APO-7 Fix login']))
    fireEvent.change(screen.getByRole('combobox', { name: 'Kind' }), { target: { value: 'all' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Project' }), { target: { value: 'p9' } })
    await waitFor(() => expect(rowNames()).toEqual(['# ops']))
  })

  it('asks the server to search and narrow the Tickets, once the typing has paused', async () => {
    mount()
    await ready('Borealis')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search by name' }), { target: { value: 'login' } })
    await waitFor(() => expect(api.listWorkspaceTicketTrash.mock.calls.some((call) => (call[1] as { q?: string }).q === 'login')).toBe(true))
  })

  it('restores a Project from the TRASHED state and a Ticket through its own call, without asking', async () => {
    api.listWorkspaceTicketTrash.mockResolvedValue(page([ticket({})]))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Restore Apollo' }))
    await waitFor(() => expect(api.projectLifecycle).toHaveBeenCalledTimes(1))
    expect(api.projectLifecycle.mock.calls[0]?.slice(0, 2)).toEqual(['p1', 'restore-from-trash'])
    expect((api.projectLifecycle.mock.calls[0]?.[2] as { expectedState: string }).expectedState).toBe('TRASHED')
    fireEvent.click(await screen.findByRole('button', { name: 'Restore APO-7 Fix login' }))
    await waitFor(() => expect(api.restoreTicketFromTrash).toHaveBeenCalledWith('t1'))
  })

  it('shows Restoring… while the answer is awaited and keeps the row until it comes', async () => {
    let answer: (value: unknown) => void = () => undefined
    api.projectLifecycle.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Restore Apollo' }))
    const row = (await screen.findByText('Restoring…')).closest('li')
    expect(row?.getAttribute('aria-busy')).toBe('true')
    expect(within(row as HTMLElement).getByRole('button', { name: 'Restore Apollo' }).hasAttribute('disabled')).toBe(true)
    answer(lifecycle)
    await waitFor(() => expect(screen.queryByText('Restoring…')).toBeNull())
  })

  it('restores the chosen ones one by one and keeps the failed one chosen', async () => {
    api.projectLifecycle.mockImplementation((id: string) => (id === 'p2' ? Promise.reject(new ApiError(409, 'project_not_trashed', 'x')) : Promise.resolve(lifecycle)))
    mount()
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Apollo' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Borealis' }))
    const bar = screen.getByRole('group', { name: '2 selected' })
    fireEvent.click(within(bar).getByRole('button', { name: 'Restore' }))
    expect(await screen.findByText(/Restored 1 of 2/)).toBeTruthy()
    expect(api.projectLifecycle).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('group', { name: '1 selected' })).toBeTruthy()
  })

  it('says how many it restored when several went, not the count as if it were a name', async () => {
    mount()
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Apollo' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Borealis' }))
    fireEvent.click(within(screen.getByRole('group', { name: '2 selected' })).getByRole('button', { name: 'Restore' }))
    await waitFor(() => expect(notices.notify).toHaveBeenCalledWith({ message: 'Restored 2 items.' }))
  })

  it('shows a date only when the server gave one, otherwise says why there is none', async () => {
    api.listSpaceTrash.mockResolvedValue([
      item({ purgeAt: '2026-12-30T09:00:00Z' }),
      item({ id: 'p2', name: 'Borealis', purgeAt: '2026-12-31T09:00:00Z', purgeBlocked: 'has_bound_tickets', kind: 'CHANNEL', projectId: null }),
      item({ id: 'p3', name: 'Cirrus', purgeAt: null }),
    ])
    api.listWorkspaceTicketTrash.mockResolvedValue(page([ticket({ id: 't2', key: 'APO-8', title: 'No retention' }), ticket({ id: 't3', key: 'APO-9', title: 'Kept for a child', purgeAt: '2027-01-02T09:00:00Z', purgeBlocked: 'children' })]))
    mount()
    await ready('Cirrus')
    const text = (name: string) => rowNamed(name)?.textContent ?? ''
    expect(text('Apollo')).toMatch(/Deleted automatically on/)
    expect(text('# Borealis')).toMatch(/on hold · Tickets made in this private channel remain/)
    expect(text('Cirrus')).toContain('Automatic clean-up is off')
    expect(text('APO-8 No retention')).toContain('No automatic deletion')
    expect(text('APO-9 Kept for a child')).toMatch(/on hold · It has sub-tickets/)
  })

  it('keeps a deletion that is not the person’s in the row menu, dimmed, with the reason, and opens the confirmation for one that is', async () => {
    api.listSpaceTrash.mockResolvedValue([item({ purgeRefusal: 'workspace_admin_required' }), item({ id: 'p2', name: 'Borealis' })])
    mount()
    await ready('Borealis')
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Apollo' }))
    const menu = await screen.findByRole('menu')
    const refused = within(menu).getByRole('menuitem', { name: /Delete permanently/ })
    expect(refused.getAttribute('aria-disabled')).toBe('true')
    expect(refused.textContent).toContain('Only a Workspace admin who is also a Project admin')
    fireEvent.keyDown(menu, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Actions for Apollo' }))
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Borealis' }))
    const allowed = within(await screen.findByRole('menu')).getByRole('menuitem', { name: /Delete permanently/ })
    expect(allowed.getAttribute('aria-disabled')).toBeNull()
  })

  it('deletes a Ticket for good after one plain confirmation, and not while something keeps it', async () => {
    api.listSpaceTrash.mockResolvedValue([])
    api.listWorkspaceTicketTrash.mockResolvedValue(page([ticket({}), ticket({ id: 't2', key: 'APO-8', title: 'Has a child', purgeBlocked: 'children' })]))
    mount()
    await ready('APO-7 Fix login')
    fireEvent.click(screen.getByRole('button', { name: 'Actions for APO-8 Has a child' }))
    expect(within(await screen.findByRole('menu')).getByRole('menuitem', { name: /Delete permanently/ }).getAttribute('aria-disabled')).toBe('true')
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Actions for APO-7 Fix login' }))
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: /Delete permanently/ }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/Erases the content and files of Ticket APO-7/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete permanently' }))
    await waitFor(() => expect(api.purgeTicket).toHaveBeenCalledWith('t1'))
  })

  it('moves between the tabs with the arrow keys and lists the archive with what each row is', async () => {
    api.listSpaceArchive.mockResolvedValue([archived({}), archived({ kind: 'CHANNEL', id: 'ac1', name: 'news', ticketPrefix: null, visibility: 'PUBLIC', projectId: 'p5', projectName: 'Legacy', projectArchived: true, ticketCount: null, archivedAt: '2026-11-02T09:00:00Z' })])
    api.listWorkspaceTicketArchive.mockResolvedValue(page([archivedTicket({}), archivedTicket({ id: 'at2', key: 'APO-4', title: 'Also trashed', trashed: true })]))
    mount()
    await ready('Borealis')
    const trashTab = screen.getByRole('tab', { name: /^Trash/ })
    expect(trashTab.getAttribute('tabindex')).toBe('0')
    fireEvent.keyDown(trashTab, { key: 'ArrowRight' })
    expect((await screen.findByRole('tab', { name: /^Archived/ })).getAttribute('aria-selected')).toBe('true')
    await ready('Legacy')
    expect(rowNames()).toEqual(['APO-3 Old task', 'APO-4 Also trashed', 'Legacy', '# news'])
  })

  it('unarchives a Project from ARCHIVED, a Ticket through its own call, and dims a Ticket that is also in the trash with the reason', async () => {
    api.listSpaceArchive.mockResolvedValue([archived({})])
    api.listWorkspaceTicketArchive.mockResolvedValue(page([archivedTicket({}), archivedTicket({ id: 'at2', key: 'APO-4', title: 'Also trashed', trashed: true })]))
    mount()
    fireEvent.click(await screen.findByRole('tab', { name: /^Archived/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Unarchive Legacy' }))
    await waitFor(() => expect(api.projectLifecycle).toHaveBeenCalledTimes(1))
    expect(api.projectLifecycle.mock.calls[0]?.slice(0, 2)).toEqual(['a1', 'unarchive'])
    expect((api.projectLifecycle.mock.calls[0]?.[2] as { expectedState: string }).expectedState).toBe('ARCHIVED')
    fireEvent.click(await screen.findByRole('button', { name: 'Unarchive APO-3 Old task' }))
    await waitFor(() => expect(api.unarchiveTicket).toHaveBeenCalledWith('at1'))
    const blocked = screen.getByRole('button', { name: 'Unarchive APO-4 Also trashed' })
    expect(blocked.hasAttribute('disabled')).toBe(true)
    expect(blocked.closest('li')?.textContent).toContain('Restore from the trash first')
  })

  it('moves an archived item to the trash from its menu, from the ARCHIVED state', async () => {
    api.listSpaceArchive.mockResolvedValue([archived({})])
    mount()
    fireEvent.click(await screen.findByRole('tab', { name: /^Archived/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Legacy' }))
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Move to the trash' }))
    await waitFor(() => expect(api.projectLifecycle).toHaveBeenCalledTimes(1))
    expect(api.projectLifecycle.mock.calls[0]?.slice(0, 2)).toEqual(['a1', 'trash'])
    expect((api.projectLifecycle.mock.calls[0]?.[2] as { expectedState: string }).expectedState).toBe('ARCHIVED')
  })

  it('says what is wrong when the state changed under the person, and refreshes', async () => {
    api.projectLifecycle.mockRejectedValue(new ApiError(409, 'state_changed', 'x'))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Restore Apollo' }))
    expect(await screen.findByText(/Its state had changed, so nothing was done/)).toBeTruthy()
    await waitFor(() => expect(api.listSpaceTrash.mock.calls.length).toBeGreaterThan(1))
  })

  it('says each tab is empty in its own words, and says plainly when a list cannot be read', async () => {
    api.listSpaceTrash.mockResolvedValue([])
    mount()
    expect(await screen.findByText('The trash is empty.')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: /^Archived/ }))
    expect(await screen.findByText('Nothing is archived.')).toBeTruthy()
    cleanup()
    api.listSpaceTrash.mockRejectedValue(new ApiError(503, 'unavailable', 'x'))
    mount()
    expect(await screen.findByText(/Could not load the trash/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('keeps the rows on screen when a refresh fails, and says the list is the earlier one', async () => {
    const view = mount()
    await ready('Apollo')
    api.listSpaceTrash.mockRejectedValue(new ApiError(503, 'unavailable', 'x'))
    await view.client.invalidateQueries({ queryKey: ['space-trash', 'w'] })
    expect(await screen.findByText(/Could not load the latest list/)).toBeTruthy()
    expect(rowNames()).toContain('Apollo')
  })

  // The first read of a searched list may have left before the person's own change: an invalidation alone takes its
  // answer, and the row stays until something reads the list again.
  it.each([
    { change: 'deleted for good', run: async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Actions for APO-7 Fix login' }))
      fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: /Delete permanently/ }))
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete permanently' }))
      await waitFor(() => expect(api.purgeTicket).toHaveBeenCalled())
    } },
    { change: 'restored', run: async () => {
      fireEvent.click((rowNamed('APO-7 Fix login') as HTMLElement).querySelector('button[data-restore]') as HTMLElement)
      await waitFor(() => expect(api.restoreTicketFromTrash).toHaveBeenCalled())
    } },
  ])('takes a Ticket $change out of the searched list whose first read was still on its way', async ({ run }) => {
    let there = true
    let answerOld: (() => void) | null = null
    api.listSpaceTrash.mockResolvedValue([])
    api.listWorkspaceTicketTrash.mockImplementation((_id: string, list: { q?: string; limit?: number }) => {
      const other = ticket({ id: 't2', key: 'APO-8', title: 'Stays' })
      const answer = page(there ? [ticket({}), other] : [other])
      if (list.q && there && list.limit !== 1) return new Promise((resolve) => { answerOld = () => resolve(answer) })
      return Promise.resolve(answer)
    })
    api.purgeTicket.mockImplementation(async () => { there = false })
    api.restoreTicketFromTrash.mockImplementation(async () => { there = false })
    mount()
    await ready('APO-7 Fix login')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'login' } })
    await waitFor(() => expect(answerOld).not.toBeNull())
    await run()
    await act(async () => { answerOld?.() })
    await waitFor(() => expect(rowNames()).toEqual(['APO-8 Stays']))
  })

  it('announces politely a row that another administrator took out of the list', async () => {
    const view = mount()
    await ready('# ops')
    api.listSpaceTrash.mockResolvedValue(items.filter((one) => one.id !== 'c1'))
    await view.client.invalidateQueries({ queryKey: ['space-trash', 'w'] })
    const note = document.querySelector('.life-trash-announce')
    await waitFor(() => expect(note?.textContent).toContain("'# ops' changed elsewhere"))
    expect(note?.getAttribute('aria-live')).toBe('polite')
  })

  it('does not announce a Doc the person restored here as changed elsewhere', async () => {
    const runbook = { id: 'd1', title: 'Runbook', projectId: 'p1', trashedAt: '2026-12-05T09:00:00Z', trashedBy: { id: 'u1', name: 'Ada' }, pages: 1, canRestore: true, canPurge: true, purgeAt: null }
    api.getDocTrash.mockResolvedValue({ items: [runbook], nextCursor: null })
    api.restoreDoc.mockImplementation(() => {
      api.getDocTrash.mockResolvedValue({ items: [], nextCursor: null })
      return Promise.resolve(undefined)
    })
    mount()
    await ready('Runbook')
    fireEvent.click(screen.getByRole('button', { name: 'Restore Runbook' }))
    await waitFor(() => expect(rowNames()).not.toContain('Runbook'))
    await waitFor(() => expect(notices.notify).toHaveBeenCalled())
    expect(document.querySelector('.life-trash-announce')?.textContent ?? '').not.toContain('changed elsewhere')
  })

  it('has one more page of Tickets to load, says the count is a minimum, and holds back older rows until the newer page is read', async () => {
    // The second page holds a Ticket trashed before Apollo (12-03) but after the channel (12-02): newest first, Apollo, the
    // channel and Borealis may only show once that page is read, and then in their places.
    api.listWorkspaceTicketTrash.mockImplementation((_w: string, query: { cursor?: string; limit?: number }) =>
      Promise.resolve(query.limit === 1 ? page([], { total: 2 }) : query.cursor ? page([ticket({ id: 't2', key: 'APO-8', title: 'Second', trashedAt: '2026-12-02T12:00:00Z' })], { total: 2 }) : page([ticket({})], { nextCursor: 'c1', total: 2 })))
    mount()
    await ready('APO-7 Fix login')
    expect(rowNames()).toEqual(['APO-7 Fix login'])
    expect(screen.getByText('1 or more')).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Trash 5' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
    await waitFor(() => expect(rowNames()).toEqual(['APO-7 Fix login', 'Apollo', 'APO-8 Second', '# ops', 'Borealis']))
    expect(screen.getByText('Items: 5')).toBeTruthy()
  })

  it('counts the Docs of the trash as a minimum while it has pages left, and keeps rows in time order across the Doc pages', async () => {
    const doc = (id: string, title: string, trashedAt: string) => ({ id, title, projectId: 'p1', trashedAt, trashedBy: { id: 'u1', name: 'Ada' }, pages: 1, canRestore: true, canPurge: true, purgeAt: null })
    api.getDocTrash.mockImplementation((_w: string, query: { cursor?: string }) =>
      Promise.resolve(query.cursor ? { items: [doc('d2', 'Later page', '2026-12-02T12:00:00Z')], nextCursor: null } : { items: [doc('d1', 'Runbook', '2026-12-05T09:00:00Z')], nextCursor: 'd1' }))
    mount()
    await ready('Runbook')
    expect(screen.getByRole('tab', { name: 'Trash 4+' })).toBeTruthy()
    expect(rowNames()).toEqual(['Runbook'])
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
    await waitFor(() => expect(rowNames()).toEqual(['Runbook', 'Apollo', 'Later page', '# ops', 'Borealis']))
    expect(screen.getByRole('tab', { name: 'Trash 5' })).toBeTruthy()
  })

  it('sorts by name over what was read without holding rows back', async () => {
    api.listWorkspaceTicketTrash.mockImplementation((_w: string, query: { cursor?: string; limit?: number }) =>
      Promise.resolve(query.limit === 1 ? page([], { total: 2 }) : page([ticket({})], { nextCursor: 'c1', total: 2 })))
    mount()
    await ready('APO-7 Fix login')
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort' }), { target: { value: 'name' } })
    await waitFor(() => expect(rowNames()).toEqual(['# ops', 'APO-7 Fix login', 'Apollo', 'Borealis']))
  })

  it('lists Docs of the trash with the Doc module’s own restore, and keeps one the person may not erase dimmed with the reason', async () => {
    api.getDocTrash.mockResolvedValue({
      items: [
        { id: 'd1', title: 'Runbook', projectId: 'p1', trashedAt: '2026-12-05T09:00:00Z', trashedBy: { id: 'u1', name: 'Ada' }, pages: 3, canRestore: true, canPurge: false, purgeAt: null },
      ],
      nextCursor: null,
    })
    mount()
    await ready('Runbook')
    expect(rowNamed('Runbook')?.textContent).toContain('No automatic deletion')
    fireEvent.click(screen.getByRole('button', { name: 'Restore Runbook' }))
    await waitFor(() => expect(api.restoreDoc).toHaveBeenCalledWith('d1', undefined))
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Runbook' }))
    const purge = within(await screen.findByRole('menu')).getByRole('menuitem', { name: /Delete permanently/ })
    expect(purge.getAttribute('aria-disabled')).toBe('true')
    expect(purge.textContent).toContain('Only a Doc manager')
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    fireEvent.click(screen.getByRole('tab', { name: /^Archived/ }))
    await waitFor(() => expect(screen.queryByRole('option', { name: 'Doc' })).toBeNull())
  })
})
