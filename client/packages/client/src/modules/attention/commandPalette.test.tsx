import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { ApiError } from '@penfii/api-client'
import { Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ search: vi.fn(), getSpace: vi.fn(), getRecentVisits: vi.fn(), getRecentVisitSettings: vi.fn(), getTicket: vi.fn(), listTicketTemplates: vi.fn(), me: vi.fn(), createDm: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { CommandPalette } from './CommandPalette'
import { paletteExtensions } from './paletteExtensions'
import { renderWithProviders } from '../../test/renderWithProviders'
import { registerTemplateCommands } from '../work/paletteTemplates'

function Where() {
  const location = useLocation()
  return <><output data-testid="where">{location.pathname}</output><output data-testid="search">{location.search}</output></>
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.search.mockResolvedValue({ results: [] })
  api.getSpace.mockResolvedValue({ projects: [], channels: [], dms: [], teams: [] })
  api.getRecentVisits.mockResolvedValue({ items: [], nextCursor: null })
  api.getRecentVisitSettings.mockResolvedValue({ enabled: true, retentionDays: 90, count: 0, maxCount: 500 })
})
afterEach(cleanup)

async function openPalette(route = '/w/w') {
  renderWithProviders(
    <Routes>
      <Route path="/w/:workspaceId/*" element={<><CommandPalette workspaceId="w" /><Where /></>} />
      <Route path="*" element={<Where />} />
    </Routes>,
    { route },
  )
  fireEvent.keyDown(document, { key: 'k', ctrlKey: true })
  return screen.findByRole('combobox')
}

