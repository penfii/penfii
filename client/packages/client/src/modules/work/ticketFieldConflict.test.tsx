import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { queryKeys } from '../../queryKeys'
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


const open = async () => {
  const view = renderWithProviders(<DetailPanelHost />, { route: '/w/w/projects/p/work?panel=ticket:a', path: '/w/:workspaceId/projects/:projectId/work' })
  const estimate = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Estimate' })
  await screen.findByText('No comments yet.')
  return { ...view, estimate }
}
const type = (field: HTMLInputElement, value: string) => act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value); field.dispatchEvent(new Event('input', { bubbles: true })) })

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
