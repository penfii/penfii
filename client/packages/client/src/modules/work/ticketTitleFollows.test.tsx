import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { notifyManager } from '@tanstack/react-query'
import type { TicketComment } from '@penfii/contracts'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { queryKeys } from '../../data/queryKeys'
import { fixtureBoard, fixtureWorkflow, fixtureTicket as ticket } from './testFixtures'

const api = vi.hoisted(() => ({
  getProjectBoard: vi.fn(), getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), getProjectWorkflow: vi.fn(), getSpace: vi.fn(), getTicket: vi.fn(), getTicketChildren: vi.fn(), getProjectLabels: vi.fn(),
  getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(), getTicketComments: vi.fn(), getTicketActivity: vi.fn(), getTicketRevisions: vi.fn(), getTicketAttachments: vi.fn(),
  updateTicket: vi.fn(),
  getSubscription: vi.fn(), getProjectViews: vi.fn(), getProjectPlanning: vi.fn(), getTicketDependencies: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { DetailPanelHost } from './testHost'
import { renderWithProviders } from '../../test/renderWithProviders'

const before = ticket({ id: 'a', key: 'PFI-001', title: 'Title before', revisionNo: 1 })
const after = { ...before, title: 'Title after', revisionNo: 2 }
const comment = (id: string): TicketComment => ({
  id, version: 1, ticketId: 'a', authorId: 'u2', authorName: 'Bob', bodyMd: `comment ${id}`, createdAt: '2026-12-11T00:00:00Z',
  editedAt: null, attachments: [], canEdit: false, canDelete: false,
})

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
  api.getSubscription.mockResolvedValue({ targetKind: 'TICKET', targetId: 'a', mode: 'NONE', watching: false, version: 0 })
  api.getProjectBoard.mockResolvedValue(fixtureBoard([before]))
  api.getTicket.mockResolvedValue(before)
})
afterEach(() => cleanup())

beforeAll(async () => {
  await import('./CommentsTab')
}, 60_000)

describe('the open ticket follows a title changed elsewhere (MU-1)', () => {
  it('takes the new title when it arrives in the same render as another change of the panel (a new comment)', async () => {
    const { client } = renderWithProviders(<DetailPanelHost />, { route: '/w/w/projects/p/work?panel=ticket:a', path: '/w/:workspaceId/projects/:projectId/work' })
    const title = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Title' })
    expect(title.value).toBe('Title before')
    // The comment list is on screen (it reports what it shows to the panel).
    await screen.findByText('No comments yet.')

    // The re-read after `project.ready` answers the Ticket and its comments together: one render takes both. The new
    // comment makes the comment list report its count to the panel in an effect that runs before the panel's own, so
    // the panel already has an update waiting when its title effect runs.
    act(() => {
      notifyManager.batch(() => {
        client.setQueryData(queryKeys.ticketComments('a'), [comment('c1')])
        client.setQueryData(queryKeys.ticket('a'), after)
      })
    })

    await waitFor(() => screen.getByRole('heading', { name: /^PFI-001 Title after/ }))
    expect(title.value).toBe('Title after')
  })

  it('keeps what the person typed when the title changes elsewhere', async () => {
    const { client } = renderWithProviders(<DetailPanelHost />, { route: '/w/w/projects/p/work?panel=ticket:a', path: '/w/:workspaceId/projects/:projectId/work' })
    const title = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Title' })
    await screen.findByText('No comments yet.')
    act(() => {
      // Typed, not yet saved.
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(title, 'Mine')
      title.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(title.value).toBe('Mine')
    act(() => {
      notifyManager.batch(() => {
        client.setQueryData(queryKeys.ticketComments('a'), [comment('c1')])
        client.setQueryData(queryKeys.ticket('a'), after)
      })
    })
    await waitFor(() => screen.getByRole('heading', { name: /^PFI-001 Title after/ }))
    expect(title.value).toBe('Mine')
  })

  it('saves a title typed over a title changed elsewhere against the revision it was typed on, so the conflict is shown', async () => {
    api.updateTicket.mockRejectedValue(new Error('refused'))
    const { client } = renderWithProviders(<DetailPanelHost />, { route: '/w/w/projects/p/work?panel=ticket:a', path: '/w/:workspaceId/projects/:projectId/work' })
    const title = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Title' })
    await screen.findByText('No comments yet.')
    act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(title, 'Mine'); title.dispatchEvent(new Event('input', { bubbles: true })) })
    act(() => { client.setQueryData(queryKeys.ticket('a'), after) })
    await waitFor(() => screen.getByRole('heading', { name: /^PFI-001 Title after/ }))
    act(() => { title.focus(); fireEvent.keyDown(title, { key: 'Enter' }) })
    await waitFor(() => expect(api.updateTicket).toHaveBeenCalled())
    // Revision 2 holds a title the person never saw: sending it would replace that title without a word.
    expect(api.updateTicket.mock.calls[0][1]).toMatchObject({ title: 'Mine', expectedRevision: 1 })
  })

  it('saves a title typed over another field changed elsewhere against the latest revision', async () => {
    api.updateTicket.mockRejectedValue(new Error('refused'))
    const { client } = renderWithProviders(<DetailPanelHost />, { route: '/w/w/projects/p/work?panel=ticket:a', path: '/w/:workspaceId/projects/:projectId/work' })
    const title = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Title' })
    await screen.findByText('No comments yet.')
    act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(title, 'Mine'); title.dispatchEvent(new Event('input', { bubbles: true })) })
    act(() => { client.setQueryData(queryKeys.ticket('a'), { ...before, priority: 'HIGH', revisionNo: 2 }) })
    await waitFor(() => expect(api.getTicket).toHaveBeenCalled())
    act(() => { title.focus(); fireEvent.keyDown(title, { key: 'Enter' }) })
    await waitFor(() => expect(api.updateTicket).toHaveBeenCalled())
    expect(api.updateTicket.mock.calls[0][1]).toMatchObject({ title: 'Mine', expectedRevision: 2 })
  })
})
