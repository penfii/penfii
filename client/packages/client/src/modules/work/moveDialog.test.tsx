import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { ApiError } from '@penfii/api-client'
import type { Ticket } from '@penfii/contracts'

const api = vi.hoisted(() => ({ moveTicketToProject: vi.fn(), getSpace: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { MoveTicketDialog } from './MoveTicketDialog'
import { NoticeHost, dismissNotice } from '../../design/notices'
import { renderWithProviders } from '../../test/renderWithProviders'
import { MemoryRouter } from 'react-router'

const ticket = { id: 't1', key: 'AAA-1', title: 'Original', workspaceId: 'w', projectId: 'p1', revisionNo: 3 } as unknown as Ticket
const space = { teams: [], channels: [], dms: [], projects: [{ id: 'p1', name: 'Alpha', teamIds: [] }, { id: 'p2', name: 'Beta', teamIds: [] }] }
const plan = (extra: object = {}) => ({ dryRun: true, sourceProjectId: 'p1', targetProjectId: 'p2', tickets: [{ id: 't1', oldKey: 'AAA-1', newKey: '', title: 'Original' }], needs: [], loss: [], notes: [], ticket: null, ...extra })

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  for (const fn of Object.values(api)) fn.mockReset()
  api.getSpace.mockResolvedValue(space)
})
afterEach(cleanup)

const render = (shown: Ticket = ticket, extra: ReactNode = null) => renderWithProviders(<MemoryRouter><MoveTicketDialog ticket={shown} workspaceId="w" onClose={() => undefined} />{extra}</MemoryRouter>)
/** Opens the dialog and chooses the target, as a person must: nothing is chosen for them. */
const open = async (shown: Ticket = ticket, extra: ReactNode = null) => {
  render(shown, extra)
  const target = await screen.findByRole<HTMLSelectElement>('combobox', { name: /target project/i })
  await screen.findByRole('option', { name: 'Beta' })
  fireEvent.change(target, { target: { value: 'p2' } })
}
const submit = () => within(document.querySelector('dialog')!).getByRole('button', { name: 'Move' })

describe('Move dialog', () => {
  it('starts on "Choose": no project is chosen for the person, nothing is previewed and Move stays off until one is', async () => {
    api.moveTicketToProject.mockResolvedValue(plan())
    render()
    const target = await screen.findByRole<HTMLSelectElement>('combobox', { name: /target project/i })
    await screen.findByRole('option', { name: 'Beta' })
    expect(target.value).toBe('')
    expect((submit() as HTMLButtonElement).disabled).toBe(true)
    expect(api.moveTicketToProject).not.toHaveBeenCalled()
    fireEvent.change(target, { target: { value: 'p2' } })
    await waitFor(() => expect(api.moveTicketToProject).toHaveBeenCalledWith('t1', expect.objectContaining({ targetProjectId: 'p2', dryRun: true }), expect.anything()))
    await waitFor(() => expect((submit() as HTMLButtonElement).disabled).toBe(false))
  })

  it('previews first, asks for each choice and the loss, then moves once', async () => {
    api.moveTicketToProject.mockImplementation((_id: string, body: { dryRun?: boolean }) =>
      Promise.resolve(body.dryRun
        ? plan({ needs: [{ kind: 'type', sourceId: 'ty1', name: 'Bug', options: [{ id: null, name: '' }, { id: 'ty2', name: 'Defect' }], suggested: null }], loss: [{ kind: 'sprint', ticketKey: 'AAA-1', name: 'S1' }] })
        : plan({ dryRun: false, ticket: { id: 't1', key: 'BBB-7' } })))
    await open()
    await screen.findByText('Links that are dropped by the move')
    expect((submit() as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Type "Bug" in the target'), { target: { value: 'ty2' } })
    fireEvent.click(screen.getByLabelText('I understand these links are dropped.'))
    await waitFor(() => expect((submit() as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(submit())
    await waitFor(() => expect(api.moveTicketToProject).toHaveBeenCalledTimes(2))
    const [, body] = api.moveTicketToProject.mock.calls[1]!
    expect(body).toMatchObject({ targetProjectId: 'p2', expectedRevision: 3, typeMap: { ty1: 'ty2' }, acknowledgeLoss: true })
    expect(body.dryRun).toBeUndefined()
  })

  it.each([
    [403, 'forbidden', 'You need edit rights in both projects.'],
    [404, 'not_found', 'You need edit rights in both projects.'],
    [409, 'version_conflict', 'The ticket changed. Open it again.'],
    [500, 'internal', 'Could not move. Try again.'],
  ])('words a refused preview (%i %s)', async (status, code, text) => {
    api.moveTicketToProject.mockRejectedValue(new ApiError(status, code, 'x', {}))
    await open()
    expect((await screen.findByRole('alert')).textContent).toBe(text)
  })

  it('asks how to treat the hierarchy when the server requires it', async () => {
    api.moveTicketToProject.mockImplementation((_id: string, body: { hierarchyMode?: string }) =>
      body.hierarchyMode ? Promise.resolve(plan()) : Promise.reject(new ApiError(422, 'hierarchy_split_requires_confirmation', 'x', {})))
    await open()
    const detach = await screen.findByLabelText('Move only this ticket and leave its sub-tickets')
    expect((submit() as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(detach)
    await waitFor(() => expect((submit() as HTMLButtonElement).disabled).toBe(false))
    expect(api.moveTicketToProject.mock.calls.at(-1)![1].hierarchyMode).toBe('DETACH')
    // The choice stays on screen, so it can be changed.
    expect((screen.getByLabelText('Move only this ticket and leave its sub-tickets') as HTMLInputElement).checked).toBe(true)
    expect(screen.getByLabelText('Move with its sub-tickets')).toBeTruthy()
  })

  it('asks nothing about the hierarchy when only one answer is possible: a child leaves its parent (PR-18)', async () => {
    api.moveTicketToProject.mockImplementation((_id: string, body: { hierarchyMode?: string }) =>
      body.hierarchyMode ? Promise.resolve(plan()) : Promise.reject(new ApiError(422, 'hierarchy_split_requires_confirmation', 'x', {})))
    const child = { ...ticket, parentId: 'e1', parent: { id: 'e1', key: 'AAA-0', title: 'Epic' }, childSummary: { total: 0, done: 0 } } as unknown as Ticket
    await open(child)
    expect(await screen.findByText('It leaves its parent AAA-0.')).toBeTruthy()
    expect(screen.queryByRole('radio')).toBeNull()
    await waitFor(() => expect((submit() as HTMLButtonElement).disabled).toBe(false))
    expect(api.moveTicketToProject.mock.calls.at(-1)![1].hierarchyMode).toBe('DETACH')
  })

  it('drops labels the target does not have in one line, and asks only where the target has labels to choose (PR-18)', async () => {
    const none = { id: null, name: '' }
    api.moveTicketToProject.mockResolvedValue(plan({ needs: [
      { kind: 'label', sourceId: 'l1', name: 'bug', options: [none], suggested: null },
      { kind: 'label', sourceId: 'l2', name: 'urgent', options: [none], suggested: null },
      { kind: 'label', sourceId: 'l3', name: 'ui', options: [none, { id: 'x1', name: 'frontend' }], suggested: null },
    ] }))
    await open()
    expect(await screen.findByText('Labels the target does not have are left off: bug, urgent')).toBeTruthy()
    expect(screen.queryByLabelText('Label "bug" in the target')).toBeNull()
    const ui = screen.getByLabelText<HTMLSelectElement>('Label "ui" in the target')
    expect(ui.value).toBe('__none__')
    await waitFor(() => expect((submit() as HTMLButtonElement).disabled).toBe(false))
  })

  it('names the new place in a notice that stays, with a way to open the ticket there (PR-18)', async () => {
    api.moveTicketToProject.mockImplementation((_id: string, body: { dryRun?: boolean }) =>
      Promise.resolve(body.dryRun ? plan() : plan({ dryRun: false, ticket: { id: 't1', key: 'BBB-7' } })))
    await open(ticket, <NoticeHost />)
    await waitFor(() => expect((submit() as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(submit())
    expect(await screen.findByText('Moved to Beta as BBB-7.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Open in Beta' })).toBeTruthy()
    // It does not close on its own: the ticket has left this screen.
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy()
    act(() => dismissNotice())
  })
})

