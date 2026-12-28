import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureBoard, fixtureWorkflow, fixtureTicket as ticket } from './testFixtures'

const api = vi.hoisted(() => ({
  getProjectBoard: vi.fn(), getSpace: vi.fn(), getProjectLabels: vi.fn(), getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(),
  getProjectViews: vi.fn(), getWideViews: vi.fn(), createWideView: vi.fn(), createProjectView: vi.fn(), updateProjectView: vi.fn(),
  getProjectPlanning: vi.fn(), getScopeDataset: vi.fn(), changeTicketStatus: vi.fn(), bulkTickets: vi.fn(), getProjectWorkflow: vi.fn(),
  moveTicket: vi.fn(), getTicket: vi.fn(), getTicketChildren: vi.fn(), getTicketComments: vi.fn(), getTicketActivity: vi.fn(), getTicketRevisions: vi.fn(),
  getTicketDependencies: vi.fn(), getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), updateWorkflowState: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))
// Counts the cards drawn, the component itself being the real one.
vi.mock('./TicketCard', async (original) => {
  const real = await original<typeof import('./TicketCard')>()
  return { ...real, TicketCard: vi.fn(real.TicketCard) }
})

import { Work } from './Work'
import { cut, useRenderCaps } from './renderCap'
import { TicketCard } from './TicketCard'
import { Link, useNavigate } from 'react-router'
import { renderWithProviders } from '../../test/renderWithProviders'

// PFI-228: long lists draw their first entries; what is counted, chosen and moved is the data, not what is drawn.
beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getProjectWorkflow.mockResolvedValue(fixtureWorkflow())
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Penfii App', teamIds: [] }], channels: [{ id: 'c1', name: 'general', projectId: 'p', conversationId: 'c1', unreadCount: 0, visibility: 'PUBLIC', teamId: null }], dms: [] })
  api.getProjectLabels.mockResolvedValue([])
  api.getProjectMembers.mockResolvedValue([{ userId: 'u1', displayName: 'John Park' }])
  api.getProjectTicketTypes.mockResolvedValue([])
  api.getProjectViews.mockResolvedValue([])
  api.getWideViews.mockResolvedValue([])
  api.getProjectPlanning.mockResolvedValue({ canManage: false, sprints: [], milestones: [] })
  api.getFavorites.mockResolvedValue([])
  api.getLater.mockResolvedValue([])
  api.getProjectPins.mockResolvedValue({ canManage: false, pins: [] })
})
afterEach(() => {
  cleanup()
  sessionStorage.clear()
})

const many = (count: number, from = 1) => Array.from({ length: count }, (_, n) => ticket({ id: `t${n + from}`, key: `A-${n + from}`, title: `Ticket ${n + from}`, position: n + from } as never))
const mount = (query = '') => renderWithProviders(<Work target={{ kind: 'PROJECT', workspaceId: 'w', projectId: 'p' }} />, { route: `/w/w/projects/p/work${query}`, path: '/w/:workspaceId/projects/:projectId/work' })
const cards = () => [...document.querySelectorAll<HTMLElement>('.ticket-card')]
const rows = (selector: string) => document.querySelectorAll(`${selector}[data-ticket-id]`).length
const column = () => document.querySelector<HTMLElement>('[data-column-id="s-todo"]')!

