import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { queryKeys } from '../../data/queryKeys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { ProjectView, WorkflowState } from '@penfii/contracts'
import { fixtureBoard, fixtureStates, fixtureTicket as ticket } from './testFixtures'
import { defaultDefinition, emptyFilter } from './viewModel'

const api = vi.hoisted(() => ({
  getProjectBoard: vi.fn(), getSprintResults: vi.fn(), getSprintClosePreview: vi.fn(), getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), getProjectWorkflow: vi.fn(), getSpace: vi.fn(), getTicket: vi.fn(), getTicketChildren: vi.fn(), getProjectLabels: vi.fn(),
  restoreTicketFromTrash: vi.fn(), getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(), getTicketComments: vi.fn(), getTicketActivity: vi.fn(),
  getTicketRevisions: vi.fn(), getTicketRevision: vi.fn(), changeTicketStatus: vi.fn(), updateTicket: vi.fn(),
  moveTicket: vi.fn(), getProjectViews: vi.fn(), createProjectView: vi.fn(), updateProjectView: vi.fn(), deleteProjectView: vi.fn(),
  getProjectPlanning: vi.fn(), getTicketDependencies: vi.fn(), addTicketDependency: vi.fn(), removeDependency: vi.fn(), waiveDependency: vi.fn(), restoreDependency: vi.fn(),
  assignSprint: vi.fn(), setTicketMilestones: vi.fn(), updateWorkflowState: vi.fn(), createSprint: vi.fn(), sprintCommand: vi.fn(),
  createMilestone: vi.fn(), updateMilestone: vi.fn(), updateSprint: vi.fn(), createWorkflowState: vi.fn(), deleteWorkflowState: vi.fn(),
  getSprintArchiveSchedule: vi.fn(), getProjectVelocity: vi.fn(), getSprintReport: vi.fn(), bulkTickets: vi.fn(), listProjectArchive: vi.fn(), archiveTicket: vi.fn(), unarchiveTicket: vi.fn(), rescheduleSprintArchive: vi.fn(), cancelSprintArchive: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { PlanningPage } from './PlanningPage'
import { forgetUnsent } from '../../app/unsent'
import { Work } from './Work'
import { NoticeHost, dismissNotice } from '../../design/notices'
import { DetailPanelHost } from './testHost'
import { renderWithProviders } from '../../test/renderWithProviders'
import { PHONE, setViewport } from '../../test/viewport'

const BOARD_PATH = '/w/w/projects/p/work'
const backend = { id: 'l-be', name: 'backend', color: null }

function mount(path: string) {
  return renderWithProviders(
    <><Work target={{ kind: 'PROJECT', workspaceId: 'w', projectId: 'p' }} /><DetailPanelHost /><NoticeHost /></>,
    { route: path, path: '/w/:workspaceId/projects/:projectId/work' },
  )
}

function savedView(partial: Partial<ProjectView> = {}): ProjectView {
  return {
    id: 'v1', projectId: 'p', targetKind: 'PROJECT', teamId: null, name: 'Backend', layout: 'BOARD', scope: 'PERSONAL', ownerId: 'u1',
    definition: { ...defaultDefinition(), filter: { ...emptyFilter(), labelIds: ['l-be'] } },
    version: 3, canEdit: true, createdAt: '2026-10-19T00:00:00Z', updatedAt: '2026-10-19T00:00:00Z', ...partial,
  }
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  forgetUnsent()
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Penfii App', teamIds: [] }], channels: [], dms: [] })
  api.getProjectLabels.mockResolvedValue([backend, { id: 'l-fe', name: 'frontend', color: null }])
  api.getProjectMembers.mockResolvedValue([{ userId: 'u1', displayName: 'John Park' }])
  api.getProjectTicketTypes.mockResolvedValue([])
  api.getTicketChildren.mockResolvedValue([])
  api.getSprintArchiveSchedule.mockResolvedValue(null)
  api.getProjectVelocity.mockResolvedValue({ unit: null, generatedAt: '2026-11-01T00:00:00Z', scope: 'VISIBLE_TICKETS', sprints: [] })
  api.getSprintReport.mockResolvedValue({ sprint: { id: 's1' }, availability: { available: false, reason: 'NOT_STARTED' }, provisional: false, generatedAt: '2026-11-01T00:00:00Z', scope: 'VISIBLE_TICKETS', startPlan: null, completed: null, remaining: null, adherence: null, burndown: [], changes: [], tickets: [] })
  api.getTicketComments.mockResolvedValue([])
  api.getTicketActivity.mockResolvedValue({ items: [], nextCursor: null })
  api.getTicketRevisions.mockResolvedValue({ items: [], nextBefore: null })
  api.getProjectViews.mockResolvedValue([])
  api.getFavorites.mockResolvedValue([])
  api.getLater.mockResolvedValue([])
  api.getProjectPins.mockResolvedValue({ canManage: false, pins: [] })
  api.getProjectPlanning.mockResolvedValue({ canManage: false, sprints: [], milestones: [] })
  api.getProjectWorkflow.mockResolvedValue({ projectId: 'p', version: 4, mode: 'FLEXIBLE', canManage: true, draft: null, states: [], transitions: [] })
  api.getTicketDependencies.mockResolvedValue({ ticketId: 'a', blockedBy: [], blocks: [], related: [], canEdit: true, canWaive: false })
})
afterEach(cleanup)

describe('Views on the Board', () => {
  const tickets = [
    ticket({ id: 'a', key: 'PFI-001', title: 'API login', labels: [backend] }),
    ticket({ id: 'b', key: 'PFI-002', title: 'Login page', labels: [{ id: 'l-fe', name: 'frontend', color: null }] }),
  ]

  it('shows all work by default and a saved View\'s filter when it is selected', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard(tickets))
    api.getProjectViews.mockResolvedValue([savedView()])
    mount(`${BOARD_PATH}?v=v1`)
    expect(await screen.findByText('API login')).toBeTruthy()
    expect(screen.queryByText('Login page')).toBeNull()
    expect(screen.getByText('Showing 1 of 2 with filters')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'All work' }))
    expect(await screen.findByText('Login page')).toBeTruthy()
  })

  it('narrows by the search box as a draft that can be saved over the View, with its version', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard(tickets))
    api.getProjectViews.mockResolvedValue([savedView({ definition: defaultDefinition() })])
    api.updateProjectView.mockImplementation((_id: string, body: { definition: unknown }) => Promise.resolve(savedView({ version: 4, definition: body.definition as ProjectView['definition'] })))
    mount(`${BOARD_PATH}?v=v1`)
    await screen.findByText('API login')
    fireEvent.change(screen.getByLabelText('Search title or key'), { target: { value: 'page' } })
    // The address follows the box when typing rests or the box loses the focus (X2-02).
    fireEvent.blur(screen.getByLabelText('Search title or key'))
    expect(screen.queryByText('API login')).toBeNull()
    expect(screen.getByText('You have unsaved changes.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(api.updateProjectView).toHaveBeenCalledTimes(1))
    expect(api.updateProjectView).toHaveBeenCalledWith('v1', { expectedVersion: 3, layout: 'BOARD', definition: expect.objectContaining({ filter: expect.objectContaining({ text: 'page' }) }) })
  })

  it('does not let a read-only member save over a shared View', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard(tickets))
    api.getProjectViews.mockResolvedValue([savedView({ scope: 'PROJECT', canEdit: false, definition: defaultDefinition() })])
    mount(`${BOARD_PATH}?v=v1`)
    await screen.findByText('API login')
    fireEvent.change(screen.getByLabelText('Search title or key'), { target: { value: 'api' } })
    fireEvent.blur(screen.getByLabelText('Search title or key'))
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Save as new view' })).toBeTruthy()
  })

  it('creates a View from the current draft and selects it', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard(tickets))
    api.createProjectView.mockResolvedValue(savedView({ id: 'v2', name: 'Login work' }))
    mount(`${BOARD_PATH}?d=1&q=login`)
    await screen.findByText('API login')
    fireEvent.click(screen.getByRole('button', { name: 'Save view' }))
    fireEvent.change(screen.getByLabelText('View name'), { target: { value: 'Login work' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.createProjectView).toHaveBeenCalledTimes(1))
    expect(api.createProjectView).toHaveBeenCalledWith('p', { name: 'Login work', scope: 'PERSONAL', layout: 'BOARD', definition: expect.objectContaining({ filter: expect.objectContaining({ text: 'login' }) }) }, expect.any(String))
  })

  it('explains a taken name instead of failing silently', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard(tickets))
    api.createProjectView.mockRejectedValue(Object.assign(new Error('taken'), { code: 'view_name_taken' }))
    mount(`${BOARD_PATH}?d=1&q=login`)
    await screen.findByText('API login')
    fireEvent.click(screen.getByRole('button', { name: 'Save view' }))
    fireEvent.change(screen.getByLabelText('View name'), { target: { value: 'Backend' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByText('A view with this name already exists.')).toBeTruthy()
  })

  it('groups by assignee and says cards cannot be dragged there', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'API login', assigneeId: 'u1', assigneeName: 'John Park' }), ticket({ id: 'b', title: 'Login page' })]))
    mount(`${BOARD_PATH}?d=1&group=ASSIGNEE`)
    await screen.findByText('API login')
    const columns = screen.getAllByRole('region')
    expect(columns.map((column) => column.getAttribute('aria-label'))).toEqual(['John Park', 'Unassigned'])
    expect(screen.getByText(/Cards cannot be dragged in this grouping/)).toBeTruthy()
    expect(document.querySelectorAll('.ticket-card[draggable="true"]').length).toBe(0)
  })
})

