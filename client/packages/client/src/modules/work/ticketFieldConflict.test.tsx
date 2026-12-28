import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import { queryKeys } from '../../data/queryKeys'
import { createQueryClient } from '../../data/queryClient'
import { fixtureBoard, fixtureWorkflow, fixtureTicket as ticket } from './testFixtures'

const api = vi.hoisted(() => ({
  getProjectBoard: vi.fn(), getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), getProjectWorkflow: vi.fn(), getSpace: vi.fn(), getTicket: vi.fn(), getTicketChildren: vi.fn(), getProjectLabels: vi.fn(),
  getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(), getTicketComments: vi.fn(), getTicketActivity: vi.fn(), getTicketRevisions: vi.fn(), getTicketAttachments: vi.fn(),
  updateTicket: vi.fn(),
  getProjectCalendar: vi.fn(), getSubscription: vi.fn(), getProjectViews: vi.fn(), getProjectPlanning: vi.fn(), getTicketDependencies: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { DetailPanelHost } from './testHost'
import { renderWithProviders } from '../../test/renderWithProviders'

const withEstimate = ticket({ id: 'a', key: 'PFI-001', title: 'Title before', revisionNo: 1, estimate: { value: '3', unit: 'POINTS' } })

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getProjectWorkflow.mockResolvedValue(fixtureWorkflow())
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Penfii App', teamIds: [] }], channels: [], dms: [] })
  api.getProjectLabels.mockResolvedValue([])
  api.getProjectMembers.mockResolvedValue([])
  api.getProjectTicketTypes.mockResolvedValue([])
  api.getTicketChildren.mockResolvedValue([])
  api.getProjectViews.mockResolvedValue([])
  api.getFavorites.mockResolvedValue([])
  api.getLater.mockResolvedValue([])
  api.getProjectPins.mockResolvedValue({ canManage: true, pins: [] })
  api.getProjectPlanning.mockResolvedValue({ canManage: false, sprints: [], milestones: [] })
  api.getTicketDependencies.mockResolvedValue({ ticketId: 'a', blockedBy: [], blocks: [], related: [], canEdit: true, canWaive: false })
  api.getTicketComments.mockResolvedValue([])
  api.getTicketAttachments.mockResolvedValue([])
  api.getTicketActivity.mockResolvedValue({ items: [], nextCursor: null })
  api.getTicketRevisions.mockResolvedValue({ items: [], nextBefore: null })
  api.getProjectCalendar.mockResolvedValue({ projectId: 'p', calendar: null })
  api.getSubscription.mockResolvedValue({ targetKind: 'TICKET', targetId: 'a', mode: 'NONE', watching: false, version: 0 })
  api.getProjectBoard.mockResolvedValue({ ...fixtureBoard([withEstimate]), estimateUnit: 'POINTS' })
  api.getTicket.mockResolvedValue(withEstimate)
})
afterEach(() => cleanup())

beforeAll(async () => {
  await import('./CommentsTab')
}, 60_000)


const open = async (client?: ReturnType<typeof createQueryClient>) => {
  const view = renderWithProviders(<DetailPanelHost />, { route: '/w/w/projects/p/work?panel=ticket:a', path: '/w/:workspaceId/projects/:projectId/work', client })
  const estimate = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Estimate' })
  await screen.findByText('No comments yet.')
  return { ...view, estimate }
}
const type = (field: HTMLInputElement, value: string) => act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value); field.dispatchEvent(new Event('input', { bubbles: true })) })

describe('one Enter saves once, also when the field loses the focus after it', () => {
  const enter = (field: HTMLInputElement) => act(() => { field.focus(); fireEvent.keyDown(field, { key: 'Enter' }) })
  const leave = (field: HTMLInputElement) => act(() => { field.focus(); field.blur() })

  it('an estimate refused and then left is not sent a second time; typed again, it is', async () => {
    api.updateTicket.mockRejectedValue(new ApiError(409, 'version_conflict', 'changed', 'r'))
    const { estimate } = await open()
    type(estimate, '8')
    enter(estimate)
    await screen.findByRole('alert', { name: 'Someone else changed this ticket first' })
    leave(estimate)
    expect(api.updateTicket).toHaveBeenCalledTimes(1)
    type(estimate, '13')
    leave(estimate)
    await waitFor(() => expect(api.updateTicket).toHaveBeenCalledTimes(2))
    expect(api.updateTicket.mock.calls[1][1]).toMatchObject({ estimate: { value: '13' } })
  })

  it('an estimate left while its save is still on the way is sent once', async () => {
    api.updateTicket.mockReturnValue(new Promise(() => undefined))
    const { estimate } = await open()
    type(estimate, '8')
    enter(estimate)
    leave(estimate)
    await waitFor(() => expect(api.updateTicket).toHaveBeenCalled())
    await act(async () => undefined)
    expect(api.updateTicket).toHaveBeenCalledTimes(1)
  })

  it('a cleared estimate left while the save is on the way is sent once', async () => {
    api.updateTicket.mockReturnValue(new Promise(() => undefined))
    const { estimate } = await open()
    type(estimate, '')
    enter(estimate)
    leave(estimate)
    await waitFor(() => expect(api.updateTicket).toHaveBeenCalled())
    await act(async () => undefined)
    expect(api.updateTicket).toHaveBeenCalledTimes(1)
  })
})