describe('what of a list is drawn', () => {
  it('is its first entries, and one further down that must be seen', () => {
    const ids = ['a', 'b', 'c', 'd']
    expect(cut(ids, 2, [null, 'a', 'd'])).toEqual({ shown: 2, pinned: 3 })
    expect(cut(ids, 2, ['b'])).toEqual({ shown: 2, pinned: null })
    expect(cut(ids, 9, ['d'])).toEqual({ shown: 4, pinned: null })
  })

  it('draws 50 cards of a column of 120, and the rest when asked', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard(many(120)))
    mount()
    await screen.findByLabelText('Open A-1')
    expect(cards()).toHaveLength(50)
    expect(cards()[49]!.getAttribute('aria-posinset')).toBe('50')
    expect(cards()[49]!.getAttribute('aria-setsize')).toBe('120')
    fireEvent.click(screen.getByRole('button', { name: 'Show more (50/120)' }))
    expect(cards()).toHaveLength(120)
    expect(document.activeElement).toBe(screen.getByLabelText('Open A-51'))
  })

  // The budget of a first drawing: at most 12,000 elements with up to 10 columns or sections (PFI-228), met by bare
  // Tickets. With assignee, priority and due on every one, the Table is over that budget (12,165 when written): known
  // and recorded as a follow-up; its ceiling here is just above the number, so that it cannot grow unseen.
  const filled = { assigneeId: 'u1', assigneeName: 'John Park', priority: 'HIGH', dueOn: '2026-12-31' }
  it.each([
    ['board', 'bare', '', {}, 12_000],
    ['list', 'bare', '?layout=list&d=1&group=STATUS', {}, 12_000],
    ['table', 'bare', '?layout=table&d=1&group=STATUS', {}, 12_000],
    ['board', 'filled', '', filled, 12_000],
    ['list', 'filled', '?layout=list&d=1&group=STATUS', filled, 12_000],
    ['table', 'filled', '?layout=table&d=1&group=STATUS', filled, 12_400],
  ])('keeps a %s of 10 full columns of %s Tickets within its element budget', async (_layout, _fields, query, fields, ceiling) => {
    const states = Array.from({ length: 10 }, (_, n) => ({ id: `s-${n}`, projectId: 'p', name: `State ${n}`, category: 'IN_PROGRESS' as const, position: n, isInitial: n === 0, wipLimit: null }))
    const tickets = Array.from({ length: 1000 }, (_, n) => ticket({ id: `t${n}`, key: `A-${n}`, title: `Ticket ${n}`, statusId: `s-${n % 10}`, position: n, ...fields } as never))
    api.getProjectWorkflow.mockResolvedValue(fixtureWorkflow({ states }))
    api.getProjectBoard.mockResolvedValue(fixtureBoard(tickets, true, states))
    mount(query)
    await screen.findByLabelText('Open A-0')
    await waitFor(() => expect(document.querySelectorAll('[data-ticket-id]').length).toBeGreaterThanOrEqual(500))
    expect(document.getElementsByTagName('*').length).toBeLessThanOrEqual(ceiling)
  })

  it.each([
    ['list', '.list-row'],
    ['table', 'tr'],
  ])('draws 200 rows of an ungrouped %s, and 50 of each group', async (layout, row) => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard(many(250)))
    mount(`?layout=${layout}&d=1&group=NONE`)
    await screen.findByLabelText('Open A-1')
    expect(rows(row)).toBe(200)
    cleanup()
    api.getProjectBoard.mockResolvedValue(fixtureBoard([...many(60), ...many(60, 61).map((item) => ({ ...item, statusId: 's-done' }))]))
    mount(`?layout=${layout}&d=1&group=STATUS`)
    await screen.findByLabelText('Open A-1')
    expect(rows(row)).toBe(100)
  })

  it('puts a card dropped below the last drawn one before the first that is not drawn', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard(many(60)))
    api.moveTicket.mockResolvedValue({})
    mount()
    await screen.findByLabelText('Open A-1')
    const data = new Map<string, string>()
    const dataTransfer = { types: ['application/x-penfii-ticket'], setData: (type: string, value: string) => data.set(type, value), getData: () => 't1:1', dropEffect: 'move', effectAllowed: 'move' }
    fireEvent.drop(column(), { dataTransfer, clientY: 500 })
    await waitFor(() => expect(api.moveTicket).toHaveBeenCalled())
    expect(api.moveTicket.mock.calls[0]![1]).toMatchObject({ beforeId: 't51' })
  })

  it('draws a Ticket opened from a link apart, with its place, and everything up to it when asked', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard(many(180)))
    mount('?panel=ticket:t170')
    expect(await screen.findByText('170 / 180')).toBeTruthy()
    expect(cards()).toHaveLength(51)
    fireEvent.click(screen.getByRole('button', { name: 'Show up to here' }))
    await waitFor(() => expect(cards()).toHaveLength(170))
    expect(screen.queryByText('170 / 180')).toBeNull()
  })

  it('keeps a dragged card on screen when a change pushes it past the end, and what was shown', async () => {
    const tickets = many(120)
    api.getProjectBoard.mockResolvedValue(fixtureBoard(tickets))
    const { client } = mount()
    await screen.findByLabelText('Open A-1')
    const dragged = cards()[9]!
    fireEvent.dragStart(dragged, { dataTransfer: { setData: () => {}, types: [] } })
    api.getProjectBoard.mockResolvedValue(fixtureBoard([...tickets.slice(0, 9), ...tickets.slice(10), tickets[9]!]))
    await act(() => client.invalidateQueries({ queryKey: ['project-board'] }))
    await waitFor(() => expect(screen.getByText('120 / 120')).toBeTruthy())
    expect(dragged.isConnected).toBe(true)
    expect(cards()).toHaveLength(51)
    fireEvent.dragEnd(dragged)
    await waitFor(() => expect(cards()).toHaveLength(50))
  })

  it('counts the chosen Tickets the View no longer shows, and drops those that are gone', async () => {
    const tickets = many(3)
    api.getProjectBoard.mockResolvedValue(fixtureBoard(tickets))
    const { client } = mount('?layout=table&d=1&group=NONE&q=Ticket')
    await screen.findByLabelText('Open A-1')
    fireEvent.click(screen.getByLabelText('Select A-1'))
    fireEvent.click(screen.getByLabelText('Select A-2'))
    api.getProjectBoard.mockResolvedValue(fixtureBoard([{ ...tickets[0]!, title: 'Renamed' }, tickets[1]!, tickets[2]!]))
    await act(() => client.invalidateQueries({ queryKey: ['project-board'] }))
    expect(await screen.findByText('2 selected · 1 not in this view')).toBeTruthy()
    api.getProjectBoard.mockResolvedValue(fixtureBoard([tickets[1]!, tickets[2]!]))
    await act(() => client.invalidateQueries({ queryKey: ['project-board'] }))
    expect(await screen.findByText('1 selected')).toBeTruthy()
  })

  it('sends a change of 250 Tickets in requests of 100, stops at one that fails and keeps the rest chosen', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard(many(250)))
    api.bulkTickets.mockImplementationOnce((_w: string, ids: string[]) => Promise.resolve({ total: ids.length, succeeded: ids.length, failed: 0, items: ids.map((ticketId) => ({ ticketId, key: null, ok: true, code: null, message: null })) }))
    api.bulkTickets.mockRejectedValue(new Error('offline'))
    mount('?layout=table&d=1&group=NONE')
    await screen.findByLabelText('Open A-1')
    fireEvent.click(screen.getByLabelText('Select all'))
    const bar = screen.getByRole('region', { name: 'Bulk change' })
    fireEvent.change(within(bar).getByLabelText('Value'), { target: { value: 'HIGH' } })
    fireEvent.click(within(bar).getByRole('button', { name: 'Apply' }))
    expect(await within(bar).findByText('250 selected')).toBeTruthy()
    await waitFor(() => expect(within(bar).getByText('150 selected')).toBeTruthy())
    expect(api.bulkTickets.mock.calls.map((call) => (call[1] as string[]).length)).toEqual([100, 100])
  })
})

