import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { Ticket } from '@penfii/contracts'

const api = vi.hoisted(() => ({
  copyTicket: vi.fn(),
  getSpace: vi.fn(),
  getProjectWorkflow: vi.fn(),
  getTicketWatchers: vi.fn(),
  addTicketWatcher: vi.fn(),
  removeTicketWatcher: vi.fn(),
  getTicketFieldSettings: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { CopyTicketDialog } from './CopyTicketDialog'
import { TicketWatchers } from './TicketWatchers'
import { useFieldLayout } from './fieldLayout'
import { renderWithProviders } from '../../test/renderWithProviders'
import { MemoryRouter } from 'react-router'

const ticket = { id: 't1', key: 'AAA-1', title: 'Original', workspaceId: 'w', projectId: 'p1' } as unknown as Ticket
const space = { teams: [], channels: [], dms: [], projects: [{ id: 'p1', name: 'Alpha', teamIds: [] }, { id: 'p2', name: 'Beta', teamIds: [] }] }
const created = (excluded: unknown[] = []) => ({ ticket: { id: 't2', key: 'BBB-1', projectId: 'p2' }, excluded, source: { id: 't1', key: 'AAA-1' } })

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  for (const fn of Object.values(api)) fn.mockReset()
  api.getSpace.mockResolvedValue(space)
  api.getProjectWorkflow.mockImplementation(async (projectId: string) => ({ states: projectId === 'p2'
    ? [{ id: 's-todo-2', name: 'Backlog', isInitial: true }, { id: 's-doing-2', name: 'Doing', isInitial: false }]
    : [{ id: 's-todo-1', name: 'Todo', isInitial: true }, { id: 's-doing-1', name: 'In progress', isInitial: false }] }))
})
afterEach(cleanup)

function submitButton() {
  return within(document.querySelector('dialog')!).getByRole('button', { name: 'Copy' })
}

function copyDialog() {
  renderWithProviders(<MemoryRouter><CopyTicketDialog ticket={ticket} workspaceId="w" onClose={() => undefined} /></MemoryRouter>)
}

describe('Copy dialog', () => {
  it('starts with the documented defaults and sends only what was chosen', async () => {
    api.copyTicket.mockResolvedValue(created())
    copyDialog()
    expect(((await screen.findByLabelText('Priority')) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByLabelText('Assignee') as HTMLInputElement).checked).toBe(false)
    expect((screen.getByLabelText('Attachments') as HTMLInputElement).checked).toBe(false)
    await screen.findByRole('option', { name: 'Beta' })
    fireEvent.change(screen.getByLabelText('Target Project'), { target: { value: 'p2' } })
    fireEvent.click(screen.getByLabelText('Attachments'))
    fireEvent.click(submitButton())
    await waitFor(() => expect(api.copyTicket).toHaveBeenCalledTimes(1))
    const [id, body, key] = api.copyTicket.mock.calls[0]!
    expect(id).toBe('t1')
    expect(body.targetProjectId).toBe('p2')
    expect(body.title).toBeUndefined()
    expect(body.include).toMatchObject({ priority: true, ticketType: true, labels: true, assignee: false, attachments: true })
    expect(typeof key).toBe('string')
  })

  it('offers the states of the target workflow, starts on its first one and sends a chosen state (M27)', async () => {
    api.copyTicket.mockResolvedValue(created())
    copyDialog()
    const status = (await screen.findByLabelText('Status')) as HTMLSelectElement
    await screen.findByRole('option', { name: 'In progress' })
    expect([...status.options].map((option) => option.text)).toEqual(['Todo (first state)', 'In progress'])
    expect(status.value).toBe('')
    fireEvent.change(status, { target: { value: 's-doing-1' } })
    // Another target: its own states, and the choice goes back to its first state.
    await screen.findByRole('option', { name: 'Beta' })
    fireEvent.change(screen.getByLabelText('Target Project'), { target: { value: 'p2' } })
    await screen.findByRole('option', { name: 'Doing' })
    expect(status.value).toBe('')
    expect([...status.options].map((option) => option.text)).toEqual(['Backlog (first state)', 'Doing'])
    fireEvent.click(submitButton())
    await waitFor(() => expect(api.copyTicket).toHaveBeenCalledTimes(1))
    expect(api.copyTicket.mock.calls[0]![1].statusId).toBeUndefined()
    fireEvent.change(status, { target: { value: 's-doing-2' } })
    fireEvent.click(submitButton())
    await waitFor(() => expect(api.copyTicket).toHaveBeenCalledTimes(2))
    expect(api.copyTicket.mock.calls[1]![1]).toMatchObject({ targetProjectId: 'p2', statusId: 's-doing-2' })
    // Another state is another copy: a new key.
    expect(api.copyTicket.mock.calls[1]![2]).not.toBe(api.copyTicket.mock.calls[0]![2])
  })

  it('says the workflow refused the chosen state and keeps the choice', async () => {
    api.copyTicket.mockRejectedValueOnce(new ApiError(403, 'transition_not_allowed', 'no'))
    copyDialog()
    const status = (await screen.findByLabelText('Status')) as HTMLSelectElement
    await screen.findByRole('option', { name: 'In progress' })
    fireEvent.change(status, { target: { value: 's-doing-1' } })
    fireEvent.click(submitButton())
    expect((await screen.findByRole('alert')).textContent).toContain('workflow does not let a new Ticket go to this state')
    expect(status.value).toBe('s-doing-1')
  })

  it.each([
    [403, 'forbidden', 'You cannot create Tickets in the target Project.'],
    [404, 'not_found', 'You cannot create Tickets in the target Project.'],
    [409, 'other', 'The copy failed. What you entered is kept; try again.'],
    [500, 'internal', 'No answer came back, so we do not know whether it was done. Pressing again unchanged does not do it twice. Check first if you change it or start over.'],
  ])('words a refused copy (%i %s)', async (status, code, text) => {
    api.copyTicket.mockRejectedValueOnce(new ApiError(status, code, 'x'))
    copyDialog()
    await screen.findByLabelText('Priority')
    fireEvent.click(submitButton())
    expect((await screen.findByRole('alert')).textContent).toBe(text)
  })

  it('does not submit twice while the first copy is running', async () => {
    let finish: (value: unknown) => void = () => undefined
    api.copyTicket.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    copyDialog()
    await screen.findByLabelText('Priority')
    const submit = submitButton()
    fireEvent.click(submit)
    fireEvent.click(submit)
    expect(api.copyTicket).toHaveBeenCalledTimes(1)
    finish(created())
  })

  it('lists what could not be carried and keeps the input after a failure', async () => {
    api.copyTicket.mockRejectedValueOnce(new ApiError(409, 'channel_restricted', 'no'))
    copyDialog()
    const title = (await screen.findByLabelText('Title')) as HTMLInputElement
    fireEvent.change(title, { target: { value: 'Renamed' } })
    fireEvent.click(submitButton())
    expect((await screen.findByRole('alert')).textContent).toContain('private channel')
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Renamed')

    api.copyTicket.mockResolvedValueOnce(created([{ field: 'labels', reason: 'label_unavailable', detail: 'backend' }]))
    fireEvent.click(submitButton())
    expect(await screen.findByText('Not copied')).toBeTruthy()
    expect(screen.getByText(/Labels \(backend\): The target Project has no label of that name\./)).toBeTruthy()
    // The retry of the same input reused the same key; a changed input would have made a new one.
    expect(api.copyTicket.mock.calls[0]![2]).toBe(api.copyTicket.mock.calls[1]![2])
  })
})

describe('Watchers', () => {
  const members = [{ userId: 'u1', displayName: 'Ann' }, { userId: 'u2', displayName: 'Bob' }]
  const view = (canManage: boolean) => {
    api.getTicketWatchers.mockResolvedValue({ ticketId: 't1', watchers: [{ userId: 'u1', displayName: 'Ann', mode: 'AUTO' }], myMode: 'NONE', canManage })
    renderWithProviders(<TicketWatchers ticketId="t1" members={members} />)
  }

  it('lets an editor add someone not yet watching and remove a watcher', async () => {
    view(true)
    expect(await screen.findByText('Ann')).toBeTruthy()
    const pick = screen.getByLabelText('Add a watcher') as HTMLSelectElement
    expect([...pick.options].map((option) => option.text)).toEqual(['Choose a person', 'Bob'])
    api.addTicketWatcher.mockResolvedValue({})
    fireEvent.change(pick, { target: { value: 'u2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(api.addTicketWatcher).toHaveBeenCalledWith('t1', 'u2'))
    api.removeTicketWatcher.mockResolvedValue({})
    fireEvent.click(screen.getByRole('button', { name: 'Remove Ann from watchers' }))
    await waitFor(() => expect(api.removeTicketWatcher).toHaveBeenCalledWith('t1', 'u1'))
  })

  it('shows the generic message when someone cannot be added, whatever the reason', async () => {
    view(true)
    await screen.findByText('Ann')
    api.addTicketWatcher.mockRejectedValue(new ApiError(409, 'watcher_not_addable', 'x'))
    fireEvent.change(screen.getByLabelText('Add a watcher'), { target: { value: 'u2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((await screen.findByRole('alert')).textContent).toBe('This person cannot be added as a watcher.')
  })

  it('offers a reader the list and nothing to change', async () => {
    view(false)
    expect(await screen.findByText('Ann')).toBeTruthy()
    expect(screen.queryByLabelText('Add a watcher')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove Ann from watchers' })).toBeNull()
  })
})

describe('Field layout', () => {
  function Probe() {
    const layout = useFieldLayout('w')
    return <p>{layout.sort([{ key: 'priority' }, { key: 'status' }, { key: 'labels' }, { key: 'estimate' }]).map((row) => row.key).join(',')}</p>
  }

  it('uses the built-in order until the settings are read, then follows them and always keeps the status', async () => {
    api.getTicketFieldSettings.mockResolvedValue({
      version: 1,
      groups: [
        { key: 'basic', fields: [{ key: 'labels', visible: true, locked: false }, { key: 'status', visible: false, locked: true }, { key: 'priority', visible: false, locked: false }] },
        { key: 'planning', fields: [{ key: 'estimate', visible: true, locked: false }] },
      ],
    })
    renderWithProviders(<Probe />)
    expect(screen.getByText('status,priority,labels,estimate')).toBeTruthy()
    expect(await screen.findByText('labels,status,estimate')).toBeTruthy()
  })
})