describe('Command palette and input methods', () => {
  it('does not go to the highlighted place on the Enter that picks an IME candidate', async () => {
    const input = await openPalette()
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    expect(screen.getByTestId('where').textContent).toBe('/w/w')
  })

  it('goes to the highlighted entry on an ordinary Enter (the first quick action: a new Doc)', async () => {
    const input = await openPalette()
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 })
    expect(screen.getByTestId('where').textContent).toBe('/w/w/docs')
  })

  it('closes on a click outside the box and stays open on a click inside it', async () => {
    const input = await openPalette()
    const dialog = input.closest('dialog') as HTMLElement
    fireEvent.click(input)
    expect(screen.queryByRole('combobox')).not.toBeNull()
    // The dimmed page around the box is the dialog element itself, outside its own rectangle.
    fireEvent.click(dialog, { clientX: -5, clientY: -5 })
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('lists the quick actions and places on the first screen, and no Ticket command without an open Ticket', async () => {
    await openPalette()
    expect(screen.getByRole('option', { name: /New Doc/ })).toBeTruthy()
    expect(screen.getByRole('option', { name: /Open settings/ })).toBeTruthy()
    expect(screen.getByRole('option', { name: /Inbox/ })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /Change status/ })).toBeNull()
    // Nobody may create a Ticket here (no Project to write in): the command is not listed.
    expect(screen.queryByRole('option', { name: /New Ticket/ })).toBeNull()
  })

  it('offers the recent visits with a link to all of them only when there are some', async () => {
    api.getRecentVisits.mockResolvedValue({ items: [{ kind: 'PROJECT', targetId: 'p1', title: 'Apollo', projectId: 'p1', projectName: null, conversationKind: null, archived: false, lastVisitedAt: '2026-01-01T00:00:00Z' }], nextCursor: null })
    await openPalette()
    expect(await screen.findByRole('option', { name: /Apollo/ })).toBeTruthy()
    expect(screen.getByRole('option', { name: /See all recent visits/ })).toBeTruthy()
  })

  it('names the paused recording next to the recent visits', async () => {
    api.getRecentVisitSettings.mockResolvedValue({ enabled: false, retentionDays: 90, count: 0, maxCount: 500 })
    await openPalette()
    expect(await screen.findByText(/History paused/)).toBeTruthy()
  })

  it('asks for the Project when a Ticket can go to several, and goes back to the first screen on Escape', async () => {
    api.getSpace.mockResolvedValue({ projects: [{ id: 'a', name: 'Alpha', ticketPrefix: 'AL', teamIds: [], participating: true, canEdit: true }, { id: 'b', name: 'Beta', ticketPrefix: 'BE', teamIds: [], participating: true, canEdit: true }, { id: 'c', name: 'Viewer only', teamIds: [], participating: true, canEdit: false }], channels: [], dms: [], teams: [] })
    const input = await openPalette()
    fireEvent.click(await screen.findByRole('option', { name: /New Ticket/ }).then((item) => item.querySelector('button') as HTMLElement))
    expect(await screen.findByRole('option', { name: /Alpha/ })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /Viewer only/ })).toBeNull()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(await screen.findByRole('option', { name: /New Doc/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('option', { name: /New Ticket/ }).querySelector('button') as HTMLElement)
    fireEvent.click((await screen.findByRole('option', { name: /Beta/ })).querySelector('button') as HTMLElement)
    expect(screen.getByTestId('where').textContent).toBe('/w/w/projects/b/work')
  })

  it('offers the open Ticket its commands only when the person may edit it', async () => {
    api.getTicket.mockResolvedValue({ id: 't1', key: 'AL-1', projectId: 'a', archivedAt: null })
    api.getSpace.mockResolvedValue({ projects: [{ id: 'a', name: 'Alpha', teamIds: [], participating: true, canEdit: true }], channels: [], dms: [], teams: [] })
    await openPalette('/w/w?panel=ticket:t1')
    expect(await screen.findByRole('option', { name: /Change status/ })).toBeTruthy()
    expect(screen.getByRole('option', { name: /Change assignee/ })).toBeTruthy()
    expect(screen.getByText('Current Ticket · AL-1')).toBeTruthy()
  })

  it('leaves the Ticket commands out for a viewer', async () => {
    api.getTicket.mockResolvedValue({ id: 't1', key: 'AL-1', projectId: 'a', archivedAt: null })
    api.getSpace.mockResolvedValue({ projects: [{ id: 'a', name: 'Alpha', teamIds: [], participating: true, canEdit: false }], channels: [], dms: [], teams: [] })
    await openPalette('/w/w?panel=ticket:t1')
    expect(await screen.findByRole('option', { name: /Open settings/ })).toBeTruthy()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('option', { name: /Change status/ })).toBeNull()
  })

  it('lists the commands another area registers, with where the person is, until it removes them', async () => {
    const remove = paletteExtensions.add(({ projectId, navigate }) => [{ id: 'x', label: `Template action ${projectId ?? 'none'}`, run: () => navigate('/w/w/templates') }])
    await openPalette('/w/w/projects/11111111-1111-1111-1111-111111111111/work')
    fireEvent.click((await screen.findByRole('option', { name: /Template action 11111111/ })).querySelector('button') as HTMLElement)
    expect(screen.getByTestId('where').textContent).toBe('/w/w/templates')
    remove()
  })

  const PROJECT = '11111111-1111-1111-1111-111111111111'
  const project = (extra: object = {}) => ({ id: PROJECT, name: 'Alpha', ticketPrefix: 'AL', teamIds: [], participating: true, canEdit: true, canManage: true, archivedAt: null, ...extra })

  it('lists the Project\'s templates as actions, default first, from one read of the template list (PFI-150)', async () => {
    const unregister = registerTemplateCommands()
    api.getSpace.mockResolvedValue({ projects: [project()], channels: [], dms: [], teams: [] })
    api.listTicketTemplates.mockResolvedValue([{ id: 'a', name: 'Bug report', isDefault: false }, { id: 'b', name: 'Plain', isDefault: true }])
    await openPalette(`/w/w/projects/${PROJECT}/work`)
    const options = await screen.findAllByRole('option', { name: /from the template/ })
    expect(options.map((option) => option.textContent)).toEqual([expect.stringContaining("'Plain'"), expect.stringContaining("'Bug report'")])
    expect(options[0]!.textContent).toContain('Default template')
    expect(api.listTicketTemplates).toHaveBeenCalledTimes(1)
    fireEvent.click(options[1]!.querySelector('button') as HTMLElement)
    expect(screen.getByTestId('where').textContent).toBe(`/w/w/projects/${PROJECT}/work`)
    expect(screen.getByTestId('search').textContent).toBe(`?panel=ticket-new&newProject=${PROJECT}&newTemplate=a`)
    unregister()
  })

  it('lists no template action, and reads nothing, for an archived Project, a viewer, or a Project without templates', async () => {
    const unregister = registerTemplateCommands()
    api.getSpace.mockResolvedValue({ projects: [project({ archivedAt: '2026-01-01T00:00:00Z' })], channels: [], dms: [], teams: [] })
    await openPalette(`/w/w/projects/${PROJECT}/work`)
    expect(await screen.findByRole('option', { name: /Open settings/ })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /from the template/ })).toBeNull()
    expect(api.listTicketTemplates).not.toHaveBeenCalled()
    cleanup()
    api.getSpace.mockResolvedValue({ projects: [project({ canEdit: false })], channels: [], dms: [], teams: [] })
    await openPalette(`/w/w/projects/${PROJECT}/work`)
    expect(await screen.findByRole('option', { name: /Open settings/ })).toBeTruthy()
    expect(api.listTicketTemplates).not.toHaveBeenCalled()
    cleanup()
    api.getSpace.mockResolvedValue({ projects: [project()], channels: [], dms: [], teams: [] })
    api.listTicketTemplates.mockResolvedValue([])
    await openPalette(`/w/w/projects/${PROJECT}/work`)
    expect(await screen.findByRole('option', { name: /New Ticket$/ })).toBeTruthy()
    await waitFor(() => expect(api.listTicketTemplates).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('option', { name: /from the template/ })).toBeNull()
    unregister()
  })

  // PFI-156 x PFI-148: the Space carries `archivedAt` for an archived Project and leaves a trashed one out altogether.
  it('offers no New Ticket for an archived Project, and no New Doc inside it', async () => {
    api.getSpace.mockResolvedValue({ projects: [project({ archivedAt: '2026-01-01T00:00:00Z' })], channels: [], dms: [], teams: [] })
    await openPalette(`/w/w/projects/${PROJECT}/work`)
    expect(await screen.findByRole('option', { name: /Open settings/ })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /New Ticket/ })).toBeNull()
    expect(screen.queryByRole('option', { name: /New Doc/ })).toBeNull()
  })

  it('leaves an archived Project out of the Project step but keeps the others', async () => {
    api.getSpace.mockResolvedValue({ projects: [project({ id: 'a', name: 'Alpha' }), project({ id: 'b', name: 'Beta' }), project({ id: 'c', name: 'Old one', archivedAt: '2026-01-01T00:00:00Z' })], channels: [], dms: [], teams: [] })
    await openPalette()
    fireEvent.click((await screen.findByRole('option', { name: /New Ticket/ })).querySelector('button') as HTMLElement)
    expect(await screen.findByRole('option', { name: /Alpha/ })).toBeTruthy()
    expect(screen.getByRole('option', { name: /Beta/ })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /Old one/ })).toBeNull()
  })

  it('offers no New Ticket at all when every Project the person edits is archived', async () => {
    api.getSpace.mockResolvedValue({ projects: [project({ archivedAt: '2026-01-01T00:00:00Z' })], channels: [], dms: [], teams: [] })
    await openPalette()
    expect(await screen.findByRole('option', { name: /New Doc/ })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /New Ticket/ })).toBeNull()
  })

  it('starts a new Doc outside any Project when the open Project is gone from the Space (in the trash)', async () => {
    api.getSpace.mockResolvedValue({ projects: [], channels: [], dms: [], teams: [] })
    await openPalette(`/w/w/projects/${PROJECT}/docs`)
    fireEvent.click((await screen.findByRole('option', { name: /New Doc/ })).querySelector('button') as HTMLElement)
    expect(screen.getByTestId('where').textContent).toBe('/w/w/docs')
  })

  it('offers no Ticket commands for a Ticket of an archived Project', async () => {
    api.getTicket.mockResolvedValue({ id: 't1', key: 'AL-1', projectId: PROJECT, archivedAt: null })
    api.getSpace.mockResolvedValue({ projects: [project({ archivedAt: '2026-01-01T00:00:00Z' })], channels: [], dms: [], teams: [] })
    await openPalette('/w/w?panel=ticket:t1')
    expect(await screen.findByRole('option', { name: /Open settings/ })).toBeTruthy()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('option', { name: /Change status/ })).toBeNull()
  })

  it('shows a failed search inside the results with a way to try again, and keeps the commands', async () => {
    api.search.mockRejectedValue(new Error('down'))
    const input = await openPalette()
    fireEvent.change(input, { target: { value: 'inb' } })
    expect(await screen.findByText(/The search failed/, undefined, { timeout: 3000 })).toBeTruthy()
    expect(screen.getByRole('option', { name: /Inbox/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })
})

describe('Command palette and search hits (PFI-362)', () => {
  const found = (results: unknown[]) => api.search.mockResolvedValue({ results, nextCursor: null })

  it('shows a message by its text and a person who opens a conversation on Enter', async () => {
    api.me.mockResolvedValue({ id: 'me', displayName: 'Me', email: 'me@x' })
    api.getSpace.mockResolvedValue({ projects: [], channels: [], teams: [], dms: [{ id: 'd', conversationId: 'c9', memberIds: ['me', 'u2'] }] })
    found([
      { kind: 'person', id: 'u2', title: 'Choi', subtitle: null, snippet: [], createdAt: null, fields: { person: { id: 'u2', displayName: 'Choi' } } },
      { kind: 'message', id: 'm', title: 'Park', subtitle: 'billing', snippet: [{ text: 'Choi, ', hit: true }, { text: 'see you', hit: false }], createdAt: null, fields: { conversationId: 'c1', conversationKind: 'CHANNEL' } },
    ])
    const input = await openPalette()
    fireEvent.change(input, { target: { value: 'choi' } })
    const person = await screen.findByRole('option', { name: /Person · Send a message/ })
    expect(screen.getByRole('option', { name: /Choi, see you.*Message · Park · #billing/ })).toBeTruthy()
    fireEvent.mouseEnter(within(person).getByRole('button'))
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/w/w/c/c9'))
  })

  it('says why a filter is wrong, as the Search screen does, with no "try again"', async () => {
    api.search.mockRejectedValue(new ApiError(400, 'invalid_status', 'no', { token: 'status:doing' }))
    const input = await openPalette()
    fireEvent.change(input, { target: { value: 'status:doing' } })
    expect((await screen.findByRole('alert')).textContent).toContain('“status:doing”')
    expect(screen.queryByRole('button', { name: /try again/i })).toBeNull()
  })
})

describe('Command palette and the text being written', () => {
  function mountWithField() {
    renderWithProviders(
      <Routes>
        <Route path="/w/:workspaceId" element={<><CommandPalette workspaceId="w" /><textarea aria-label="text" onKeyDown={(event) => { if (event.key === 'k' && event.ctrlKey && !event.altKey) event.preventDefault() }} /></>} />
      </Routes>,
      { route: '/w/w' },
    )
    return screen.getByRole('textbox', { name: 'text' })
  }

  it('leaves Ctrl+K to a field that took it (a Markdown link, CC-01) and opens on Ctrl+Alt+K there', async () => {
    const field = mountWithField()
    fireEvent.keyDown(field, { key: 'k', ctrlKey: true })
    expect(screen.queryByRole('combobox')).toBeNull()
    fireEvent.keyDown(field, { key: 'k', ctrlKey: true, altKey: true })
    expect(await screen.findByRole('combobox')).toBeTruthy()
  })

  it('still opens on Ctrl+K anywhere else', async () => {
    mountWithField()
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true })
    expect(await screen.findByRole('combobox')).toBeTruthy()
  })
})