describe('bulk archive and trash on the Board', () => {
  const finished = (id: string, key: string, title: string) => ticket({ id, key, title, statusId: 's-done' })
  const adminBoard = (tickets: ReturnType<typeof ticket>[], manage = true) => ({ ...fixtureBoard(tickets), canManageWorkflow: manage })

  it('lets a Project admin choose only Completed and Canceled cards', async () => {
    api.getProjectBoard.mockResolvedValue(adminBoard([finished('a', 'PFI-001', 'Shipped'), ticket({ id: 'b', key: 'PFI-002', title: 'Open work' })]))
    mount(BOARD_PATH)
    await screen.findByText('Shipped')
    expect(screen.getByRole('checkbox', { name: 'Select PFI-001' })).toBeTruthy()
    expect(screen.queryByRole('checkbox', { name: 'Select PFI-002' })).toBeNull()
  })

  it('offers no choosing to anyone else', async () => {
    api.getProjectBoard.mockResolvedValue(adminBoard([finished('a', 'PFI-001', 'Shipped')], false))
    mount(BOARD_PATH)
    await screen.findByText('Shipped')
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('archives the chosen cards in one operation', async () => {
    api.getProjectBoard.mockResolvedValue(adminBoard([finished('a', 'PFI-001', 'Shipped'), finished('b', 'PFI-002', 'Fixed')]))
    api.bulkTickets.mockResolvedValue({ total: 2, succeeded: 2, failed: 0, items: [{ ticketId: 'a', key: 'PFI-001', ok: true, code: null, message: null }, { ticketId: 'b', key: 'PFI-002', ok: true, code: null, message: null }] })
    mount(BOARD_PATH)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select PFI-001' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select PFI-002' }))
    expect(screen.getByText('2 completed/canceled selected')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Archive 2' }))
    // Archiving asks first, with the count that will really be archived, and sends nothing until confirmed.
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/Archive the 2 that can be archived/)).toBeTruthy()
    expect(api.bulkTickets).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Archive' }))
    await waitFor(() => expect(api.bulkTickets).toHaveBeenCalledWith('w', ['a', 'b'], { type: 'ARCHIVE', onlyFinished: true }, expect.any(String)))
    expect((await screen.findAllByText(/2 archived/)).length).toBeGreaterThan(0)
  })

  it('chooses a whole column with one check, shows a partial choice in words and leaves out what cannot be archived', async () => {
    const withChild = { ...finished('b', 'PFI-002', 'Has open child'), childSummary: { total: 2, done: 1, canceled: 0 } }
    api.getProjectBoard.mockResolvedValue(adminBoard([finished('a', 'PFI-001', 'Shipped'), withChild]))
    mount(BOARD_PATH)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select PFI-001' }))
    const column = screen.getByRole('checkbox', { name: /Choose every Completed and Canceled ticket/ }) as HTMLInputElement
    expect(column.indeterminate).toBe(true)
    expect(column.getAttribute('aria-checked')).toBe('mixed')
    expect(screen.getByText('1/2')).toBeTruthy()
    fireEvent.click(column)
    expect(screen.getByText('2 completed/canceled selected')).toBeTruthy()
    // Choosing the column does not archive anything; the one with an unfinished child is named as left out.
    expect(api.bulkTickets).not.toHaveBeenCalled()
    expect(screen.getByText(/1 will not be archived: 1 with unfinished child tickets/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Archive 1' })).toBeTruthy()
  })

  const trashTwo = async () => {
    api.getProjectBoard.mockResolvedValue(adminBoard([finished('a', 'PFI-001', 'Shipped'), finished('b', 'PFI-002', 'Parent')]))
    mount(BOARD_PATH)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select PFI-001' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select PFI-002' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move to trash' }))
  }

  it('asks before moving to the trash, and sends nothing when declined', async () => {
    await trashTwo()
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/Move the 2 selected tickets to the trash\?/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Go back' }))
    expect(api.bulkTickets).not.toHaveBeenCalled()
    expect(screen.getByText('2 completed/canceled selected')).toBeTruthy()
  })

  it('on a phone moves to the trash without a blocking question: the result carries Undo', async () => {
    setViewport(PHONE)
    api.getProjectBoard.mockResolvedValue(adminBoard([finished('a', 'PFI-001', 'Shipped'), finished('b', 'PFI-002', 'Parent')]))
    api.bulkTickets.mockResolvedValue({ total: 2, succeeded: 2, failed: 0, items: [{ ticketId: 'a', key: 'PFI-001', ok: true, code: null, message: null }, { ticketId: 'b', key: 'PFI-002', ok: true, code: null, message: null }] })
    mount(BOARD_PATH)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select PFI-001' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select PFI-002' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move to trash' }))
    await waitFor(() => expect(api.bulkTickets).toHaveBeenCalledWith('w', ['a', 'b'], { type: 'TRASH' }, expect.any(String)))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(await screen.findByRole('button', { name: 'Undo' })).toBeTruthy()
    dismissNotice()
  })

  it('keeps the trash result in the bar and offers Undo, which restores what was moved', async () => {
    api.bulkTickets.mockResolvedValue({ total: 2, succeeded: 2, failed: 0, items: [{ ticketId: 'a', key: 'PFI-001', ok: true, code: null, message: null }, { ticketId: 'b', key: 'PFI-002', ok: true, code: null, message: null }] })
    api.restoreTicketFromTrash.mockResolvedValue(undefined)
    await trashTwo()
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Move to trash' }))
    await waitFor(() => expect(api.bulkTickets).toHaveBeenCalledWith('w', ['a', 'b'], { type: 'TRASH' }, expect.any(String)))
    expect(await screen.findAllByText(/2 moved to the trash/)).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(api.restoreTicketFromTrash).toHaveBeenCalledTimes(2))
    expect(api.restoreTicketFromTrash).toHaveBeenCalledWith('a')
    expect(await screen.findByText('2 restored from the trash')).toBeTruthy()
    dismissNotice()
  })

  it('archives from the Table and, after Undo, leaves no stale result in the bar', async () => {
    api.getProjectBoard.mockResolvedValue(adminBoard([finished('a', 'PFI-001', 'Shipped'), ticket({ id: 'b', key: 'PFI-002', title: 'Open work' })]))
    api.bulkTickets.mockResolvedValue({ total: 1, succeeded: 1, failed: 0, items: [{ ticketId: 'a', key: 'PFI-001', ok: true, code: null, message: null }] })
    api.unarchiveTicket.mockResolvedValue(undefined)
    mount(`${BOARD_PATH}?layout=table`)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select all' }))
    const bar = screen.getByRole('region', { name: 'Bulk change' })
    // The open ticket is chosen too but is named as left out; only the finished one is sent.
    expect(within(bar).getByText(/1 will not be archived: 1 not Completed or Canceled/)).toBeTruthy()
    fireEvent.click(within(bar).getByRole('button', { name: 'Archive 1' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Archive' }))
    await waitFor(() => expect(api.bulkTickets).toHaveBeenCalledWith('w', ['a'], { type: 'ARCHIVE', onlyFinished: true }, expect.any(String)))
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(api.unarchiveTicket).toHaveBeenCalledWith('a'))
    expect(await screen.findByText('1 taken out of the archive')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Bulk change' })).toBeNull())
    expect(screen.queryByText(/0 of 0/)).toBeNull()
    dismissNotice()
  })

  it('does not report success for a partial run: the refused card is named, stays chosen, and the failure stays on screen', async () => {
    api.bulkTickets.mockResolvedValue({ total: 2, succeeded: 1, failed: 1, items: [{ ticketId: 'a', key: 'PFI-001', ok: true, code: null, message: null }, { ticketId: 'b', key: null, ok: false, code: 'open_children', message: 'x' }] })
    await trashTwo()
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Move to trash' }))
    await waitFor(() => expect(api.bulkTickets).toHaveBeenCalledWith('w', ['a', 'b'], { type: 'TRASH' }, expect.any(String)))
    expect((await screen.findAllByRole('alert'))[0]?.textContent).toContain('1 of 2 moved to the trash')
    expect(screen.getByText(/It has unfinished child tickets/)).toBeTruthy()
    expect(screen.getByText('1 completed/canceled selected')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry the failed ones' })).toBeTruthy()
    // The same words reach the notice, which has no timer: it stays until dismissed.
    expect(screen.getByRole('button', { name: 'Dismiss', hidden: false })).toBeTruthy()
    dismissNotice()
  })
})

describe('archived tickets', () => {
  it('lists them for reading and opens one', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([]))
    api.listProjectArchive.mockResolvedValue({ items: [{ id: 'x', key: 'PFI-009', title: 'Old release', hierarchyKind: 'TASK', archivedAt: '2026-11-01T00:00:00Z', archivedBy: null, archivedByName: 'felix', trashed: false }], nextCursor: null, matched: 1, total: 1 })
    mount(BOARD_PATH)
    fireEvent.click(await screen.findByRole('button', { name: 'Archived tickets' }))
    expect(await screen.findByText('Old release')).toBeTruthy()
    expect(screen.getByText(/felix/)).toBeTruthy()
  })

  it('opens an archived ticket read-only, with Unarchive for the admin', async () => {
    const archived = ticket({ id: 'x', key: 'PFI-009', title: 'Old release', archivedAt: '2026-11-01T00:00:00Z' })
    api.getProjectBoard.mockResolvedValue({ ...fixtureBoard([]), canManageWorkflow: true })
    api.getTicket.mockResolvedValue(archived)
    api.unarchiveTicket.mockResolvedValue(undefined)
    mount(`${BOARD_PATH}?panel=ticket:x`)
    expect(await screen.findByText(/This ticket is archived/)).toBeTruthy()
    expect(screen.queryByLabelText('Title')).toBeNull()
    // Read-only: the State is shown, with no menu to change it.
    expect(screen.queryByRole('button', { name: /^Change state: / })).toBeNull()
    // Nothing can be added either: no comment box.
    expect(screen.queryByPlaceholderText(/Write a comment/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Unarchive' }))
    await waitFor(() => expect(api.unarchiveTicket).toHaveBeenCalledWith('x'))
  })
})

describe('ordering, blocking and WIP on the Board', () => {
  it('moves a child with Alt+ArrowDown next to its sibling, in the shared order', async () => {
    const parent = { id: 'p1', key: 'PFI-010', title: 'Parent', hierarchyKind: 'TASK' as const }
    api.getProjectBoard.mockResolvedValue(fixtureBoard([
      ticket({ id: 'p1', key: 'PFI-010', title: 'Parent', childSummary: { total: 2, done: 0, canceled: 0 } }),
      ticket({ id: 'a', key: 'PFI-001', title: 'First', hierarchyKind: 'SUBTASK', parentId: 'p1', parent }),
      ticket({ id: 'b', key: 'PFI-002', title: 'Second', hierarchyKind: 'SUBTASK', parentId: 'p1', parent }),
    ]))
    api.moveTicket.mockResolvedValue(ticket({ id: 'a' }))
    mount(BOARD_PATH)
    const open = (await screen.findByText('First')).closest('article')?.querySelector('button')
    if (!open) throw new Error('card button missing')
    fireEvent.keyDown(open, { key: 'ArrowDown', altKey: true })
    await waitFor(() => expect(api.moveTicket).toHaveBeenCalledTimes(1))
    expect(api.moveTicket).toHaveBeenCalledWith('a', { afterId: 'b' }, expect.any(String))
  })

  it('moves a lone card past the next top-level card in the shared order, as it is shown', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', key: 'PFI-001', title: 'First' }), ticket({ id: 'b', key: 'PFI-002', title: 'Second' })]))
    api.moveTicket.mockResolvedValue(ticket({ id: 'a' }))
    mount(BOARD_PATH)
    const open = (await screen.findByText('First')).closest('article')?.querySelector('button')
    if (!open) throw new Error('card button missing')
    fireEvent.keyDown(open, { key: 'ArrowDown', altKey: true })
    await waitFor(() => expect(api.moveTicket).toHaveBeenCalledWith('a', { afterId: 'b' }, expect.any(String)))
  })

  it('keeps the card where it was and explains when a predecessor blocks completing it', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', key: 'PFI-001', title: 'Waiting', dependencies: { openBlockers: 1, blockedBy: 1, blocks: 0 } })]))
    api.moveTicket.mockRejectedValue(Object.assign(new Error('blocked'), { code: 'dependency_blocked' }))
    mount(BOARD_PATH)
    const open = (await screen.findByText('Waiting')).closest('article')?.querySelector('button')
    if (!open) throw new Error('card button missing')
    expect(screen.getByText('Open predecessors 1')).toBeTruthy()
    fireEvent.keyDown(open, { key: 'ArrowRight', altKey: true })
    expect((await screen.findByRole('alert')).textContent).toContain('block completing')
    expect(api.moveTicket).toHaveBeenCalledWith('a', { expectedRevision: 1, statusId: 's-doing' }, expect.any(String))
  })

  it('calls a finished card whose predecessor reopened a recheck, and an in-progress one still waiting', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'Finished', statusId: 's-done', dependencies: { openBlockers: 2, blockedBy: 2, blocks: 0 } }), ticket({ id: 'b', title: 'Underway', statusId: 's-doing', dependencies: { openBlockers: 1, blockedBy: 1, blocks: 0 } })]))
    mount(BOARD_PATH)
    await screen.findByText('Underway')
    expect(screen.getByText('Recheck 2')).toBeTruthy()
    expect(screen.getByText('Open predecessors 1')).toBeTruthy()
  })

  it('warns over the WIP limit using the whole column even when a filter hides cards', async () => {
    const limited: WorkflowState[] = fixtureStates.map((state) => (state.id === 's-todo' ? { ...state, wipLimit: 2 } : state))
    api.getProjectBoard.mockResolvedValue(fixtureBoard([
      ticket({ id: 'a', title: 'One', labels: [backend] }), ticket({ id: 'b', title: 'Two' }), ticket({ id: 'c', title: 'Three' }),
    ], true, limited))
    mount(`${BOARD_PATH}?d=1&label=l-be`)
    await screen.findByText('One')
    expect(screen.queryByText('Two')).toBeNull()
    const todo = screen.getByRole('region', { name: 'Todo' })
    expect(within(todo).getByText(/Over WIP · WIP 3\/2/)).toBeTruthy()
  })

  it('shows no WIP badge for a column without a limit', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'One' })]))
    mount(BOARD_PATH)
    await screen.findByText('One')
    expect(screen.queryByText(/WIP/)).toBeNull()
  })

  it('lets an admin set the limit and sends the workflow version', async () => {
    const board = { ...fixtureBoard([ticket({ id: 'a', title: 'One' })]), canManageWorkflow: true, workflowVersion: 7 }
    api.getProjectBoard.mockResolvedValue(board)
    api.updateWorkflowState.mockResolvedValue({ version: 8, state: fixtureStates[0] })
    mount(BOARD_PATH)
    await screen.findByText('One')
    fireEvent.click(within(screen.getByRole('region', { name: 'Todo' })).getByRole('button', { name: 'Column menu for Todo' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /Set WIP limit/ }))
    fireEvent.change(await screen.findByLabelText('WIP limit'), { target: { value: '3' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateWorkflowState).toHaveBeenCalledWith('p', 's-todo', { expectedWorkflowVersion: 7, wipLimit: 3 }))
  })
})

