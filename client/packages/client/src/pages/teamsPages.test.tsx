import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { createElement } from 'react'
import { ApiError } from '@penfii/api-client'
import { createQueryClient } from '../data/queryClient'
import { Route, Routes, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  getSpace: vi.fn(), listWorkspaces: vi.fn(), me: vi.fn(), listPeople: vi.fn(), listDepartments: vi.fn(),
  listTeamMembers: vi.fn(), getTeamProjects: vi.fn(), listTeamProjects: vi.fn(), addTeamMember: vi.fn(),
}))
vi.mock('../api', () => ({ api }))
vi.mock('../modules/work/Work', () => ({ Work: () => createElement('p', null, 'WORK') }))
vi.mock('../modules/spaces/TeamPreview', () => ({ TeamPreview: ({ team }: { team: { name: string } }) => createElement('aside', null, `PREVIEW ${team.name}`) }))
vi.mock('../modules/spaces/TeamMembersPanel', () => ({ TeamMembersPanel: () => createElement('p', null, 'ROSTER'), TEAM_ROLES: ['MEMBER', 'MANAGER'] }))
vi.mock('../modules/spaces/TeamProjectsTab', () => ({ TeamProjectsTab: () => null }))
vi.mock('../modules/spaces/TeamChannelsTab', () => ({ TeamChannelsTab: () => null }))
vi.mock('../modules/spaces/TeamInfoForm', () => ({ TeamInfoForm: () => null }))
vi.mock('../modules/spaces/TeamArchiveSection', () => ({ TeamArchiveSection: () => null, RestoreTeamButton: () => null }))
vi.mock('../modules/spaces/OrgStructureEditor', () => ({ OrgStructureEditor: () => null }))
// The window, as far as the page sees it: its run ends, then the person closes it.
vi.mock('../modules/spaces/BatchAssignDialog', () => ({
  BatchAssignDialog: ({ open, onDone, onClose }: { open: boolean; onDone: () => void; onClose: () => void }) =>
    open ? createElement('div', null, createElement('button', { type: 'button', onClick: onDone }, 'finish'), createElement('button', { type: 'button', onClick: onClose }, 'close window')) : null,
}))
vi.mock('../shell/WorkspaceShell', () => ({ OpenCreate: ({ label }: { label: string }) => createElement('button', { type: 'button' }, label) }))

import { TeamsPage } from './TeamsPage'
import { TeamsNav } from './TeamsNav'
import { renderWithProviders } from '../test/renderWithProviders'

const departments = [
  { id: 'd1', workspaceId: 'w', parentId: null, name: 'Product', position: 0 },
  { id: 'd2', workspaceId: 'w', parentId: 'd1', name: 'Dev', position: 0 },
  { id: 'd3', workspaceId: 'w', parentId: null, name: 'Sales', position: 1 },
]
const team = (id: string, name: string, departmentId: string | null, extra: Record<string, unknown> = {}) => ({ id, name, description: null, archivedAt: null, departmentId, ...extra })
const teams = [
  team('t1', 'Platform', 'd2'),
  team('t2', 'Design', 'd1'),
  team('t3', 'Design', 'd3'),
  team('t4', 'Guild', null),
  team('t5', 'Old team', 'd2', { archivedAt: '2026-01-01T00:00:00Z' }),
]
const person = (userId: string, displayName: string, email: string, teamList: Array<{ id: string; name: string }>) => ({ userId, displayName, email, state: 'ACTIVE', role: 'MEMBER', teams: teamList, jobTitle: null, statusEmoji: null, statusText: null, hasAvatar: false })
const people = [
  person('me', 'Mina Me', 'mina@example.com', [{ id: 't1', name: 'Platform' }, { id: 't3', name: 'Design' }]),
  person('ana', 'Ana Park', 'ana@example.com', [{ id: 't2', name: 'Design' }]),
  person('lone', 'Lone Wolf', 'lone@example.com', []),
]

function Where() {
  const location = useLocation()
  return <output data-testid="where">{location.pathname + location.search}</output>
}
function Back() {
  const navigate = useNavigate()
  return <button type="button" onClick={() => void navigate(-1)}>history back</button>
}

