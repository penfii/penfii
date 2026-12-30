import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { MirrorCard, Ticket } from '@penfii/contracts'

const api = vi.hoisted(() => ({ addTicketMirror: vi.fn(), getSpace: vi.fn(), getProjectBoard: vi.fn(), listTicketMirrors: vi.fn(), removeTicketMirror: vi.fn(), placeTicketMirror: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { MirrorTicketDialog } from './MirrorTicketDialog'
import { MirrorSection } from './MirrorSection'
import { MirrorCards, useMirrorMoves } from './MirrorCards'
import { MemoryRouter } from 'react-router'
import { renderWithProviders } from '../../test/renderWithProviders'

const ticket = { id: 't1', key: 'AAA-1', title: 'Original', workspaceId: 'w', projectId: 'p1', revisionNo: 3 } as unknown as Ticket
const space = { teams: [], channels: [], dms: [], projects: [{ id: 'p1', name: 'Alpha', teamIds: [] }, { id: 'p2', name: 'Beta', teamIds: [] }] }
const board = (canEdit: boolean) => ({ canEdit, states: [{ id: 's1', isInitial: true }, { id: 's2', isInitial: false }], columns: [{ stateId: 's1', name: 'Todo' }, { stateId: 's2', name: 'Done' }] })

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  for (const fn of Object.values(api)) fn.mockReset()
  api.getSpace.mockResolvedValue(space)
})
afterEach(cleanup)

const dialog = () => within(document.querySelector('dialog')!)

/** The cards of one column with the Board's own placement moves. */
function Cards({ cards }: { cards: MirrorCard[] }) {
  const moves = useMirrorMoves('p2')
  return <MirrorCards cards={cards} columns={[{ id: 's1', name: 'Todo' }, { id: 's2', name: 'Done' }]} moves={moves} slot={null} group={[]} onOpen={() => undefined} />
}

describe('Mirror dialog', () => {
  async function choose() {
    renderWithProviders(<MirrorTicketDialog ticket={ticket} workspaceId="w" sourceStatusName="In Progress" onClose={() => undefined} />)
    await dialog().findByRole('option', { name: 'Beta' })
    fireEvent.change(dialog().getByLabelText('Target project'), { target: { value: 'p2' } })
    await dialog().findByRole('option', { name: 'Done' })
  }

  it('shows the source read-only, offers only other projects, and adds once', async () => {
    api.getProjectBoard.mockResolvedValue(board(true))
    let release: (value: unknown) => void = () => undefined
    api.addTicketMirror.mockReturnValue(new Promise((resolve) => { release = resolve }))
    await choose()
    expect(dialog().queryByRole('option', { name: 'Alpha' })).toBeNull()
    expect(dialog().getByText('In Progress')).toBeTruthy()
    const submit = dialog().getByRole('button', { name: 'Add mirror' })
    fireEvent.click(submit)
    fireEvent.click(submit)
    await waitFor(() => expect(api.addTicketMirror).toHaveBeenCalledTimes(1))
    expect(api.addTicketMirror.mock.calls[0]![1]).toEqual({ projectId: 'p2', statusId: 's1' })
    release({})
  })

  it('refuses a project where the person is no editor, and keeps the input on failure', async () => {
    api.getProjectBoard.mockResolvedValue(board(false))
    await choose()
    expect(await dialog().findByText('You need edit rights in the target project.')).toBeTruthy()
    expect((dialog().getByRole('button', { name: 'Add mirror' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('names the reason and keeps the chosen project when the server refuses', async () => {
    api.getProjectBoard.mockResolvedValue(board(true))
    api.addTicketMirror.mockRejectedValue(new ApiError(409, 'mirror_exists', 'x', {}))
    await choose()
    fireEvent.click(dialog().getByRole('button', { name: 'Add mirror' }))
    expect(await dialog().findByText('It is already mirrored in that project.')).toBeTruthy()
    expect((dialog().getByLabelText('Target project') as HTMLSelectElement).value).toBe('p2')
  })

  it.each([
    [403, 'forbidden', 'You need edit rights in the target project.'],
    [404, 'not_found', 'You need edit rights in the target project.'],
    [409, 'other', 'That did not work. Try again in a moment.'],
    [500, 'internal', 'No answer came back, so we do not know whether it was done. Pressing again unchanged does not do it twice. Check first if you change it or start over.'],
  ])('words a refused mirror (%i %s)', async (status, code, text) => {
    api.getProjectBoard.mockResolvedValue(board(true))
    api.addTicketMirror.mockRejectedValue(new ApiError(status, code, 'x', {}))
    await choose()
    fireEvent.click(dialog().getByRole('button', { name: 'Add mirror' }))
    expect((await dialog().findByRole('alert')).textContent).toBe(text)
  })
})

describe('Mirror section and cards', () => {
  it('removes only the placement after a confirmation', async () => {
    api.listTicketMirrors.mockResolvedValue([{ id: 'm1', project: { id: 'p2', name: 'Beta', prefix: 'BBB' }, status: { id: 's2', name: 'Done', category: 'DONE' }, version: 1, canPlace: true, canRemove: true, sourceArchived: false }])
    api.removeTicketMirror.mockResolvedValue(undefined)
    renderWithProviders(<MemoryRouter><MirrorSection ticketId="t1" workspaceId="w" sourceStatusName="In Progress" /></MemoryRouter>)
    expect(await screen.findByText('Beta · Done')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove mirror' }))
    expect(screen.getByText('Removes only this placement. The ticket stays.')).toBeTruthy()
    expect(api.removeTicketMirror).not.toHaveBeenCalled()
    const group = screen.getByRole('group')
    fireEvent.click(within(group).getByRole('button', { name: 'Remove mirror' }))
    await waitFor(() => expect(api.removeTicketMirror).toHaveBeenCalledWith('t1', 'm1', expect.any(String)))
  })

  it('shows source project and status on a card and places it without touching the ticket', async () => {
    const card = { mirrorId: 'm1', ticket: { id: 't1', key: 'AAA-1', title: 'Original' }, sourceProject: { id: 'p1', name: 'Alpha', prefix: 'AAA' }, sourceStatus: { id: 's9', name: 'In Progress', category: 'IN_PROGRESS' }, placementStatusId: 's1', sortKey: '1024', version: 4, canPlace: true, canRemove: false } as unknown as MirrorCard
    api.placeTicketMirror.mockResolvedValue({})
    renderWithProviders(<Cards cards={[card]} />)
    expect(screen.getByText('Alpha')).toBeTruthy()
    expect(screen.getByText('Source status: In Progress')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Remove mirror' })).toBeNull()
    fireEvent.change(screen.getByLabelText('Move to column on this board'), { target: { value: 's2' } })
    await waitFor(() => expect(api.placeTicketMirror).toHaveBeenCalledWith('t1', 'm1', { statusId: 's2', expectedVersion: 4 }, expect.any(String)))
  })
})