describe('children of a Done or archived parent (FEA-126)', () => {
  const sub = (partial: Partial<ReturnType<typeof ticket>> = {}) =>
    ticket({ id: 'c', key: 'PFI-011', title: 'Child', hierarchyKind: 'SUBTASK', parentId: 'a', parent: { id: 'a', key: 'PFI-010', title: 'Task A', hierarchyKind: 'TASK' }, statusId: 's-doing', ...partial })

  it('says how many children are open again on a Done parent, and keeps the parent Done', async () => {
    const parent = ticket({ id: 'a', key: 'PFI-010', title: 'Task A', hierarchyKind: 'TASK', statusId: 's-done', childSummary: { total: 3, done: 1, canceled: 1 } })
    api.getProjectBoard.mockResolvedValue(fixtureBoard([parent]))
    api.getTicket.mockResolvedValue(parent)
    api.getTicketChildren.mockResolvedValue([])
    mount(`${BOARD_PATH}?panel=ticket:a`)
    const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
    expect(await within(panel).findByText(/1 child ticket\(s\) are open again\. The parent stays Completed/)).toBeTruthy()
    expect(within(panel).getByText('1 open again. The parent is still Completed.')).toBeTruthy()
    expect(within(panel).getByRole('button', { name: 'Change state: Done' })).toBeTruthy()
  })

  it('says nothing about open children when every child is finished', async () => {
    const parent = ticket({ id: 'a', key: 'PFI-010', title: 'Task A', hierarchyKind: 'TASK', statusId: 's-done', childSummary: { total: 2, done: 2, canceled: 0 } })
    api.getProjectBoard.mockResolvedValue(fixtureBoard([parent]))
    api.getTicket.mockResolvedValue(parent)
    api.getTicketChildren.mockResolvedValue([])
    mount(`${BOARD_PATH}?panel=ticket:a`)
    await screen.findByRole('complementary', { name: 'Ticket detail' })
    expect(screen.queryByText(/are open again/)).toBeNull()
  })

  it('explains an archived parent on its child and lets the admin unarchive it from there', async () => {
    const parent = ticket({ id: 'a', key: 'PFI-010', title: 'Task A', hierarchyKind: 'TASK', statusId: 's-done', archivedAt: '2026-11-01T00:00:00Z' })
    api.getProjectBoard.mockResolvedValue({ ...fixtureBoard([sub()]), canManageWorkflow: true })
    api.getTicket.mockImplementation((id: string) => Promise.resolve(id === 'a' ? parent : sub()))
    api.unarchiveTicket.mockResolvedValue(undefined)
    mount(`${BOARD_PATH}?panel=ticket:c`)
    const note = await screen.findByText(/The parent ticket PFI-010 is archived\. This ticket can only be completed or canceled/)
    expect(screen.getByRole('button', { name: 'Open parent PFI-010' })).toBeTruthy()
    expect(screen.queryByText(/Ask one to/)).toBeNull()
    api.getTicket.mockImplementation((id: string) => Promise.resolve(id === 'a' ? { ...parent, archivedAt: null } : sub()))
    fireEvent.click(within(note.closest('.parent-archived-note') as HTMLElement).getByRole('button', { name: 'Unarchive' }))
    await waitFor(() => expect(api.unarchiveTicket).toHaveBeenCalledWith('a'))
    await waitFor(() => expect(screen.queryByText(/is archived\. This ticket can only be completed or canceled/)).toBeNull())
  })

  it('tells someone who cannot unarchive who can, and gives them no Unarchive', async () => {
    const parent = ticket({ id: 'a', key: 'PFI-010', title: 'Task A', hierarchyKind: 'TASK', statusId: 's-done', archivedAt: '2026-11-01T00:00:00Z' })
    api.getProjectBoard.mockResolvedValue(fixtureBoard([sub()]))
    api.getTicket.mockImplementation((id: string) => Promise.resolve(id === 'a' ? parent : sub()))
    mount(`${BOARD_PATH}?panel=ticket:c`)
    expect(await screen.findByText(/A Project admin can unarchive it/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Unarchive' })).toBeNull()
  })

  it('shows no note below a parent that is not archived', async () => {
    const parent = ticket({ id: 'a', key: 'PFI-010', title: 'Task A', hierarchyKind: 'TASK', statusId: 's-done' })
    api.getProjectBoard.mockResolvedValue(fixtureBoard([sub()]))
    api.getTicket.mockImplementation((id: string) => Promise.resolve(id === 'a' ? parent : sub()))
    mount(`${BOARD_PATH}?panel=ticket:c`)
    await screen.findByRole('complementary', { name: 'Ticket detail' })
    expect(screen.queryByText(/is archived\. This ticket can only/)).toBeNull()
  })

  it('uses one message for the refusal on every path (panel, Table menu, drag, the children checkbox)', async () => {
    const { moveErrorKey } = await import('./moveErrors')
    expect(moveErrorKey(Object.assign(new Error('x'), { code: 'parent_archived' }))).toBe('work.move.parentArchived')
  })
})

describe('dependencies in the ticket panel', () => {
  const waiting = ticket({ id: 'a', key: 'PFI-001', title: 'Waiting' })
  const other = ticket({ id: 'b', key: 'PFI-002', title: 'Other' })
  const edge = { id: 'e1', ticket: { id: 'b', key: 'PFI-002', title: 'Other', hierarchyKind: 'TASK' as const }, stateName: 'Todo', stateCategory: 'NOT_STARTED' as const, satisfied: false, createdAt: '2026-10-19T00:00:00Z', kind: 'BLOCKS' as const, waived: false, waiveReason: null, predecessorCanceled: false, needsReview: false }

  beforeEach(() => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([waiting, other]))
    api.getTicket.mockResolvedValue(waiting)
  })

  it('lists what must finish first and removes one', async () => {
    api.getTicketDependencies.mockResolvedValue({ ticketId: 'a', blockedBy: [edge], blocks: [], related: [], canEdit: true, canWaive: false })
    api.removeDependency.mockResolvedValue(undefined)
    mount(`${BOARD_PATH}?panel=ticket:a`)
    const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
    expect(await within(panel).findByText('Must finish first')).toBeTruthy()
    expect(within(panel).getByText(/Waiting · Todo/)).toBeTruthy()
    fireEvent.click(within(panel).getByRole('button', { name: 'Remove predecessor PFI-002' }))
    await waitFor(() => expect(api.removeDependency).toHaveBeenCalledWith('e1'))
  })

  it('explains a canceled predecessor and lets an admin waive it with a reason, then restore it', async () => {
    const canceled = { ...edge, stateName: 'Canceled', stateCategory: 'CANCELED' as const, predecessorCanceled: true }
    api.getTicketDependencies.mockResolvedValue({ ticketId: 'a', blockedBy: [canceled], blocks: [], related: [], canEdit: true, canWaive: true })
    api.waiveDependency.mockResolvedValue({})
    mount(`${BOARD_PATH}?panel=ticket:a`)
    const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
    expect(await within(panel).findByText(/PFI-002 was canceled/)).toBeTruthy()
    expect(within(panel).getByText(/Predecessor canceled · Canceled/)).toBeTruthy()
    fireEvent.click(within(panel).getByRole('button', { name: 'Waive' }))
    const submit = within(panel).getAllByRole('button', { name: 'Waive' }).find((button) => button.getAttribute('type') === 'submit') as HTMLElement
    expect((submit as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(within(panel).getByLabelText(/Why waive predecessor/), { target: { value: 'Replaced by PFI-009' } })
    fireEvent.click(submit)
    await waitFor(() => expect(api.waiveDependency).toHaveBeenCalledWith('e1', 'Replaced by PFI-009', expect.any(String)))
  })

  it('does not offer a waiver to someone who cannot waive, but still lets the successor editor remove a canceled relation', async () => {
    const canceled = { ...edge, stateName: 'Canceled', stateCategory: 'CANCELED' as const, predecessorCanceled: true }
    api.getTicketDependencies.mockResolvedValue({ ticketId: 'a', blockedBy: [canceled], blocks: [], related: [], canEdit: true, canWaive: false })
    api.removeDependency.mockResolvedValue(undefined)
    mount(`${BOARD_PATH}?panel=ticket:a`)
    const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
    await within(panel).findByText(/Predecessor canceled/)
    expect(within(panel).queryByRole('button', { name: 'Waive' })).toBeNull()
    fireEvent.click(within(panel).getByRole('button', { name: 'Remove predecessor PFI-002' }))
    await waitFor(() => expect(api.removeDependency).toHaveBeenCalledWith('e1'))
  })

  it('links a related ticket without any block', async () => {
    api.addTicketDependency.mockResolvedValue({})
    mount(`${BOARD_PATH}?panel=ticket:a`)
    const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
    fireEvent.change(await within(panel).findByLabelText('Choose a related ticket'), { target: { value: 'b' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Add related' }))
    await waitFor(() => expect(api.addTicketDependency).toHaveBeenCalledWith('a', 'b', expect.any(String), 'RELATED'))
  })

  it('offers only tickets that can be linked and adds the chosen predecessor', async () => {
    api.addTicketDependency.mockResolvedValue({ ticketId: 'a', blockedBy: [edge], blocks: [], related: [], canEdit: true, canWaive: false })
    mount(`${BOARD_PATH}?panel=ticket:a`)
    const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
    const pick = (await within(panel).findByLabelText('Choose a predecessor')) as HTMLSelectElement
    expect(Array.from(pick.options).map((option) => option.textContent)).toEqual(['Choose a predecessor', 'PFI-002 · Other'])
    fireEvent.change(pick, { target: { value: 'b' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(api.addTicketDependency).toHaveBeenCalledWith('a', 'b', expect.any(String)))
  })

  it('says why a loop is refused', async () => {
    api.addTicketDependency.mockRejectedValue(Object.assign(new Error('cycle'), { code: 'dependency_cycle' }))
    mount(`${BOARD_PATH}?panel=ticket:a`)
    const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
    fireEvent.change(await within(panel).findByLabelText('Choose a predecessor'), { target: { value: 'b' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Add' }))
    expect(await within(panel).findByText('That would make tickets wait for each other.')).toBeTruthy()
  })

  it('shows a Sprint choice only a Task can use', async () => {
    api.getProjectPlanning.mockResolvedValue({
      canManage: false,
      sprints: [{ id: 's1', projectId: 'p', name: 'Sprint 1', goal: null, state: 'ACTIVE', startsOn: '2026-11-02', endsOn: '2026-11-13', version: 2, startedAt: null, endedAt: null }],
      milestones: [],
    })
    api.assignSprint.mockResolvedValue({ ...waiting, sprint: { id: 's1', name: 'Sprint 1', state: 'ACTIVE', inherited: false } })
    mount(`${BOARD_PATH}?panel=ticket:a`)
    const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
    const select = (await within(panel).findByLabelText('Sprint')) as HTMLSelectElement
    await waitFor(() => expect(Array.from(select.options).map((option) => option.textContent)).toContain('Sprint 1'))
    fireEvent.change(select, { target: { value: 's1' } })
    await waitFor(() => expect(api.assignSprint).toHaveBeenCalledWith('a', 's1', expect.any(String)))
  })
})

describe('parent groups on the Board', () => {
  const parent = { id: 'a', key: 'PFI-010', title: 'Task A', hierarchyKind: 'TASK' as const }
  const sub = (id: string, key: string, over = {}) => ticket({ id, key, title: id.toUpperCase(), hierarchyKind: 'SUBTASK', parentId: 'a', parent, ...over })

  it('shows a parent from another State as a header that is neither a card nor counted', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([
      ticket({ id: 'a', key: 'PFI-010', title: 'Task A', statusId: 's-done' }),
      sub('a1', 'PFI-011'),
      sub('a2', 'PFI-012', { statusId: 's-doing' }),
    ]))
    mount(BOARD_PATH)
    await screen.findByText('A1')
    const doing = screen.getByRole('region', { name: 'In Progress' })
    const header = doing.querySelector('[data-context-id="a"]')
    expect(header?.textContent).toContain('PFI-010')
    expect(header?.textContent).toContain('Task A')
    expect(header?.textContent).toContain('Done')
    expect(doing.querySelectorAll('[data-ticket-id]')).toHaveLength(1)
    expect(doing.querySelector('[data-ticket-id="a"]')).toBeNull()
    expect(within(doing).getByLabelText('1')).toBeTruthy()
    const done = screen.getByRole('region', { name: 'Done' })
    expect(done.querySelector('[data-context-id]')).toBeNull()
    expect(done.querySelector('[data-ticket-id="a"]')).toBeTruthy()
    // The header opens the real parent.
    api.getTicket.mockResolvedValue(ticket({ id: 'a', key: 'PFI-010', title: 'Task A', statusId: 's-done' }))
    fireEvent.click(header as Element)
    await waitFor(() => expect(api.getTicket).toHaveBeenCalledWith('a'))
  })

  it('does not count a context header toward WIP', async () => {
    const limited: WorkflowState[] = fixtureStates.map((state) => (state.id === 's-doing' ? { ...state, wipLimit: 1 } : state))
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', key: 'PFI-010', title: 'Task A', statusId: 's-done' }), sub('a2', 'PFI-012', { statusId: 's-doing' })], true, limited))
    mount(BOARD_PATH)
    await screen.findByText('A2')
    const doing = screen.getByRole('region', { name: 'In Progress' })
    expect(within(doing).getByText('WIP 1/1')).toBeTruthy()
    expect(within(doing).queryByText(/Over WIP/)).toBeNull()
  })

  it('moves a child to another State without changing the shared order of its parent group', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', key: 'PFI-010', title: 'Task A' }), sub('a1', 'PFI-011')]))
    api.moveTicket.mockResolvedValue(ticket({ id: 'a1' }))
    mount(BOARD_PATH)
    const open = (await screen.findByText('A1')).closest('article')?.querySelector('button')
    if (!open) throw new Error('card button missing')
    fireEvent.keyDown(open, { key: 'ArrowRight', altKey: true })
    await waitFor(() => expect(api.moveTicket).toHaveBeenCalledTimes(1))
    expect(api.moveTicket).toHaveBeenCalledWith('a1', { expectedRevision: 1, statusId: 's-doing' }, expect.any(String))
  })

  it('is flat and says order is fixed once the sort is not the shared order', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', key: 'PFI-010', title: 'Task A', statusId: 's-done' }), sub('a2', 'PFI-012', { statusId: 's-doing' })]))
    mount(`${BOARD_PATH}?d=1&sort=TITLE:ASC`)
    await screen.findByText('A2')
    expect(document.querySelector('[data-context-id]')).toBeNull()
    expect(screen.getByText(/Order cannot be changed by dragging|not hand-sorted|drag/i)).toBeTruthy()
  })
})

describe('Workflow', () => {
  const board = (manage: boolean) => ({ ...fixtureBoard([ticket({ id: 'a', title: 'One' })]), canManageWorkflow: manage, workflowVersion: 4 })
  const openSettings = async () => {
    await screen.findByText('One')
    fireEvent.click(screen.getByRole('button', { name: 'Workflow' }))
  }

  it('summarizes the Workflow for anyone: the States in order, with no controls, and a link to the editor (PFI-126)', async () => {
    api.getProjectBoard.mockResolvedValue(board(false))
    api.getProjectWorkflow.mockResolvedValue({ projectId: 'p', version: 4, mode: 'CONTROLLED', canManage: false, draft: null, states: fixtureStates, transitions: [{ id: 'a' }] })
    mount(BOARD_PATH)
    await openSettings()
    const list = screen.getByRole('list', { name: 'States' })
    expect(within(list).getAllByRole('listitem').map((item) => item.textContent)).toEqual([expect.stringContaining('Todo'), expect.stringContaining('In Progress'), expect.stringContaining('Done')])
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('button', { name: /^Delete/ })).toBeNull()
    expect(await screen.findByText(/1 transition\(s\)/)).toBeTruthy()
    expect(screen.getByRole('link', { name: /View workflow/ }).getAttribute('href')).toBe('/w/w/projects/p/workflow')
  })

  it('offers an admin "Edit workflow" in the summary and nothing to edit in place', async () => {
    api.getProjectBoard.mockResolvedValue(board(true))
    mount(BOARD_PATH)
    await openSettings()
    expect(screen.getByRole('link', { name: /Edit workflow/ })).toBeTruthy()
    expect(screen.queryByLabelText('Name of In Progress')).toBeNull()
    expect(api.updateWorkflowState).not.toHaveBeenCalled()
  })

  it('gives a reader the same column menu, read-only, and a way into the editor on that State', async () => {
    const states = fixtureStates.map((state) => (state.id === 's-doing' ? { ...state, wipLimit: 3 } : state))
    const limited = { ...fixtureBoard([ticket({ id: 'a', title: 'One' })], true, states), canManageWorkflow: false, workflowVersion: 4 }
    api.getProjectBoard.mockResolvedValue(limited)
    mount(BOARD_PATH)
    await screen.findByText('One')
    const trigger = within(screen.getByRole('region', { name: 'In Progress' })).getByRole('button', { name: 'Column menu for In Progress' })
    fireEvent.click(trigger)
    const menu = await screen.findByRole('menu')
    expect(within(menu).getByText('WIP limit 3 (admins change it)')).toBeTruthy()
    expect(within(menu).queryByRole('menuitem', { name: /Set WIP limit/ })).toBeNull()
    expect(within(menu).getByRole('menuitem', { name: /View this state in workflow/ })).toBeTruthy()
  })

  it('keeps a typed WIP limit when the menu is closed by a press outside, and forgets it on Cancel', async () => {
    api.getProjectBoard.mockResolvedValue(board(true))
    mount(BOARD_PATH)
    await screen.findByText('One')
    const openWip = async () => {
      fireEvent.click(within(screen.getByRole('region', { name: 'Todo' })).getByRole('button', { name: 'Column menu for Todo' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: /Set WIP limit/ }))
      return (await screen.findByLabelText('WIP limit')) as HTMLInputElement
    }
    fireEvent.change(await openWip(), { target: { value: '5' } })
    fireEvent.pointerDown(document.body)
    expect(screen.queryByLabelText('WIP limit')).toBeNull()
    expect((await openWip()).value).toBe('5')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect((await openWip()).value).toBe('')
    expect(api.updateWorkflowState).not.toHaveBeenCalled()
  })
})

describe('Planning page', () => {
  function mountPlanning() {
    return renderWithProviders(
      <><PlanningPage workspaceId="w" projectId="p" /><DetailPanelHost /></>,
      { route: '/w/w/projects/p/planning', path: '/w/:workspaceId/projects/:projectId/planning' },
    )
  }

  it('counts a Milestone\'s days left from the clock, and counts one fewer a day later', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: new Date(2026, 10, 3, 9, 0, 0) })
    try {
      api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'One' })]))
      api.getProjectPlanning.mockResolvedValue({
        canManage: false,
        sprints: [],
        milestones: [{ id: 'm1', projectId: 'p', name: 'Launch', description: null, targetOn: '2026-11-10', state: 'OPEN', reachedAt: null, version: 1 }],
      })
      mountPlanning()
      fireEvent.click(await screen.findByRole('tab', { name: /Milestone/ }))
      expect(await screen.findByText('7 days left')).toBeTruthy()
      act(() => { vi.advanceTimersByTime(24 * 3_600_000) })
      expect(screen.getByText('6 days left')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not drop the typed Sprint name when its dialog is closed, without asking (PFI-258)', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'One' })]))
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [], milestones: [] })
    mountPlanning()
    fireEvent.click(await screen.findByRole('button', { name: 'Create a Sprint' }))
    fireEvent.change(await screen.findByLabelText('Sprint name'), { target: { value: 'Sprint 1' } })
    const dialog = screen.getByLabelText('Sprint name').closest('dialog')!
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close', hidden: true }))
    expect(screen.getByRole('heading', { name: 'Leave without saving?', hidden: true })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing', hidden: true }))
    expect((screen.getByLabelText('Sprint name') as HTMLInputElement).value).toBe('Sprint 1')
  })

  it('says why a Sprint that ends before it starts cannot be created (PFI-258)', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'One' })]))
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [], milestones: [] })
    mountPlanning()
    fireEvent.click(await screen.findByRole('button', { name: 'Create a Sprint' }))
    fireEvent.change(await screen.findByLabelText('Sprint name'), { target: { value: 'Sprint 1' } })
    fireEvent.change(screen.getByLabelText('Starts'), { target: { value: '2026-11-02' } })
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.change(screen.getByLabelText(/^Ends/), { target: { value: '2026-11-01' } })
    expect(screen.getByRole('alert').textContent).toBe('The end date is before the start date.')
    expect(screen.getByLabelText(/^Ends/).getAttribute('aria-invalid')).toBe('true')
    expect((screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('guides an admin to create the first Sprint and Milestone', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'One' })]))
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [], milestones: [] })
    api.createSprint.mockResolvedValue({})
    mountPlanning()
    expect((await screen.findByText(/No Sprints yet/)).textContent).toContain('Create a Sprint')
    fireEvent.click(screen.getByRole('button', { name: 'Create a Sprint' }))
    fireEvent.change(await screen.findByLabelText('Sprint name'), { target: { value: 'Sprint 1' } })
    fireEvent.change(screen.getByLabelText('Starts'), { target: { value: '2026-11-02' } })
    fireEvent.change(screen.getByLabelText('Ends'), { target: { value: '2026-11-13' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.createSprint).toHaveBeenCalledWith('p', { name: 'Sprint 1', startsOn: '2026-11-02', endsOn: '2026-11-13' }, expect.any(String)))
    fireEvent.click(screen.getByRole('tab', { name: /Milestone/ }))
    expect(screen.getByText(/No Milestones yet/).textContent).toContain('Create a Milestone')
  })

  it('fills a new Sprint after the last one with a two-week length, and asks before starting one', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'One' })]))
    const planned = { id: 's9', projectId: 'p', name: 'Sprint 9', goal: null, state: 'PLANNED', startsOn: '2026-11-02', endsOn: '2026-11-13', version: 1, startedAt: null, endedAt: null }
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [planned], milestones: [] })
    api.sprintCommand.mockResolvedValue({ ...planned, state: 'ACTIVE' })
    mountPlanning()
    fireEvent.click(await screen.findByRole('button', { name: 'Create a Sprint' }))
    const dates = (await screen.findAllByDisplayValue(/^2026-11-/)).map((input) => (input as HTMLInputElement).value)
    expect(dates).toEqual(['2026-11-14', '2026-11-27'])
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Create a Sprint' })).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Create a Sprint' })).toBeNull())
    fireEvent.click(await screen.findByRole('button', { name: 'Start' }))
    expect(api.sprintCommand).not.toHaveBeenCalled()
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Start Sprint 9?' })).getByRole('button', { name: 'Start' }))
    await waitFor(() => expect(api.sprintCommand).toHaveBeenCalledWith('s9', 'start', 1, expect.any(String)))
  })

  async function realEditor() {
    return waitFor(() => {
      const found = document.querySelector<HTMLTextAreaElement>('textarea.md-textarea')
      if (!found) throw new Error('editor not loaded')
      return found
    })
  }

  it('reads a Sprint goal as Markdown and edits it in place with the Sprint version (PFI-106)', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'One' })]))
    const sprint = { id: 's1', projectId: 'p', name: 'Sprint 1', goal: 'Ship the **login**', state: 'ACTIVE', startsOn: '2026-11-02', endsOn: '2026-11-13', version: 2, startedAt: null, endedAt: null }
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [sprint], milestones: [] })
    api.getSprintResults.mockResolvedValue({ sprint, baselineCount: 0, baselineRecordedAt: null, results: [] })
    api.updateSprint.mockResolvedValue({ ...sprint, goal: 'New goal', version: 3 })
    mountPlanning()
    expect((await screen.findByText('login')).tagName).toBe('STRONG')
    fireEvent.click(screen.getByRole('button', { name: 'Edit goal' }))
    const box = await realEditor()
    expect(box.value).toBe('Ship the **login**')
    fireEvent.input(box, { target: { value: 'New goal' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateSprint).toHaveBeenCalledWith('s1', { expectedVersion: 2, goal: 'New goal' }))
  })

  const planned = (over: object = {}) => ({ id: 's1', projectId: 'p', name: 'Sprint 1', goal: 'Goal', state: 'ACTIVE', startsOn: '2026-11-02', endsOn: '2026-11-13', version: 2, startedAt: null, endedAt: null, ...over })
  /** The Sprint goal open in the editor with `typed` in it, and a way for the plan to change elsewhere. */
  async function editGoal(typed: string) {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'One' })]))
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [planned()], milestones: [] })
    api.getSprintResults.mockResolvedValue({ sprint: planned(), baselineCount: 0, baselineRecordedAt: null, results: [] })
    const view = mountPlanning()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit goal' }))
    const box = await realEditor()
    fireEvent.input(box, { target: { value: typed } })
    const arrives = async (next: object) => {
      api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [planned(next)], milestones: [] })
      await act(() => view.client.invalidateQueries({ queryKey: ['project-planning'] }))
      await act(() => new Promise((done) => setTimeout(done, 20)))
    }
    return { ...view, box, arrives }
  }

  it('saves a goal against the version the editing started from and keeps the text through the conflict (PFI-253)', async () => {
    api.updateSprint.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'stale')).mockResolvedValue({})
    const { box, arrives } = await editGoal('My goal')
    await arrives({ goal: 'Their goal', version: 3 })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateSprint).toHaveBeenCalledWith('s1', { expectedVersion: 2, goal: 'My goal' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Apply my changes to the latest' }))
    await waitFor(() => expect(box.value).toContain('Their goal'))
    expect(box.value).toContain('My goal')
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.input(box, { target: { value: 'Both goals' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateSprint).toHaveBeenLastCalledWith('s1', { expectedVersion: 3, goal: 'Both goals' }))
  })

  it('keeps the typed goal to copy when the Sprint ends elsewhere (PFI-253)', async () => {
    const { arrives } = await editGoal('My goal')
    await arrives({ state: 'COMPLETED', version: 3 })
    expect(await screen.findByText('This can no longer be edited')).toBeTruthy()
    expect((document.querySelector('.access-ended textarea') as HTMLTextAreaElement).value).toBe('My goal')
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  })

  const description = (over: object = {}) => ({ id: 'm1', projectId: 'p', name: 'Launch', description: null as string | null, targetOn: '2026-11-10', state: 'OPEN', reachedAt: null, version: 5, ...over })
  const copyable = () => [...document.querySelectorAll<HTMLTextAreaElement>('.access-ended textarea')].map((box) => box.value)
  async function refetched(view: ReturnType<typeof mountPlanning>) {
    await act(() => view.client.invalidateQueries({ queryKey: ['project-planning'] }))
    await act(() => new Promise((done) => setTimeout(done, 20)))
  }
  async function openPlan(sprints: object[], milestones: object[] = []) {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'One' })]))
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints, milestones })
    api.getSprintResults.mockResolvedValue({ sprint: planned(), baselineCount: 0, baselineRecordedAt: null, results: [] })
    const view = mountPlanning()
    const change = async (next: { canManage?: boolean; sprints?: object[]; milestones?: object[] }) => {
      api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints, milestones, ...next })
      await refetched(view)
    }
    return { ...view, change }
  }
  async function typeInto(button: HTMLElement, text: string) {
    const before = document.querySelectorAll('textarea.md-textarea').length
    fireEvent.click(button)
    const box = await waitFor(() => {
      const boxes = document.querySelectorAll<HTMLTextAreaElement>('textarea.md-textarea')
      if (boxes.length === before) throw new Error('editor not loaded')
      return boxes[boxes.length - 1]!
    })
    fireEvent.input(box, { target: { value: text } })
    return box
  }

  it('keeps the first goal being written when the Sprint ends elsewhere (PFI-253)', async () => {
    const { change } = await openPlan([planned({ goal: null })])
    await typeInto(await screen.findByRole('button', { name: 'Edit goal' }), 'First goal')
    await change({ sprints: [planned({ goal: null, state: 'COMPLETED', version: 3 })] })
    expect(copyable()).toEqual(['First goal'])
  })

  it('keeps a first Milestone description being written when managing is taken away (PFI-253)', async () => {
    const { change } = await openPlan([], [description()])
    fireEvent.click(await screen.findByRole('tab', { name: 'Milestones' }))
    await typeInto(await screen.findByRole('button', { name: 'Edit description' }), 'First words')
    await change({ canManage: false })
    expect(copyable()).toEqual(['First words'])
  })

  it('keeps the goal of a Sprint deleted elsewhere to copy until it is closed (PFI-253)', async () => {
    const { change } = await openPlan([planned()])
    await typeInto(await screen.findByRole('button', { name: 'Edit goal' }), 'My goal')
    await change({ sprints: [] })
    expect(await screen.findByText('This can no longer be edited')).toBeTruthy()
    expect(copyable()).toEqual(['My goal'])
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByText('This can no longer be edited')).toBeNull()
  })

  it('keeps each open editor\'s own text, and closing one does not forget the other (PFI-253)', async () => {
    const two = [planned(), planned({ id: 's2', name: 'Sprint 2', state: 'PLANNED' }), planned({ id: 's3', name: 'Sprint 3', state: 'PLANNED' })]
    const { change } = await openPlan(two)
    await screen.findByText('Sprint 3')
    const edit = () => screen.getAllByRole('button', { name: 'Edit goal' })[0]!
    await typeInto(edit(), 'Text one')
    await typeInto(edit(), 'Text two')
    await typeInto(edit(), 'Text three')
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel edit' })[2]!)
    await change({ sprints: [] })
    expect(copyable()).toEqual(['Text one', 'Text two'])
  })

  it('saves a Milestone description against the version the editing started from; discarding shows the latest (PFI-253)', async () => {
    const milestone = (over: object = {}) => ({ id: 'm1', projectId: 'p', name: 'Launch', description: 'Description', targetOn: '2026-11-10', state: 'OPEN', reachedAt: null, version: 5, ...over })
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'One' })]))
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [], milestones: [milestone()] })
    api.updateMilestone.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'stale')).mockResolvedValue({})
    const view = mountPlanning()
    fireEvent.click(await screen.findByRole('tab', { name: 'Milestones' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Edit description' }))
    const box = await realEditor()
    fireEvent.input(box, { target: { value: 'Mine' } })
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [], milestones: [milestone({ description: 'Theirs', version: 6 })] })
    await act(() => view.client.invalidateQueries({ queryKey: ['project-planning'] }))
    await act(() => new Promise((done) => setTimeout(done, 20)))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateMilestone).toHaveBeenCalledWith('m1', { expectedVersion: 5, description: 'Mine' }))
    const discard = await screen.findByRole('button', { name: 'Discard mine and show the latest' })
    expect(box.value).toBe('Mine')
    fireEvent.click(discard)
    await waitFor(() => expect(box.value).toBe('Theirs'))
    fireEvent.input(box, { target: { value: 'Theirs, and more' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateMilestone).toHaveBeenLastCalledWith('m1', { expectedVersion: 6, description: 'Theirs, and more' }))
  })

  it('shows a Milestone description and lets only a manager edit it (PFI-106)', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'One' })]))
    const milestone = { id: 'm1', projectId: 'p', name: 'Launch', description: 'Public *beta*', targetOn: '2026-11-10', state: 'OPEN', reachedAt: null, version: 5 }
    api.getProjectPlanning.mockResolvedValue({ canManage: false, sprints: [], milestones: [milestone] })
    mountPlanning()
    fireEvent.click(await screen.findByRole('tab', { name: 'Milestones' }))
    expect((await screen.findByText('beta')).tagName).toBe('EM')
    expect(screen.queryByRole('button', { name: 'Edit description' })).toBeNull()
    cleanup()
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [], milestones: [milestone] })
    api.updateMilestone.mockResolvedValue({ ...milestone, description: null, version: 6 })
    mountPlanning()
    fireEvent.click(await screen.findByRole('tab', { name: 'Milestones' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Edit description' }))
    fireEvent.input(await realEditor(), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateMilestone).toHaveBeenCalledWith('m1', { expectedVersion: 5, description: null }))
  })

  it('says why a Sprint cannot start while another is active', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'One' })]))
    const base = { projectId: 'p', goal: null, startsOn: '2026-11-02', endsOn: '2026-11-13', version: 1, startedAt: null, endedAt: null }
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [{ ...base, id: 'a', name: 'Sprint A', state: 'ACTIVE' }, { ...base, id: 'b', name: 'Sprint B', state: 'PLANNED' }], milestones: [] })
    api.getSprintResults.mockResolvedValue({ sprint: { ...base, id: 'a', name: 'Sprint A', state: 'ACTIVE' }, baselineCount: 0, baselineRecordedAt: null, results: [] })
    mountPlanning()
    expect((await screen.findByRole('button', { name: 'Start' })).hasAttribute('disabled')).toBe(true)
    expect(screen.getByText(/Sprint A is already active/)).toBeTruthy()
  })

  it('names the object a cancel button cancels, and keeps "Go back" apart from it (M45)', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'One' })]))
    const base = { projectId: 'p', goal: null, startsOn: '2026-11-02', endsOn: '2026-11-13', version: 4, startedAt: null, endedAt: null }
    api.getProjectPlanning.mockResolvedValue({
      canManage: true,
      sprints: [{ ...base, id: 'b', name: 'Sprint B', state: 'PLANNED' }],
      milestones: [{ id: 'm1', projectId: 'p', name: 'Launch', description: null, targetOn: '2026-11-10', state: 'OPEN', reachedAt: null, version: 1 }],
    })
    api.sprintCommand.mockResolvedValue(undefined)
    mountPlanning()
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel sprint' }))
    const dialog = await screen.findByRole('dialog', { name: 'Cancel Sprint' })
    expect(within(dialog).queryByRole('button', { name: 'Cancel' })).toBeNull()
    const action = within(dialog).getByRole('button', { name: 'Cancel sprint' })
    expect(action.className).toContain('btn-danger')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Go back' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Cancel Sprint' })).toBeNull())
    expect(api.sprintCommand).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel sprint' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Cancel Sprint' })).getByRole('button', { name: 'Cancel sprint' }))
    await waitFor(() => expect(api.sprintCommand).toHaveBeenCalledWith('b', 'cancel', 4, expect.any(String)))
    fireEvent.click(screen.getByRole('tab', { name: /Milestone/ }))
    expect(await screen.findByRole('button', { name: 'Cancel milestone' })).toBeTruthy()
  })

  describe('State changes in the Sprint and Milestone lists', () => {
    const sprint = { id: 's1', projectId: 'p', name: 'Sprint 1', goal: null, state: 'ACTIVE', startsOn: '2026-11-02', endsOn: '2026-11-13', version: 2, startedAt: null, endedAt: null }
    const sprintRef = { id: 's1', name: 'Sprint 1', state: 'ACTIVE' as const, inherited: false }
    const milestoneRef = { id: 'm1', name: 'Launch', state: 'OPEN' as const }
    const refusal = (code: string, details: Record<string, unknown> = {}) => Object.assign(new Error(code), { code, details })
    const rowOf = (title: string) => {
      const row = screen.getByText(title).closest('li')
      if (!row) throw new Error(`no row for ${title}`)
      return row as HTMLElement
    }
    async function pick(title: string, state: string) {
      fireEvent.click(within(rowOf(title)).getByRole('button', { name: 'Todo' }))
      fireEvent.click(await screen.findByRole('button', { name: state }))
    }

    beforeEach(() => {
      const tickets = [
        ticket({ id: 'a', key: 'PFI-001', title: 'Parent task', sprint: sprintRef, milestones: [milestoneRef], childSummary: { total: 1, done: 0, canceled: 0 } }),
        ticket({ id: 'b', key: 'PFI-002', title: 'Waiting task', sprint: sprintRef, milestones: [milestoneRef], dependencies: { openBlockers: 1, blockedBy: 1, blocks: 0 } }),
        ticket({ id: 'c', key: 'PFI-003', title: 'Free task', sprint: sprintRef, milestones: [milestoneRef] }),
      ]
      api.getProjectBoard.mockResolvedValue(fixtureBoard(tickets))
      api.getProjectPlanning.mockResolvedValue({
        canManage: true,
        sprints: [sprint],
        milestones: [{ id: 'm1', projectId: 'p', name: 'Launch', description: null, targetOn: null, state: 'OPEN', reachedAt: null, version: 1 }],
      })
      api.getSprintResults.mockResolvedValue({ sprint, baselineCount: null, baselineRecordedAt: null, results: [] })
    })

    it('names the refused Ticket and the reason in the Sprint list, keeps each row\'s message, and clears it on the next change', async () => {
      api.changeTicketStatus.mockImplementation((id: string) => {
        if (id === 'a') return Promise.reject(refusal('unfinished_subtasks'))
        if (id === 'b') return Promise.reject(refusal('dependency_blocked', { canceledBlockers: 0 }))
        return Promise.resolve({})
      })
      mountPlanning()
      await screen.findByText('Parent task')
      await pick('Parent task', 'Done')
      const alert = await screen.findByText(/The state of PFI-001 was not changed\. This task has unfinished subtasks/)
      expect(alert.closest('[role="alert"]')).toBeTruthy()
      await pick('Waiting task', 'Done')
      expect(await screen.findByText(/The state of PFI-002 was not changed\. Unfinished predecessors block/)).toBeTruthy()
      // The first row's message stays while another row is refused.
      expect(screen.getByText(/PFI-001 was not changed/)).toBeTruthy()
      // Another row still works on its own.
      await pick('Free task', 'Done')
      await waitFor(() => expect(api.changeTicketStatus).toHaveBeenCalledWith('c', { expectedRevision: 1, statusId: 's-done' }, expect.any(String)))
      // Once the subtask is finished the same row completes, and its message goes away.
      api.changeTicketStatus.mockResolvedValue({})
      await pick('Parent task', 'Done')
      await waitFor(() => expect(screen.queryByText(/PFI-001 was not changed/)).toBeNull())
      expect(screen.getByText(/PFI-002 was not changed/)).toBeTruthy()
    })

    it('ignores a second pick on a row while its change is on the way', async () => {
      let finish: (value: unknown) => void = () => undefined
      api.changeTicketStatus.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
      mountPlanning()
      await screen.findByText('Parent task')
      await pick('Parent task', 'Done')
      await waitFor(() => expect(api.changeTicketStatus).toHaveBeenCalledTimes(1))
      // The row's State control rests until the answer arrives.
      expect(within(rowOf('Parent task')).queryByRole('button', { name: 'Todo' })).toBeNull()
      finish({})
      await waitFor(() => expect(within(rowOf('Parent task')).getByRole('button', { name: 'Todo' })).toBeTruthy())
    })

    it('explains a refusal in the Milestone list the same way, and a network failure as one to retry', async () => {
      api.changeTicketStatus.mockImplementation((id: string) => {
        if (id === 'b') return Promise.reject(refusal('dependency_blocked', { canceledBlockers: 1 }))
        return Promise.reject(new TypeError('Failed to fetch'))
      })
      mountPlanning()
      fireEvent.click(await screen.findByRole('tab', { name: /Milestone/ }))
      fireEvent.click(await screen.findByRole('button', { name: 'Show tickets' }))
      await screen.findByText('Waiting task')
      await pick('Waiting task', 'Done')
      expect(await screen.findByText(/The state of PFI-002 was not changed\. A canceled predecessor blocks/)).toBeTruthy()
      await pick('Free task', 'Done')
      expect(await screen.findByText(/The state of PFI-003 was not changed\. Could not change the state\. Try again\./)).toBeTruthy()
    })
  })

  it('tells a member that an admin creates Sprints', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'One' })]))
    mountPlanning()
    expect((await screen.findByText(/No Sprints yet/)).textContent).toContain('A project admin can create them')
    expect(screen.queryByLabelText('Sprint name')).toBeNull()
  })

  it('closes a Sprint with one decision: the preview defaults to the next Sprint and sends it', async () => {
    const active = { id: 's1', projectId: 'p', name: 'Sprint 1', goal: null, state: 'ACTIVE', startsOn: '2026-11-02', endsOn: '2026-11-13', version: 2, startedAt: null, endedAt: null }
    const next = { id: 's2', projectId: 'p', name: 'Sprint 2', goal: null, state: 'PLANNED', startsOn: '2026-11-16', endsOn: '2026-11-27', version: 1, startedAt: null, endedAt: null }
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'One' })]))
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [active, next], milestones: [] })
    api.getSprintResults.mockResolvedValue({ sprint: active, baselineCount: 1, baselineRecordedAt: null, results: [] })
    api.getSprintClosePreview.mockResolvedValue({
      sprintId: 's1', sprintVersion: 2,
      done: [{ id: 'd', key: 'PFI-009', title: 'Done thing', hierarchyKind: 'TASK' }], canceled: [],
      unfinished: [{ id: 'u', key: 'PFI-010', title: 'Left over', hierarchyKind: 'TASK' }],
      targets: [{ id: 's2', name: 'Sprint 2', state: 'PLANNED', startsOn: '2026-11-16' }], defaultTargetId: 's2',
    })
    api.sprintCommand.mockResolvedValue({ ...active, state: 'COMPLETED' })
    mountPlanning()
    fireEvent.click(await screen.findByRole('button', { name: 'Complete' }))
    expect(await screen.findByText('1 done · 0 canceled · 1 unfinished')).toBeTruthy()
    expect((screen.getByRole('radio', { name: /Sprint 2/ }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Close Sprint' }))
    await waitFor(() => expect(api.sprintCommand).toHaveBeenCalledWith('s1', 'complete', 2, expect.any(String), 's2', { mode: 'NONE' }))
  })

  it('sends the backlog when the person picks it', async () => {
    const active = { id: 's1', projectId: 'p', name: 'Sprint 1', goal: null, state: 'ACTIVE', startsOn: '2026-11-02', endsOn: '2026-11-13', version: 2, startedAt: null, endedAt: null }
    api.getProjectBoard.mockResolvedValue(fixtureBoard([]))
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [active], milestones: [] })
    api.getSprintResults.mockResolvedValue({ sprint: active, baselineCount: 0, baselineRecordedAt: null, results: [] })
    api.getSprintClosePreview.mockResolvedValue({ sprintId: 's1', sprintVersion: 2, done: [], canceled: [], unfinished: [], targets: [], defaultTargetId: null })
    api.sprintCommand.mockResolvedValue({ ...active, state: 'COMPLETED' })
    mountPlanning()
    fireEvent.click(await screen.findByRole('button', { name: 'Complete' }))
    expect((await screen.findByRole('radio', { name: 'Backlog' }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Close Sprint' }))
    await waitFor(() => expect(api.sprintCommand).toHaveBeenCalledWith('s1', 'complete', 2, expect.any(String), null, { mode: 'NONE' }))
  })

  it('archives the finished work now or at a chosen future time, and refuses a past time', async () => {
    const active = { id: 's1', projectId: 'p', name: 'Sprint 1', goal: null, state: 'ACTIVE', startsOn: '2026-11-02', endsOn: '2026-11-13', version: 2, startedAt: null, endedAt: null, timeZone: 'Asia/Seoul' }
    api.getProjectBoard.mockResolvedValue(fixtureBoard([]))
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [active], milestones: [] })
    api.getSprintResults.mockResolvedValue({ sprint: active, baselineCount: 0, baselineRecordedAt: null, results: [] })
    api.getSprintClosePreview.mockResolvedValue({ sprintId: 's1', sprintVersion: 2, done: [], canceled: [], unfinished: [], targets: [], defaultTargetId: null })
    api.sprintCommand.mockResolvedValue({ ...active, state: 'COMPLETED' })
    mountPlanning()
    fireEvent.click(await screen.findByRole('button', { name: 'Complete' }))
    fireEvent.click(await screen.findByRole('radio', { name: 'Archive at a chosen date and time' }))
    const when = screen.getByLabelText(/Archive time \(Asia\/Seoul\)/) as HTMLInputElement
    // A past time cannot be sent.
    fireEvent.change(when, { target: { value: '2020-01-01T09:00' } })
    expect(await screen.findByText('Pick a time in the future.')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Close Sprint' }) as HTMLButtonElement).disabled).toBe(true)
    // A future wall-clock time of the Sprint's zone is sent as an instant.
    fireEvent.change(when, { target: { value: '2099-03-04T09:30' } })
    fireEvent.click(screen.getByRole('button', { name: 'Close Sprint' }))
    await waitFor(() => expect(api.sprintCommand).toHaveBeenCalledWith('s1', 'complete', 2, expect.any(String), null, { mode: 'AT', at: '2099-03-04T00:30:00Z' }))
  })

  it('does not read the close preview of a Sprint again once it is being completed (PFI-258)', async () => {
    const active = { id: 's1', projectId: 'p', name: 'Sprint 1', goal: null, state: 'ACTIVE', startsOn: '2026-11-02', endsOn: '2026-11-13', version: 2, startedAt: null, endedAt: null }
    api.getProjectBoard.mockResolvedValue(fixtureBoard([]))
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [active], milestones: [] })
    api.getSprintResults.mockResolvedValue({ sprint: active, baselineCount: 0, baselineRecordedAt: null, results: [] })
    api.getSprintClosePreview.mockClear().mockResolvedValue({ sprintId: 's1', sprintVersion: 2, done: [], canceled: [], unfinished: [], targets: [], defaultTargetId: null })
    const view = mountPlanning()
    // The realtime change of the completion arrives while the dialog is still open, before the answer.
    api.sprintCommand.mockImplementation(async () => {
      // A message from the server comes in a later task, after the page has seen the press.
      await new Promise((resolve) => setTimeout(resolve, 0))
      await view.client.invalidateQueries({ queryKey: queryKeys.all.sprintPreview })
      return { ...active, state: 'COMPLETED' }
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Complete' }))
    await screen.findByRole('radio', { name: 'Backlog' })
    fireEvent.click(screen.getByRole('button', { name: 'Close Sprint' }))
    await waitFor(() => expect(screen.queryByRole('radio', { name: 'Backlog' })).toBeNull())
    // The server refuses a preview of a Sprint that is over (409).
    expect(api.getSprintClosePreview).toHaveBeenCalledTimes(1)
  })

  it('tells a reached Milestone to be reopened before it can be canceled and deleted (PFI-258)', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([]))
    api.getProjectPlanning.mockResolvedValue({
      canManage: true,
      sprints: [],
      milestones: [{ id: 'm1', projectId: 'p', name: 'Launch', description: null, targetOn: null, state: 'REACHED', reachedAt: null, version: 2 }],
    })
    mountPlanning()
    fireEvent.click(await screen.findByRole('tab', { name: 'Milestones' }))
    expect(await screen.findByText('Reopen this milestone, then cancel it.')).toBeTruthy()
    expect(screen.queryByText('Cancel this milestone first.')).toBeNull()
  })

  it('sends an immediate archive when that is chosen', async () => {
    const active = { id: 's1', projectId: 'p', name: 'Sprint 1', goal: null, state: 'ACTIVE', startsOn: '2026-11-02', endsOn: '2026-11-13', version: 2, startedAt: null, endedAt: null }
    api.getProjectBoard.mockResolvedValue(fixtureBoard([]))
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [active], milestones: [] })
    api.getSprintResults.mockResolvedValue({ sprint: active, baselineCount: 0, baselineRecordedAt: null, results: [] })
    api.getSprintClosePreview.mockResolvedValue({ sprintId: 's1', sprintVersion: 2, done: [], canceled: [], unfinished: [], targets: [], defaultTargetId: null })
    api.sprintCommand.mockResolvedValue({ ...active, state: 'COMPLETED' })
    mountPlanning()
    fireEvent.click(await screen.findByRole('button', { name: 'Complete' }))
    fireEvent.click(await screen.findByRole('radio', { name: 'Archive now' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close Sprint' }))
    await waitFor(() => expect(api.sprintCommand).toHaveBeenCalledWith('s1', 'complete', 2, expect.any(String), null, { mode: 'IMMEDIATE' }))
  })

  it('shows a scheduled archive on the completed Sprint and lets an admin cancel it', async () => {
    const closed = { id: 's1', projectId: 'p', name: 'Sprint 1', goal: null, state: 'COMPLETED', startsOn: '2026-11-02', endsOn: '2026-11-13', version: 3, startedAt: null, endedAt: '2026-11-13T00:00:00Z', timeZone: 'Asia/Seoul' }
    api.getProjectBoard.mockResolvedValue(fixtureBoard([]))
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [closed], milestones: [] })
    api.getSprintResults.mockResolvedValue({ sprint: closed, baselineCount: 0, baselineRecordedAt: null, results: [] })
    api.getSprintArchiveSchedule.mockResolvedValue({ sprintId: 's1', dueAt: '2099-03-04T00:30:00Z', timeZone: 'Asia/Seoul', state: 'SCHEDULED', version: 4 })
    api.cancelSprintArchive.mockResolvedValue({ sprintId: 's1', dueAt: '2099-03-04T00:30:00Z', timeZone: 'Asia/Seoul', state: 'CANCELED', version: 5 })
    mountPlanning()
    expect(await screen.findByText(/Archives on/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel schedule' }))
    await waitFor(() => expect(api.cancelSprintArchive).toHaveBeenCalledWith('s1', 4))
  })

  it('names the final report of an ended Sprint, and creates a Milestone the way a Sprint is created (PR-12)', async () => {
    const closed = { id: 's1', projectId: 'p', name: 'Sprint 1', goal: null, state: 'COMPLETED', startsOn: '2026-11-02', endsOn: '2026-11-13', version: 3, startedAt: null, endedAt: '2026-11-13T00:00:00Z' }
    const planned = { ...closed, id: 's2', name: 'Sprint 2', state: 'PLANNED', endedAt: null }
    api.getProjectBoard.mockResolvedValue(fixtureBoard([]))
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [closed, planned], milestones: [] })
    mountPlanning()
    expect(await screen.findByRole('button', { name: 'Show report' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Show tickets' })).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: 'Milestones' }))
    expect(screen.queryByRole('textbox', { name: 'Milestone name' })).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: 'Create a Milestone' }))
    const dialog = await screen.findByRole('dialog', { name: 'Create a Milestone' })
    expect(within(dialog).getByRole('textbox', { name: 'Milestone name' })).toBeTruthy()
  })

  it('lists a closed Sprint from its recorded results, not from a filter', async () => {
    const closed = { id: 's1', projectId: 'p', name: 'Sprint 1', goal: null, state: 'COMPLETED', startsOn: '2026-11-02', endsOn: '2026-11-13', version: 3, startedAt: null, endedAt: '2026-11-13T00:00:00Z' }
    api.getProjectBoard.mockResolvedValue(fixtureBoard([]))
    api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [closed], milestones: [] })
    const row = (key: string, title: string, outcome: string, extra: object = {}) => ({ ticket: { id: key, key, title, hierarchyKind: 'TASK' }, outcome, carriedTo: null, carriedFrom: null, needsNextAssignment: false, inBaseline: true, assignedAt: '2026-11-02T00:00:00Z', endedAt: '2026-11-13T00:00:00Z', ...extra })
    api.getSprintResults.mockResolvedValue({
      sprint: closed, baselineCount: 3, baselineRecordedAt: null,
      results: [row('PFI-1', 'Shipped', 'DONE'), row('PFI-2', 'Moved on', 'NOT_DONE', { carriedTo: { id: 's2', name: 'Sprint 2', state: 'PLANNED', startsOn: '2026-11-16' } }), row('PFI-3', 'Hidden after', 'NOT_DONE', { needsNextAssignment: true, inBaseline: false })],
    })
    mountPlanning()
    fireEvent.click(await screen.findByRole('button', { name: 'Show report' }))
    expect(await screen.findByText('Shipped')).toBeTruthy()
    expect(screen.getByText('Not done → Sprint 2')).toBeTruthy()
    expect(screen.getByText('needs next assignment')).toBeTruthy()
    expect(screen.getByText('added after start')).toBeTruthy()
    expect(screen.getByText(/Done 1/)).toBeTruthy()
  })
})