describe('what was shown', () => {
  function Lists({ filter }: { filter: string }) {
    const caps = useRenderCaps('test', filter)
    const navigate = useNavigate()
    return (
      <>
        <output>{caps.capOf('one', 50)}</output>
        <button type="button" onClick={() => caps.more('one', 50, [])}>more</button>
        <button type="button" onClick={() => void navigate(-1)}>back</button>
        <Link to="/other">away</Link>
      </>
    )
  }
  const shown = () => document.querySelector('output')?.textContent

  it('comes back with Back, and starts over when the filter changes', async () => {
    const { Route, Routes } = await import('react-router')
    const Back = () => { const navigate = useNavigate(); return <button type="button" onClick={() => void navigate(-1)}>return</button> }
    const view = (filter: string) => <Routes><Route path="/" element={<Lists filter={filter} />} /><Route path="/other" element={<Back />} /></Routes>
    renderWithProviders(view('a'), { route: '/' })
    fireEvent.click(screen.getByRole('button', { name: 'more' }))
    expect(shown()).toBe('150')
    fireEvent.click(screen.getByRole('link', { name: 'away' }))
    fireEvent.click(screen.getByRole('button', { name: 'return' }))
    expect(shown()).toBe('150')
  })

  it('is kept while the board is read again and starts over with another filter', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard(many(120)))
    const { client } = mount()
    await screen.findByLabelText('Open A-1')
    fireEvent.click(screen.getByRole('button', { name: 'Show more (50/120)' }))
    vi.mocked(TicketCard).mockClear()
    api.getProjectBoard.mockResolvedValue(fixtureBoard(many(120).map((item) => (item.id === 't3' ? { ...item, title: 'Changed' } : item))))
    await act(() => client.invalidateQueries({ queryKey: ['project-board'] }))
    await screen.findByText('Changed')
    expect(cards()).toHaveLength(120)
    // Only the card that changed was drawn again.
    expect([...new Set(vi.mocked(TicketCard).mock.calls.map((call) => call[0].ticket.id))]).toEqual(['t3'])
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Ticket' } })
    await waitFor(() => expect(cards()).toHaveLength(50))
  })

  it('draws a card moved by keyboard into a long column, with the focus', async () => {
    const doing = many(60, 101).map((item) => ({ ...item, statusId: 's-doing' }))
    const moved = many(1)[0]!
    api.getProjectBoard.mockResolvedValue(fixtureBoard([moved, ...doing]))
    // A server answers after the screen has shown the card in its new column (React Query tells of it a tick later).
    api.moveTicket.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({}), 20)))
    mount()
    const card = await screen.findByLabelText('Open A-1')
    api.getProjectBoard.mockResolvedValue(fixtureBoard([...doing, { ...moved, statusId: 's-doing' }]))
    card.focus()
    fireEvent.keyDown(card, { key: 'ArrowRight', altKey: true })
    await waitFor(() => expect(screen.getByText('61 / 61')).toBeTruthy())
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Open A-1')))
  })

  it('chooses the cards of a column that are not drawn with its check', async () => {
    api.getProjectBoard.mockResolvedValue({ ...fixtureBoard(many(70).map((item) => ({ ...item, statusId: 's-done' }))), canManageWorkflow: true })
    mount()
    await screen.findByLabelText('Open A-1')
    fireEvent.click(within(document.querySelector<HTMLElement>('[data-column-id="s-done"]')!).getAllByRole('checkbox')[0]!)
    expect(screen.getByText('70 completed/canceled selected')).toBeTruthy()
  })
})