function mount(path: string) {
  return renderWithProviders(
    <>
      <Where />
      <Back />
      <Routes>
        <Route path="/w/:workspaceId/directory" element={<TeamsPage />} />
        <Route path="/w/:workspaceId/directory/teams" element={<TeamsPage />} />
        <Route path="/w/:workspaceId/directory/members" element={<TeamsPage />} />
        <Route path="/w/:workspaceId/directory/teams/:teamId" element={<TeamsPage />} />
      </Routes>
    </>,
    { route: path },
  )
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  sessionStorage.clear()
  HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) { this.removeAttribute('open') }
  Element.prototype.scrollIntoView = vi.fn()
  api.getSpace.mockResolvedValue({ teams, projects: [], channels: [], dms: [] })
  api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'Ourspace', role: 'OWNER' }])
  api.me.mockResolvedValue({ id: 'me' })
  api.listPeople.mockResolvedValue(people)
  api.listDepartments.mockResolvedValue(departments)
  api.listTeamMembers.mockResolvedValue([])
  api.getTeamProjects.mockResolvedValue([])
  api.listTeamProjects.mockResolvedValue([])
})
afterEach(cleanup)

describe('Teams navigation (FEA-120)', () => {
  it('fixes the org chart, all Teams and all members, then lists the Teams the person is on without repeats', async () => {
    renderWithProviders(<TeamsNav workspaceId="w" />, { route: '/w/w/directory/teams' })
    const links = async () => (await screen.findAllByRole('link')).map((link) => link.textContent)
    await waitFor(async () => expect(await links()).toEqual(['Organization', 'All teams', 'All members', 'Design', 'Platform']))
    expect(screen.queryByText(/Members not on a team/)).toBeNull()
    expect(screen.getByRole('link', { name: 'All teams' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('link', { name: 'Organization' }).getAttribute('aria-current')).toBeNull()
  })

  it('says so when the person is on no Team', async () => {
    api.listPeople.mockResolvedValue([person('me', 'Mina Me', 'mina@example.com', [])])
    renderWithProviders(<TeamsNav workspaceId="w" />, { route: '/w/w/directory' })
    expect(await screen.findByText(/You are not on a team/)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'All teams' })).toBeTruthy()
  })
})

describe('All teams (FEA-120)', () => {
  it('lists the visible Teams with their department path, so same-named Teams can be told apart', async () => {
    mount('/w/w/directory/teams')
    const rows = await screen.findAllByRole('listitem')
    const text = rows.map((row) => row.textContent ?? '')
    expect(text.filter((line) => line.startsWith('Design')).map((line) => (line.includes('Product') ? 'product' : line.includes('Sales') ? 'sales' : '?')).sort()).toEqual(['product', 'sales'])
    expect(text.some((line) => line.includes('Product › Dev'))).toBe(true)
    expect(text.some((line) => line.startsWith('Guild') && line.includes('No department'))).toBe(true)
    // Archived Teams stay out until asked for; the way into one Team is its detail.
    expect(screen.queryByText('Old team')).toBeNull()
    expect(screen.getAllByRole('link', { name: 'Platform' })[0]?.getAttribute('href')).toBe('/w/w/directory/teams/t1')
  })

  it('searches by department in the address and clears the search', async () => {
    mount('/w/w/directory/teams')
    await screen.findByRole('link', { name: 'Guild' })
    fireEvent.change(screen.getByLabelText('Search teams by name or department'), { target: { value: 'sales' } })
    // The address follows the box when typing rests or the box loses the focus (X2-02).
    fireEvent.blur(screen.getByLabelText('Search teams by name or department'))
    expect(screen.getByTestId('where').textContent).toContain('q=sales')
    expect(screen.getAllByRole('link', { name: 'Design' })).toHaveLength(1)
    expect(screen.queryByRole('link', { name: 'Platform' })).toBeNull()
    fireEvent.change(screen.getByLabelText('Search teams by name or department'), { target: { value: 'zzz' } })
    fireEvent.click(await screen.findByRole('button', { name: 'Clear search and scope' }))
    expect(await screen.findByRole('link', { name: 'Guild' })).toBeTruthy()
    expect(screen.getByTestId('where').textContent).toBe('/w/w/directory/teams')
  })

  it('filters My teams and No department', async () => {
    mount('/w/w/directory/teams')
    await screen.findByRole('link', { name: 'Guild' })
    fireEvent.click(screen.getByRole('button', { name: 'My teams' }))
    expect(screen.getByTestId('where').textContent).toContain('filter=mine')
    expect(screen.getAllByRole('link', { name: /^(Platform|Design)$/ })).toHaveLength(2)
    expect(screen.queryByRole('link', { name: 'Guild' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'No department' }))
    expect(await screen.findByRole('link', { name: 'Guild' })).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'Platform' })).toBeNull()
  })

  it('offers New team here, to a Workspace manager', async () => {
    mount('/w/w/directory/teams')
    expect(await screen.findByRole('button', { name: '+ New team' })).toBeTruthy()
  })
})