describe('cards outside a State grouping', () => {
  it('name their State when the View groups by assignee, and not when it groups by State', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', title: 'One', statusId: 's-doing' })]))
    mount(`${BOARD_PATH}?d=1&group=ASSIGNEE`)
    const card = (await screen.findByText('One')).closest('article') as HTMLElement
    expect(within(card).getByText('In Progress')).toBeTruthy()
    cleanup()
    mount(BOARD_PATH)
    const plain = (await screen.findByText('One')).closest('article') as HTMLElement
    expect(within(plain).queryByText('In Progress')).toBeNull()
  })
})

describe('move to top', () => {
  const parent = { id: 'p1', key: 'PFI-010', title: 'Parent', hierarchyKind: 'TASK' as const }
  const group = [
    ticket({ id: 'p1', key: 'PFI-010', title: 'Parent', updatedAt: '2026-10-19T10:00:00Z' }),
    ticket({ id: 'a', key: 'PFI-001', title: 'First', hierarchyKind: 'SUBTASK', parentId: 'p1', parent }),
    ticket({ id: 'b', key: 'PFI-002', title: 'Second', hierarchyKind: 'SUBTASK', parentId: 'p1', parent }),
    ticket({ id: 'z', key: 'PFI-020', title: 'Lone card', updatedAt: '2026-10-19T12:00:00Z' }),
  ]

  it('puts a card first in the shared order and shows it on top at once, the group of a parent staying whole', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard(group))
    api.moveTicket.mockImplementation(() => {
      // The server now holds the new order, so the next fetch agrees with the card's new place.
      api.getProjectBoard.mockResolvedValue(fixtureBoard([group[3]!, ...group.slice(0, 3)]))
      return Promise.resolve(ticket({ id: 'z' }))
    })
    mount(BOARD_PATH)
    await screen.findByText('Lone card')
    const order = () => [...document.querySelectorAll('section.board-col[aria-label="Todo"] .ticket-card-title')].map((node) => node.textContent)
    // The shared order, whatever was updated last; the card already first offers no Move to top.
    expect(order()).toEqual(['Parent', 'First', 'Second', 'Lone card'])
    expect(screen.queryByRole('button', { name: 'Move PFI-010 to top' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Move PFI-020 to top' }))
    await waitFor(() => expect(api.moveTicket).toHaveBeenCalledWith('z', { position: 'first' }, expect.any(String)))
    await waitFor(() => expect(order()).toEqual(['Lone card', 'Parent', 'First', 'Second']))
  })

  it('puts a child first among its siblings, and offers nothing for the one already first', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard(group))
    api.moveTicket.mockResolvedValue(ticket({ id: 'b' }))
    mount(BOARD_PATH)
    await screen.findByText('Second')
    expect(screen.queryByRole('button', { name: 'Move PFI-001 to top' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Move PFI-002 to top' }))
    await waitFor(() => expect(api.moveTicket).toHaveBeenCalledWith('b', { beforeId: 'a' }, expect.any(String)))
  })

  it('works from the keyboard with Alt+Home', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard(group))
    api.moveTicket.mockResolvedValue(ticket({ id: 'p1' }))
    mount(BOARD_PATH)
    const open = (await screen.findByText('Lone card', { selector: '.ticket-card-title' })).closest('article')?.querySelector('button')
    if (!open) throw new Error('card button missing')
    fireEvent.keyDown(open, { key: 'Home', altKey: true })
    await waitFor(() => expect(api.moveTicket).toHaveBeenCalledWith('z', { position: 'first' }, expect.any(String)))
  })

  it('is not offered where the View orders by something else, nor to a read-only member', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard(group))
    mount(`${BOARD_PATH}?d=1&sort=TITLE:ASC`)
    await screen.findByText('Lone card')
    expect(screen.queryByRole('button', { name: /to top/ })).toBeNull()
    cleanup()
    api.getProjectBoard.mockResolvedValue(fixtureBoard(group, false))
    mount(BOARD_PATH)
    await screen.findByText('Lone card')
    expect(screen.queryByRole('button', { name: /to top/ })).toBeNull()
  })
})