describe('a field typed into while it changes elsewhere saves against what the person saw (M63)', () => {
  it('an estimate typed over an estimate changed elsewhere is saved against the revision it was typed on, so the conflict shows both', async () => {
    api.updateTicket.mockRejectedValue(new Error('refused'))
    const { client, estimate } = await open()
    type(estimate, '8')
    act(() => { client.setQueryData(queryKeys.ticket('a'), { ...withEstimate, estimate: { value: '5', unit: 'POINTS' }, revisionNo: 2 }) })
    // What was typed stays, and the change elsewhere is said while the field is dirty.
    await screen.findByText(/Changed elsewhere to “5”/)
    expect(estimate.value).toBe('8')
    act(() => { estimate.focus(); fireEvent.keyDown(estimate, { key: 'Enter' }) })
    await waitFor(() => expect(api.updateTicket).toHaveBeenCalled())
    expect(api.updateTicket.mock.calls[0][1]).toMatchObject({ estimate: { value: '8' }, expectedRevision: 1 })
  })

  it('an estimate typed while only another field changed elsewhere is saved against the latest revision', async () => {
    api.updateTicket.mockRejectedValue(new Error('refused'))
    const { client, estimate } = await open()
    type(estimate, '8')
    act(() => { client.setQueryData(queryKeys.ticket('a'), { ...withEstimate, priority: 'HIGH', revisionNo: 2 }) })
    await waitFor(() => expect(api.getTicket).toHaveBeenCalled())
    expect(screen.queryByText(/Changed elsewhere/)).toBeNull()
    act(() => { estimate.focus(); fireEvent.keyDown(estimate, { key: 'Enter' }) })
    await waitFor(() => expect(api.updateTicket).toHaveBeenCalled())
    expect(api.updateTicket.mock.calls[0][1]).toMatchObject({ estimate: { value: '8' }, expectedRevision: 2 })
  })

  it('"Use it" takes the other value into the field', async () => {
    const { client, estimate } = await open()
    type(estimate, '8')
    act(() => { client.setQueryData(queryKeys.ticket('a'), { ...withEstimate, estimate: { value: '5', unit: 'POINTS' }, revisionNo: 2 }) })
    fireEvent.click(await screen.findByRole('button', { name: 'Use it' }))
    await waitFor(() => expect(estimate.value).toBe('5'))
    expect(screen.queryByText(/Changed elsewhere/)).toBeNull()
  })

  it('a title typed over a title changed elsewhere says so while it is dirty, and "Use it" takes theirs', async () => {
    const { client } = await open()
    const title = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Title' })
    act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(title, 'Mine'); title.dispatchEvent(new Event('input', { bubbles: true })) })
    act(() => { client.setQueryData(queryKeys.ticket('a'), { ...withEstimate, title: 'Title after', revisionNo: 2 }) })
    await screen.findByText(/Changed elsewhere to “Title after”/)
    expect(title.value).toBe('Mine')
    fireEvent.click(screen.getByRole('button', { name: 'Use it' }))
    await waitFor(() => expect(title.value).toBe('Title after'))
    expect(screen.queryByText(/Changed elsewhere to/)).toBeNull()
  })

  it('a work schedule typed over a schedule changed elsewhere is saved against the revision the form opened on', async () => {
    api.updateTicket.mockRejectedValue(new Error('refused'))
    const { client } = await open()
    fireEvent.click(await screen.findByRole('button', { name: 'Add a work schedule' }))
    const duration = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Work time' })
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(duration, '4'); duration.dispatchEvent(new Event('input', { bubbles: true })) })
    act(() => { client.setQueryData(queryKeys.ticket('a'), { ...withEstimate, schedule: { plannedStartAt: null, durationMinutes: 90, isScheduleMilestone: false, plannedEndAt: null }, revisionNo: 2 }) })
    await screen.findByText(/This changed elsewhere while you were editing/)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateTicket).toHaveBeenCalled())
    expect(api.updateTicket.mock.calls[0][1]).toMatchObject({ schedule: { durationMinutes: 240 }, expectedRevision: 1 })
  })
})