describe('Finding a Team in the org chart (FEA-121)', () => {
  it('highlights the Team in words, opens its preview and ends the location on request', async () => {
    mount('/w/w/directory?focus=team:t1')
    expect(await screen.findByText('Found team')).toBeTruthy()
    expect(screen.getByText('PREVIEW Platform')).toBeTruthy()
    expect(screen.getByText('Team found in the org chart: Platform')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'End location' }))
    expect(screen.getByTestId('where').textContent).toBe('/w/w/directory')
    await waitFor(() => expect(screen.queryByText('Found team')).toBeNull())
  })

  it('shows an archived Team that the archive setting would hide, without changing that setting', async () => {
    mount('/w/w/directory?focus=team:t5')
    expect(await screen.findByText('Found team')).toBeTruthy()
    expect(screen.getByText(/lifted for this screen only/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'End location' }))
    await waitFor(() => expect(screen.queryByText('Old team')).toBeNull())
  })

  it('opens safely, saying nothing about a Team that is gone or cannot be seen', async () => {
    mount('/w/w/directory?focus=team:nope')
    expect(await screen.findByText(/cannot be found, or you may not see it/)).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Organization' })).toBeTruthy()
  })

  it('shows the department path and a link to the org chart in the Team detail', async () => {
    mount('/w/w/directory/teams/t1')
    expect(await screen.findByText('Department: Product › Dev')).toBeTruthy()
    fireEvent.click(screen.getByRole('link', { name: 'View in org chart' }))
    expect(screen.getByTestId('where').textContent).toBe('/w/w/directory?focus=team:t1')
    expect(await screen.findByText('Found team')).toBeTruthy()
  })
})

describe('Member search and Back (FEA-121)', () => {
  it('returns to the typed search, the filter and the person after opening a Team, and keeps the text out of the address', async () => {
    mount('/w/w/directory/members')
    await screen.findByRole('button', { name: /Ana Park/ })
    fireEvent.change(screen.getByLabelText('Search name or email'), { target: { value: 'ana@' } })
    expect(screen.queryByText('Lone Wolf')).toBeNull()
    expect(screen.getByTestId('where').textContent).toBe('/w/w/directory/members')
    // The row shows the Team with its department so same-named Teams differ.
    expect(document.querySelector('.person-team')?.textContent).toContain('Design · Product')
    fireEvent.click(screen.getByRole('button', { name: /Ana Park/ }))
    const card = await screen.findByRole('dialog')
    fireEvent.click(within(card).getByRole('link', { name: 'Open team Design' }))
    expect(screen.getByTestId('where').textContent).toBe('/w/w/directory/teams/t2')
    fireEvent.click(screen.getByRole('button', { name: 'history back' }))
    await screen.findByRole('button', { name: /Ana Park/ })
    expect((screen.getByLabelText('Search name or email') as HTMLInputElement).value).toBe('ana@')
    expect(screen.queryByText('Lone Wolf')).toBeNull()
    expect(screen.getByTestId('where').textContent).toBe('/w/w/directory/members')
  })

  it('offers each Team of a person with its own org chart link, and says so for a person on no Team', async () => {
    mount('/w/w/directory/members')
    fireEvent.click(await screen.findByRole('button', { name: /Mina Me/ }))
    const card = await screen.findByRole('dialog')
    expect(within(card).getAllByRole('link', { name: /View team .* in the org chart/ })).toHaveLength(2)
    fireEvent.click(within(card).getByRole('link', { name: 'View team Design in the org chart' }))
    expect(screen.getByTestId('where').textContent).toBe('/w/w/directory?focus=team:t3')
    cleanup()
    mount('/w/w/directory/members')
    expect(await screen.findAllByText('No team')).toBeTruthy()
  })

  it('does not carry a search into a fresh visit, a new tab or another Workspace', async () => {
    const first = mount('/w/w/directory/members')
    fireEvent.change(await screen.findByLabelText('Search name or email'), { target: { value: 'ana' } })
    first.unmount()
    // A fresh visit (new navigation, other history entry) starts empty, as does another Workspace.
    sessionStorage.clear()
    mount('/w/other/directory/members')
    expect((await screen.findByLabelText('Search name or email') as HTMLInputElement).value).toBe('')
  })
})

