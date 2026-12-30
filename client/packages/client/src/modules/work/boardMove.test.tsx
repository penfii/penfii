import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import { boardHeld, refreshTicketChanges } from './refresh'
import { flushChanges, handleProjectFrame, newSyncState } from './projectSync'
import { QueryObserver } from '@tanstack/react-query'
import { createQueryClient } from '../../data/queryClient'
import { fixtureBoard, fixtureWorkflow, fixtureTicket as ticket } from './testFixtures'

const api = vi.hoisted(() => ({
  getProjectBoard: vi.fn(), getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), getSpace: vi.fn(), getProjectLabels: vi.fn(),
  getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(), moveTicket: vi.fn(), getProjectViews: vi.fn(), getProjectPlanning: vi.fn(),
  assignSprint: vi.fn(), getProjectWorkflow: vi.fn(), getProjectBoardCards: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { Work } from './Work'
import { renderWithProviders } from '../../test/renderWithProviders'
import { DESKTOP, setViewport } from '../../test/viewport'

const tickets = [ticket({ id: 'a', key: 'PFI-001', title: 'API login', statusId: 's-todo' })]

function mount(client?: ReturnType<typeof createQueryClient>) {
  return renderWithProviders(<Work target={{ kind: 'PROJECT', workspaceId: 'w', projectId: 'p' }} />, {
    client,
    route: '/w/w/projects/p/work?layout=board',
    path: '/w/:workspaceId/projects/:projectId/work',
  })
}
const column = (name: string) => screen.getByRole('region', { name })
const inColumn = (name: string) => within(column(name)).queryByText('API login') !== null

/** Moves the card with the keyboard: Alt+→ is "next State". */
async function moveRight() {
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Open PFI-001' }), { key: 'ArrowRight', altKey: true })
}

beforeEach(() => {
  setViewport(DESKTOP)
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Penfii App', teamIds: [] }], channels: [], dms: [] })
  api.getProjectLabels.mockResolvedValue([])
  api.getProjectMembers.mockResolvedValue([])
  api.getProjectTicketTypes.mockResolvedValue([])
  api.getProjectViews.mockResolvedValue([])
  api.getFavorites.mockResolvedValue([])
  api.getLater.mockResolvedValue([])
  api.getProjectPins.mockResolvedValue({ canManage: true, pins: [] })
  api.getProjectPlanning.mockResolvedValue({ canManage: false, sprints: [], milestones: [] })
  api.getProjectBoard.mockImplementation(() => Promise.resolve(fixtureBoard(tickets)))
  api.getProjectWorkflow.mockResolvedValue(fixtureWorkflow())
})
afterEach(cleanup)

describe('moving a card on the Board', () => {
  for (const why of ['a resync read is on its way', 'the tab has just been seen again'] as const) {
    it(`reads the whole Board after a move made while ${why}, so a teammate's change is not lost (PFI-325)`, async () => {
      const a = ticket({ id: 'a', key: 'PFI-001', title: 'API login', statusId: 's-todo' })
      const b = ticket({ id: 'b', key: 'PFI-002', title: 'old title', statusId: 's-done' })
      const moved = { ...a, statusId: 's-doing', revisionNo: 2 }
      const renamed = { ...b, title: 'new title', revisionNo: 2 }
      let now = [a, b]
      api.getProjectBoard.mockImplementation(() => Promise.resolve(fixtureBoard(now)))
      api.getProjectBoardCards.mockImplementation((_project: string, ids: string[]) => Promise.resolve({ projectId: 'p', workflowVersion: 1, cards: now.filter((item) => ids.includes(item.id)).map((item) => ({ id: item.id, ticket: item, afterId: null })) }))
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
      const { client } = mount(createQueryClient())
      await screen.findByText('old title')
      const state = { ...newSyncState(), lastSeq: 5, connectedBefore: true }
      if (why === 'the tab has just been seen again') visibility.mockReturnValue('hidden')
      now = [a, renamed]
      // The read that brings the teammate's change has not answered when the card is moved.
      let answerSlow: () => void = () => undefined
      api.getProjectBoard.mockImplementationOnce(() => {
        const asked = fixtureBoard(now)
        return new Promise((resolve) => { answerSlow = () => resolve(asked) })
      })
      const before = api.getProjectBoard.mock.calls.length
      await act(async () => { handleProjectFrame(client, 'p', state, { type: 'project.resync_required', projectId: 'p', changeSeq: 6 }) })
      if (why === 'the tab has just been seen again') {
        visibility.mockReturnValue('visible')
        await act(async () => { document.dispatchEvent(new Event('visibilitychange', { bubbles: true })) })
      }
      await waitFor(() => expect(api.getProjectBoard).toHaveBeenCalledTimes(before + 1))
      api.moveTicket.mockImplementation(() => {
        now = [moved, renamed]
        return Promise.resolve(moved)
      })
      await moveRight()
      await waitFor(() => expect(api.moveTicket).toHaveBeenCalled())
      await act(async () => { answerSlow() })
      expect(await screen.findByText('new title')).toBeTruthy()
      expect(inColumn('In Progress')).toBe(true)
      visibility.mockRestore()
    })
  }

  it('steps a top-level card down past the next one, as it is shown, and shows the order the server keeps (SI, fix1)', async () => {
    const three = [ticket({ id: 'a', key: 'PFI-001', title: 'One' }), ticket({ id: 'b', key: 'PFI-002', title: 'Two', updatedAt: '2026-10-20T00:00:00Z' }), ticket({ id: 'c', key: 'PFI-003', title: 'Three' })]
    let order = three
    api.getProjectBoard.mockImplementation(() => Promise.resolve(fixtureBoard(order)))
    api.moveTicket.mockImplementation(() => {
      order = [three[0]!, three[2]!, three[1]!]
      return Promise.resolve({ revisionNo: 2 })
    })
    mount()
    const todo = await screen.findByRole('region', { name: 'Todo' })
    // The column is the shared order of GET /board, whatever was updated last.
    await waitFor(() => expect(within(todo).getAllByRole('button', { name: /^Open PFI-/ }).map((card) => card.getAttribute('aria-label'))).toEqual(['Open PFI-001', 'Open PFI-002', 'Open PFI-003']))
    fireEvent.keyDown(within(todo).getByRole('button', { name: 'Open PFI-002' }), { key: 'ArrowDown', altKey: true })
    await waitFor(() => expect(api.moveTicket).toHaveBeenCalledWith('b', { afterId: 'c' }, expect.any(String)))
    await waitFor(() => expect(api.getProjectBoard.mock.calls.length).toBeGreaterThan(1))
    await waitFor(() => expect(within(todo).getAllByRole('button', { name: /^Open PFI-/ }).map((card) => card.getAttribute('aria-label'))).toEqual(['Open PFI-001', 'Open PFI-003', 'Open PFI-002']))
  })

  it('does not move a card to a State the strict Workflow does not lead to, and says why (PR-16, M43)', async () => {
    api.getProjectWorkflow.mockResolvedValue(fixtureWorkflow({ mode: 'CONTROLLED', transitions: [{ id: 't1', name: 'Finish', fromStatusId: 's-todo', toStatusId: 's-done', typeIds: null, hierarchyKinds: null, rules: [] }] }))
    const { client } = mount()
    await screen.findByText('API login')
    await waitFor(() => expect(client.getQueryData(['project-workflow', 'p'])).toBeTruthy())
    await moveRight()
    expect((await screen.findByRole('alert')).textContent).toContain('No transition leads here from Todo')
    expect(inColumn('Todo')).toBe(true)
    expect(api.moveTicket).not.toHaveBeenCalled()
  })

  it('shows the card in its new column at once and keeps it there when a read that started earlier comes back', async () => {
    let answer: (value: unknown) => void = () => undefined
    api.moveTicket.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    const { client } = mount()
    await screen.findByText('API login')
    expect(inColumn('Todo')).toBe(true)
    await moveRight()
    await waitFor(() => expect(inColumn('In Progress')).toBe(true))
    // A read of the Board is asked for while the server has not answered; it answers with the old place.
    await act(async () => {
      await refreshTicketChanges(client, 'p', [{ ticketId: 'other', kind: 'ticket.updated' }])
    })
    expect(inColumn('In Progress')).toBe(true)
    expect(api.getProjectBoard).toHaveBeenCalledTimes(1)
    // The server answers: the card stays, and the Board is read once, now.
    api.getProjectBoard.mockImplementation(() => Promise.resolve(fixtureBoard([{ ...tickets[0]!, statusId: 's-doing', revisionNo: 2 }])))
    await act(async () => answer({ ...tickets[0], statusId: 's-doing', revisionNo: 2 }))
    await waitFor(() => expect(api.getProjectBoard).toHaveBeenCalledTimes(2))
    expect(inColumn('In Progress')).toBe(true)
  })

  it('puts the card back and says why when the server refuses the move', async () => {
    api.moveTicket.mockRejectedValue(new ApiError(403, 'forbidden', 'no'))
    mount()
    await screen.findByText('API login')
    await moveRight()
    await waitFor(() => expect(api.moveTicket).toHaveBeenCalled())
    await waitFor(() => expect(inColumn('Todo')).toBe(true))
    expect(inColumn('In Progress')).toBe(false)
  })

  it('does not say that a move failed when its answer was lost, and shows where the server has the card', async () => {
    api.moveTicket.mockImplementation(() => {
      // It arrived: only the answer did not.
      api.getProjectBoard.mockImplementation(() => Promise.resolve(fixtureBoard([{ ...tickets[0]!, statusId: 's-doing', revisionNo: 2 }])))
      return Promise.reject(new TypeError('Failed to fetch'))
    })
    mount()
    await screen.findByText('API login')
    await moveRight()
    expect(await screen.findByText(/we do not know whether it was done/)).toBeTruthy()
    await waitFor(() => expect(inColumn('In Progress')).toBe(true))
    expect(inColumn('Todo')).toBe(false)
  })

  it('puts the card back when the browser is offline, without needing the Board to be read again', async () => {
    api.moveTicket.mockRejectedValue(new ApiError(0, 'offline', 'You are offline'))
    mount()
    await screen.findByText('API login')
    // Reads are paused while offline: the Board never comes back.
    api.getProjectBoard.mockImplementation(() => new Promise(() => undefined))
    await moveRight()
    await waitFor(() => expect(inColumn('Todo')).toBe(true))
    expect(inColumn('In Progress')).toBe(false)
  })

  it('shows the server\'s own picture once the move has worked', async () => {
    api.moveTicket.mockResolvedValue({ ...tickets[0], statusId: 's-doing', revisionNo: 2 })
    api.getProjectBoard.mockImplementationOnce(() => Promise.resolve(fixtureBoard(tickets)))
    mount()
    await screen.findByText('API login')
    api.getProjectBoard.mockImplementation(() => Promise.resolve(fixtureBoard([{ ...tickets[0]!, statusId: 's-doing', revisionNo: 2 }])))
    await moveRight()
    await waitFor(() => expect(api.moveTicket).toHaveBeenCalled())
    await waitFor(() => expect(api.getProjectBoard.mock.calls.length).toBeGreaterThan(1))
    expect(inColumn('In Progress')).toBe(true)
  })

  it('asks for what the transition needs, keeps the card in its column meanwhile, sends it, and puts the card back on Cancel', async () => {
    api.moveTicket
      .mockRejectedValueOnce(new ApiError(422, 'transition_input_required', 'needs input', { missing: [{ field: 'priority', rule: 'INPUT' }], reasonRequired: false, commentRequired: false }))
      .mockResolvedValueOnce({ ...tickets[0], statusId: 's-doing', revisionNo: 2 })
    mount()
    await screen.findByText('API login')
    await moveRight()
    const priority = await screen.findByLabelText('Priority')
    expect(inColumn('In Progress')).toBe(true)
    api.getProjectBoard.mockImplementation(() => Promise.resolve(fixtureBoard([{ ...tickets[0]!, statusId: 's-doing', revisionNo: 2 }])))
    fireEvent.change(priority, { target: { value: 'HIGH' } })
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    await waitFor(() => expect(api.moveTicket).toHaveBeenCalledTimes(2))
    expect(api.moveTicket.mock.calls[1]![1]).toMatchObject({ statusId: 's-doing', inputs: { priority: 'HIGH' } })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(inColumn('In Progress')).toBe(true)

    api.moveTicket.mockReset()
    api.moveTicket.mockRejectedValueOnce(new ApiError(422, 'transition_input_required', 'needs input', { missing: [{ field: 'priority', rule: 'INPUT' }] }))
    await moveRight()
    await screen.findByLabelText('Priority')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(inColumn('In Progress')).toBe(true))
    expect(api.moveTicket).toHaveBeenCalledTimes(1)
  })
})

describe('a move still asking when the Board leaves the screen (PFI-241)', () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
  async function asking() {
    api.moveTicket.mockRejectedValueOnce(new ApiError(422, 'transition_input_required', 'needs input', { missing: [{ field: 'priority', rule: 'INPUT' }] }))
    const client = createQueryClient()
    const view = mount(client)
    await screen.findByText('API login')
    await moveRight()
    await screen.findByRole('dialog')
    expect(boardHeld('p')).toBe(true)
    return { client, view }
  }

  it('lets the Board go, so a change in the Project reads it again', async () => {
    const { client, view } = await asking()
    view.unmount()
    await waitFor(() => expect(boardHeld('p')).toBe(false))
    const stop = new QueryObserver(client, { queryKey: ['project-board', 'p'], queryFn: () => api.getProjectBoard('p'), staleTime: Infinity }).subscribe(() => undefined)
    // Any read of the Board that leaving it or looking at it again started is over: the next one is the change's.
    await waitFor(() => expect(client.isFetching()).toBe(0))
    api.getProjectBoard.mockClear()
    const state = newSyncState()
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', seq: 1, ticketId: 'a' })
    // The batch is read now, not by its timer, which could outlive the test.
    flushChanges(client, 'p', state)
    await waitFor(() => expect(api.getProjectBoard).toHaveBeenCalled())
    stop()
  })

  it('lets the Board go when it was left before the server asked for anything', async () => {
    let refuse: (error: unknown) => void = () => undefined
    api.moveTicket.mockReturnValue(new Promise((_, reject) => { refuse = reject }))
    const view = mount(createQueryClient())
    await screen.findByText('API login')
    await moveRight()
    await waitFor(() => expect(api.moveTicket).toHaveBeenCalled())
    view.unmount()
    refuse(new ApiError(422, 'transition_input_required', 'needs input', { missing: [{ field: 'priority', rule: 'INPUT' }] }))
    await waitFor(() => expect(boardHeld('p')).toBe(false))
  })

  it('rolls back into nothing when the Board may no longer be read: the old Board is not put back', async () => {
    const { client } = await asking()
    // Refused once; whatever is asked after that is not answered, so that a second refusal cannot hide what the rollback wrote.
    api.getProjectBoard.mockReturnValue(new Promise(() => undefined)).mockRejectedValueOnce(new ApiError(403, 'forbidden', 'x'))
    await act(async () => { await client.invalidateQueries({ queryKey: ['project-board', 'p'] }); await tick() })
    // The rollback has run once the move lets the Board go.
    await waitFor(() => expect(boardHeld('p')).toBe(false))
    expect(client.getQueryData(['project-board', 'p'])).toBeUndefined()
    expect(screen.queryByText('API login')).toBeNull()
  })
})