describe('a Ticket the person may no longer read while it is open (PFI-241)', () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
  it('shows nothing of what was read, also at the next read and after a late write', async () => {
    api.getTicket.mockResolvedValue({ ...withEstimate, descriptionMd: 'Saved description' })
    const client = createQueryClient()
    await open(client)
    expect(screen.getByDisplayValue('Title before')).toBeTruthy()
    api.getTicket.mockRejectedValue(new ApiError(403, 'forbidden', 'x'))
    await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.ticket('a') }); await tick() })
    expect(screen.getByText("Can't open this ticket", { exact: false })).toBeTruthy()
    expect(screen.queryByText('Saved description')).toBeNull()
    expect(screen.queryByDisplayValue('Title before')).toBeNull()
    // The next read is on the wire: the view stays, and a write answered now brings nothing back.
    api.getTicket.mockReturnValue(new Promise(() => undefined))
    await act(async () => { void client.refetchQueries({ queryKey: queryKeys.ticket('a') }); await tick() })
    await act(async () => { client.setQueryData(queryKeys.ticket('a'), { ...withEstimate, title: 'Answered late' }); await tick() })
    expect(screen.getByText("Can't open this ticket", { exact: false })).toBeTruthy()
    expect(client.getQueryData(queryKeys.ticket('a'))).toBeUndefined()
    expect(screen.queryByDisplayValue('Answered late')).toBeNull()
  })

  it('keeps the title the person changed, and nothing of the description they did not', async () => {
    api.getTicket.mockResolvedValue({ ...withEstimate, descriptionMd: 'Saved description' })
    const client = createQueryClient()
    await open(client)
    fireEvent.change(screen.getByDisplayValue('Title before'), { target: { value: 'My new title' } })
    api.getTicket.mockRejectedValue(new ApiError(404, 'not_found', 'x'))
    await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.ticket('a') }); await tick() })
    expect(screen.getByDisplayValue('My new title')).toBeTruthy()
    expect(screen.queryByText('Saved description')).toBeNull()
    expect(screen.queryByDisplayValue('Title before')).toBeNull()
  })
})

describe('a later read that fails for a while (PFI-252)', () => {
  it.each(['ticket', 'Board'])('of the %s leaves the Ticket and what is typed in it on screen', async (read) => {
    const client = createQueryClient()
    const { estimate } = await open(client)
    type(estimate, '8')
    const failure = new ApiError(500, 'internal', 'x')
    if (read === 'ticket') api.getTicket.mockRejectedValue(failure)
    else api.getProjectBoard.mockRejectedValue(failure)
    const key = read === 'ticket' ? queryKeys.ticket('a') : queryKeys.projectBoard('p')
    client.setQueryDefaults(key, { retryDelay: 0 })
    await act(() => client.invalidateQueries({ queryKey: key }))
    expect(await screen.findByText('Could not load the ticket', { exact: false })).toBeTruthy()
    expect(screen.getByRole('textbox', { name: 'Estimate' })).toBe(estimate)
    expect(estimate.value).toBe('8')
  })
})

describe('a comment not sent yet on a Ticket that may no longer be read (PFI-241)', () => {
  it('stays on screen, also over a later failure that passes', async () => {
    const client = createQueryClient()
    await open(client)
    fireEvent.change(await screen.findByRole('textbox', { name: 'Write a comment' }), { target: { value: 'not sent yet' } })
    const reread = async (error: ApiError) => {
      api.getTicket.mockRejectedValue(error)
      await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.ticket('a') }); await new Promise((resolve) => setTimeout(resolve, 0)) })
    }
    await reread(new ApiError(403, 'forbidden', 'x'))
    expect(screen.getByDisplayValue('not sent yet')).toBeTruthy()
    await reread(new ApiError(503, 'unavailable', 'x'))
    expect(screen.getByDisplayValue('not sent yet')).toBeTruthy()
  })
})