describe('All members when the list may not be read (PFI-241)', () => {
  it('says why and does not call the Workspace empty', async () => {
    api.listPeople.mockRejectedValue(new ApiError(403, 'forbidden', 'forbidden'))
    mount('/w/w/directory/members')
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.queryByText('No member matches.')).toBeNull()
  })
})

describe('the member list once it may no longer be read (PFI-241)', () => {
  it('loses its rows', async () => {
    const client = createQueryClient()
    renderWithProviders(<Routes><Route path="/w/:workspaceId/directory/members" element={<TeamsPage />} /></Routes>, { route: '/w/w/directory/members', client })
    expect((await screen.findAllByText('mina@example.com', { exact: false })).length).toBeGreaterThan(0)
    api.listPeople.mockRejectedValue(new ApiError(403, 'forbidden', 'forbidden'))
    await act(async () => { await client.invalidateQueries({ queryKey: ['people', 'w'] }); await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(screen.queryByText('mina@example.com', { exact: false })).toBeNull()
  })
})

describe('Add to team from All members', () => {
  const row = () => waitFor(() => {
    const found = screen.getAllByText('Lone Wolf').map((name) => name.closest('li')).find((item) => item?.querySelector('select'))
    if (!found) throw new Error('the row with the Team choice is not drawn yet')
    return found
  })
  const choose = async (name: string) => fireEvent.change(within(await row()).getByRole('combobox'), { target: { value: name } })
  const button = async () => within(await row()).getByRole('button', { name: 'Add to team' }) as HTMLButtonElement

  it('chooses no Team for the person, and says what the chosen one gives before adding', async () => {
    api.listTeamProjects.mockResolvedValue([{ id: 'p', name: 'Hiring', teamRole: 'EDITOR' }])
    mount('/w/w/directory/members')
    await waitFor(async () => expect((await button()).disabled).toBe(true))
    expect((within(await row()).getByRole('combobox') as HTMLSelectElement).value).toBe('')
    await choose('t1')
    expect((await button()).disabled).toBe(false)
    expect(await within(await row()).findByText(/Hiring \(Editor\)/)).toBeTruthy()
  })

  it('keeps the role of somebody put in the Team meanwhile, also when no other Team is left (PFI-308)', async () => {
    api.addTeamMember.mockImplementation(() => {
      const all = teams.filter((team) => !team.archivedAt).map(({ id, name }) => ({ id, name }))
      api.listPeople.mockResolvedValue(people.map((item) => (item.userId === 'lone' ? { ...item, teams: all } : item)))
      return Promise.reject(new ApiError(409, 'version_conflict', 'conflict'))
    })
    mount('/w/w/directory/members')
    await waitFor(async () => expect(within(await row()).getByRole('combobox')).toBeTruthy())
    await choose('t1')
    const line = (await row())
    fireEvent.click(await button())
    expect(await within(line).findByText('Already in Platform; the role was not changed.')).toBeTruthy()
    expect(api.addTeamMember).toHaveBeenCalledWith('w', 't1', 'lone', 'MEMBER', null)
    await waitFor(() => expect(within(line).queryByRole('combobox')).toBeNull())
    expect(within(line).getByText('Already in Platform; the role was not changed.')).toBeTruthy()
  })

  it('takes one press while it runs, and says that it failed', async () => {
    let fail: (error: Error) => void = () => undefined
    api.addTeamMember.mockReturnValue(new Promise((_, reject) => { fail = reject }))
    mount('/w/w/directory/members')
    await row()
    await waitFor(async () => expect(within(await row()).getByRole('combobox')).toBeTruthy())
    await choose('t1')
    fireEvent.click(await button())
    fireEvent.click(await button())
    expect(api.addTeamMember).toHaveBeenCalledTimes(1)
    await act(async () => fail(new ApiError(500, 'internal', 'x')))
    expect(await within(await row()).findByRole('alert')).toBeTruthy()
    expect((await button()).disabled).toBe(false)
  })
})

describe('the list after a run of "add to a Team"', () => {
  it('keeps the keyboard at "select all" once the selection and its button are gone', async () => {
    mount('/w/w/directory/members')
    fireEvent.click(await screen.findByRole('checkbox', { name: /Ana Park/ }))
    const opener = screen.getByRole('button', { name: 'Add to Team' })
    opener.focus()
    fireEvent.click(opener)
    fireEvent.click(screen.getByRole('button', { name: 'finish' }))
    fireEvent.click(screen.getByRole('button', { name: 'close window' }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('checkbox', { name: 'Select all visible rows' })))
    expect(screen.queryByRole('button', { name: 'Add to Team' })).toBeNull()
  })
})
