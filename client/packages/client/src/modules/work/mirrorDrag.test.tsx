import { cleanup, createEvent, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MirrorCard, ProjectBoard } from '@penfii/contracts'
import { fixtureBoard, fixtureTicket as ticket } from './testFixtures'

const api = vi.hoisted(() => ({
  getProjectBoard: vi.fn(), getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), getSpace: vi.fn(), getProjectLabels: vi.fn(),
  getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(), getProjectViews: vi.fn(), getProjectPlanning: vi.fn(),
  placeTicketMirror: vi.fn(), moveTicket: vi.fn(), changeTicketStatus: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { Work } from './Work'
import { MIRROR_DRAG_TYPE } from './MirrorCards'
import { renderWithProviders } from '../../test/renderWithProviders'
import { DESKTOP, setViewport } from '../../test/viewport'

/** A Mirror of the source Ticket `id`, placed in the State `placed` of this Board. */
function mirror(id: string, key: string, placed: string, canPlace = true): MirrorCard {
  return {
    mirrorId: `m-${id}`, ticket: ticket({ id, key, title: `${key} title`, projectId: 'o', statusId: 'o-todo' }), sourceProject: { id: 'o', name: 'Other', prefix: 'OTH' },
    sourceStatus: { id: 'o-todo', name: 'Backlog', category: 'NOT_STARTED' }, placementStatusId: placed, sortKey: '1024', version: 3, canPlace, canRemove: false,
  } as unknown as MirrorCard
}

/** A Board with one real card in Todo and the given Mirrors in their columns. */
function boardWith(mirrors: MirrorCard[]): ProjectBoard {
  const board = fixtureBoard([ticket({ id: 'real', key: 'PFI-001', title: 'A real card' })])
  for (const column of board.columns) {
    column.mirrors = mirrors.filter((card) => card.placementStatusId === column.stateId)
    column.mirrorCount = column.mirrors.length
  }
  return board
}

/** The drag data a browser carries from dragstart to drop. */
function transfer() {
  const data = new Map<string, string>()
  return {
    get types() { return [...data.keys()] },
    setData: (type: string, value: string) => void data.set(type, value),
    getData: (type: string) => data.get(type) ?? '',
    effectAllowed: 'all',
    dropEffect: 'none',
  }
}

/** Gives the Mirror slots of a column stacked boxes, 40px high from `top`, in the order they are drawn. */
function stack(column: HTMLElement, top: number) {
  column.querySelectorAll<HTMLElement>('[data-mirror-ticket-id]').forEach((slot, index) => {
    slot.getBoundingClientRect = () => ({ top: top + index * 50, height: 40, bottom: top + index * 50 + 40, left: 0, right: 200, width: 200, x: 0, y: top + index * 50, toJSON: () => ({}) })
  })
}

/** jsdom has no DragEvent, so the pointer's height is set on the event by hand. */
function fire(type: 'dragStart' | 'dragEnter' | 'dragOver' | 'drop' | 'dragEnd', target: HTMLElement, dataTransfer: ReturnType<typeof transfer>, clientY = 0) {
  const event = createEvent[type](target, { dataTransfer })
  Object.defineProperty(event, 'clientY', { value: clientY })
  fireEvent(target, event)
}

function drag(card: HTMLElement, column: HTMLElement, clientY = 1000) {
  const dataTransfer = transfer()
  fire('dragStart', card, dataTransfer)
  fire('dragEnter', column, dataTransfer, clientY)
  fire('dragOver', column, dataTransfer, clientY)
  fire('drop', column, dataTransfer, clientY)
  fire('dragEnd', card, dataTransfer)
  return dataTransfer
}

async function show(board: ProjectBoard) {
  api.getProjectBoard.mockResolvedValue(board)
  renderWithProviders(<Work target={{ kind: 'PROJECT', workspaceId: 'w', projectId: 'p' }} />, { route: '/w/w/projects/p/work?layout=board', path: '/w/:workspaceId/projects/:projectId/work' })
  await screen.findAllByRole('article', { name: /\(Mirror\)/ })
}

const card = (key: string) => screen.getByRole('article', { name: `${key} (Mirror)` })
const column = (name: string) => screen.getByRole('region', { name })

beforeEach(() => {
  setViewport(DESKTOP)
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Penfii App', teamIds: [] }], channels: [], dms: [] })
  for (const name of ['getProjectLabels', 'getProjectMembers', 'getProjectTicketTypes', 'getProjectViews', 'getFavorites', 'getLater']) api[name as 'getProjectLabels']!.mockResolvedValue([])
  api.getProjectPins.mockResolvedValue({ canManage: true, pins: [] })
  api.getProjectPlanning.mockResolvedValue({ canManage: false, sprints: [], milestones: [] })
  api.placeTicketMirror.mockResolvedValue({})
})
afterEach(cleanup)

describe('dragging a Mirror card (PFI-058)', () => {
  it('places it in another column after the Mirrors there, and never moves a Ticket', async () => {
    await show(boardWith([mirror('x', 'OTH-1', 's-todo'), mirror('y', 'OTH-2', 's-doing')]))
    const dataTransfer = drag(card('OTH-1'), column('In Progress'))
    expect(dataTransfer.types).toEqual([MIRROR_DRAG_TYPE])
    await waitFor(() => expect(api.placeTicketMirror).toHaveBeenCalledWith('x', 'm-x', { statusId: 's-doing', placement: { afterId: 'y' }, expectedVersion: 3 }, expect.any(String)))
    expect(api.moveTicket).not.toHaveBeenCalled()
    expect(api.changeTicketStatus).not.toHaveBeenCalled()
  })

  it('goes into an empty column', async () => {
    await show(boardWith([mirror('x', 'OTH-1', 's-todo')]))
    drag(card('OTH-1'), column('Done'))
    await waitFor(() => expect(api.placeTicketMirror).toHaveBeenCalledWith('x', 'm-x', { statusId: 's-done', placement: { position: 'last' }, expectedVersion: 3 }, expect.any(String)))
  })

  it('reorders it among the Mirror cards of its own column, by where it is dropped', async () => {
    await show(boardWith([mirror('x', 'OTH-1', 's-todo'), mirror('y', 'OTH-2', 's-todo'), mirror('z', 'OTH-3', 's-todo')]))
    const todo = column('Todo')
    stack(todo, 100)
    // Over the top half of the first Mirror (100..140): before it. No column change is sent.
    drag(card('OTH-3'), todo, 105)
    await waitFor(() => expect(api.placeTicketMirror).toHaveBeenCalledWith('z', 'm-z', { placement: { beforeId: 'x' }, expectedVersion: 3 }, expect.any(String)))
    expect(api.moveTicket).not.toHaveBeenCalled()
  })

  it('sends nothing when dropped where it already is', async () => {
    await show(boardWith([mirror('x', 'OTH-1', 's-todo'), mirror('y', 'OTH-2', 's-todo')]))
    const todo = column('Todo')
    stack(todo, 100)
    drag(card('OTH-1'), todo, 105)
    drag(card('OTH-2'), todo, 1000)
    expect(api.placeTicketMirror).not.toHaveBeenCalled()
  })

  it('cannot be dragged by someone who may not place it', async () => {
    await show(boardWith([mirror('x', 'OTH-1', 's-todo', false)]))
    expect(card('OTH-1').getAttribute('draggable')).toBe('false')
    drag(card('OTH-1'), column('Done'))
    expect(api.placeTicketMirror).not.toHaveBeenCalled()
  })

  it('moves from the keyboard: Alt+↓ a place down, Alt+→ the next column', async () => {
    await show(boardWith([mirror('x', 'OTH-1', 's-todo'), mirror('y', 'OTH-2', 's-todo')]))
    const open = within(card('OTH-1')).getByRole('button', { name: /OTH-1/ })
    fireEvent.keyDown(open, { key: 'ArrowDown', altKey: true })
    await waitFor(() => expect(api.placeTicketMirror).toHaveBeenCalledWith('x', 'm-x', { placement: { afterId: 'y' }, expectedVersion: 3 }, expect.any(String)))
    await waitFor(() => expect(card('OTH-1').getAttribute('aria-busy')).toBe('false'))
    fireEvent.keyDown(within(card('OTH-1')).getByRole('button', { name: /OTH-1/ }), { key: 'ArrowRight', altKey: true })
    await waitFor(() => expect(api.placeTicketMirror).toHaveBeenLastCalledWith('x', 'm-x', { statusId: 's-doing', expectedVersion: 3 }, expect.any(String)))
    expect(api.moveTicket).not.toHaveBeenCalled()
  })
})

describe('Mirror rows in the List (PFI-058)', () => {
  async function list(board: ProjectBoard, layout: 'table' | 'list') {
    api.getProjectBoard.mockResolvedValue(board)
    renderWithProviders(<Work target={{ kind: 'PROJECT', workspaceId: 'w', projectId: 'p' }} />, { route: `/w/w/projects/p/work?layout=${layout}`, path: '/w/:workspaceId/projects/:projectId/work' })
    return screen.findByRole('region', { name: 'Mirrors on this board' })
  }

  it.each(['table', 'list'] as const)('shows each Mirror with its badge, source project, source status and column apart, outside the counted rows (%s)', async (layout) => {
    const rows = await list(boardWith([mirror('x', 'OTH-1', 's-doing')]), layout)
    const row = within(rows).getByRole('article', { name: 'OTH-1 (Mirror)' })
    expect(within(row).getByText('Mirror')).toBeTruthy()
    expect(within(row).getByText('Other')).toBeTruthy()
    expect(within(row).getByText('Source status: Backlog')).toBeTruthy()
    expect(within(row).getByText('Column here: In Progress')).toBeTruthy()
    // The real card is a row of the List; the Mirror is not one of them and offers no check or state change.
    expect(screen.getByText('A real card')).toBeTruthy()
    expect(within(rows).queryByRole('checkbox')).toBeNull()
    expect(within(rows).queryByRole('combobox')).toBeNull()
    expect(within(rows).queryByText('A real card')).toBeNull()
  })

  it('shows nothing when the server lists no Mirror the viewer may read', async () => {
    api.getProjectBoard.mockResolvedValue(boardWith([]))
    renderWithProviders(<Work target={{ kind: 'PROJECT', workspaceId: 'w', projectId: 'p' }} />, { route: '/w/w/projects/p/work?layout=table', path: '/w/:workspaceId/projects/:projectId/work' })
    await screen.findByText('A real card')
    expect(screen.queryByRole('region', { name: 'Mirrors on this board' })).toBeNull()
  })

  it('does not say the Project is empty when it holds only Mirrors', async () => {
    const board = boardWith([mirror('x', 'OTH-1', 's-todo')])
    board.columns[0]!.tickets = []
    board.columns[0]!.ticketCount = 0
    await list(board, 'table')
    expect(screen.queryByText(/No tickets yet/)).toBeNull()
  })
})
