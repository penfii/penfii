import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, renderHook, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { Ticket } from '@penfii/contracts'

const api = vi.hoisted(() => ({
  me: vi.fn(),
  updateTicket: vi.fn(),
  getTicket: vi.fn(),
  referenceCandidates: vi.fn(),
  getDocTemplates: vi.fn(),
  createFile: vi.fn(),
  deleteFile: vi.fn(),
  attachTicketFile: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { useTicketEditor } from './useTicketEditor'
import { DescriptionSection } from './TicketPanel'
import { fixtureTicket } from './testFixtures'
import { forgetUnsent, noteUnsent, unsentTexts } from '../../app/unsent'
import { TicketUnsent } from './TicketUnsent'
import { renderWithProviders } from '../../test/renderWithProviders'

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockResolvedValue({ id: 'u0', displayName: 'Me', email: 'me@example.com' })
  api.getDocTemplates.mockResolvedValue([])
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  forgetUnsent()
  vi.clearAllMocks()
})

function editor(ticket: Ticket) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClient.setQueryData(['ticket', ticket.id], ticket)
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  return { queryClient, ...renderHook(() => useTicketEditor(ticket), { wrapper }) }
}

describe('a Ticket write after access ended (SI-01, M53)', () => {
  it('a save answered "not found" says access ended, not "try again", and reads the Ticket again', async () => {
    const ticket = fixtureTicket({ id: 't1', projectId: 'p', revisionNo: 1 })
    api.updateTicket.mockRejectedValue(new ApiError(404, 'not_found', 'not found'))
    const { result, queryClient } = editor(ticket)
    await act(async () => {
      await result.current.save({ title: 'New' })
    })
    expect(result.current.failure).toBe('accessEnded')
    expect(queryClient.getQueryState(['ticket', 't1'])?.isInvalidated).toBe(true)
  })

  it('a save answered "forbidden" says editing is no longer allowed', async () => {
    const ticket = fixtureTicket({ id: 't1', projectId: 'p', revisionNo: 1 })
    api.updateTicket.mockRejectedValue(new ApiError(403, 'forbidden', 'forbidden'))
    const { result } = editor(ticket)
    await act(async () => {
      await result.current.save({ title: 'New' })
    })
    expect(result.current.failure).toBe('notEditable')
  })

  it('the description being written is kept for the access-ended view after its box is gone', async () => {
    const ticket = { id: 't1', workspaceId: 'w1', revisionNo: 4, descriptionMd: 'Old' } as unknown as Ticket
    const { unmount } = renderWithProviders(<DescriptionSection ticket={ticket} canEdit busy={false} save={vi.fn()} conflict={null} clearConflict={() => undefined} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit description' }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'Description' }), { target: { value: 'New plan' } })
    await waitFor(() => expect(unsentTexts('ticket:t1')).toEqual([{ scope: 'ticket:t1', part: 'description', text: 'New plan' }]))
    unmount()
    expect(unsentTexts('ticket:t1')).toHaveLength(1)
  })

  it('an unsaved description edit outlives a reload: offered, continued with its text, saved against the revision it started from (C-5)', async () => {
    const mount = (revisionNo: number, descriptionMd: string, save = vi.fn()) =>
      renderWithProviders(<DescriptionSection ticket={{ id: 't1', workspaceId: 'w1', revisionNo, descriptionMd } as unknown as Ticket} canEdit busy={false} save={save} conflict={null} clearConflict={() => undefined} />)
    const kept = () => Object.keys(localStorage).some((key) => key.includes('keptEdit'))
    const first = mount(4, 'Old')
    fireEvent.click(await screen.findByRole('button', { name: 'Edit description' }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'Description' }), { target: { value: 'New plan' } })
    await waitFor(() => expect(kept()).toBe(true))
    first.unmount() // a reload: this tab's storage stays, the page is gone
    const save = vi.fn().mockResolvedValue(true)
    mount(5, 'Old, changed by someone else', save)
    expect(await screen.findByText('You have an edit that was not saved')).toBeTruthy()
    // Edit goes to the offer, not to a second empty edit.
    fireEvent.click(screen.getByRole('button', { name: 'Edit description' }))
    expect(screen.queryByRole('textbox', { name: 'Description' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Continue editing' }))
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Description' })
    expect(box.value).toBe('New plan')
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(save).toHaveBeenCalledWith({ descriptionMd: 'New plan' }, 4))
    // Saved: nothing is kept, so nothing is offered again.
    await waitFor(() => expect(kept()).toBe(false))
  })

  it('cancelling a description edit, or discarding the kept one, leaves nothing to offer (C-5)', async () => {
    const ticket = { id: 't1', workspaceId: 'w1', revisionNo: 4, descriptionMd: 'Old' } as unknown as Ticket
    const view = () => renderWithProviders(<DescriptionSection ticket={ticket} canEdit busy={false} save={vi.fn()} conflict={null} clearConflict={() => undefined} />)
    const kept = () => Object.keys(localStorage).some((key) => key.includes('keptEdit'))
    const first = view()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit description' }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'Description' }), { target: { value: 'abandoned' } })
    await waitFor(() => expect(kept()).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel edit' }))
    await waitFor(() => expect(kept()).toBe(false))
    first.unmount()
    const second = view()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit description' }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'Description' }), { target: { value: 'again' } })
    await waitFor(() => expect(kept()).toBe(true))
    second.unmount()
    view()
    fireEvent.click(await screen.findByRole('button', { name: 'Discard the unsaved edit' }))
    // Discarding cannot be undone, so it is asked first (PFI-255).
    expect(kept()).toBe(true)
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(kept()).toBe(false))
    expect(screen.queryByText('You have an edit that was not saved')).toBeNull()
  })

  it('a ticket that can still be read but no longer edited (archived) keeps my unsent comment in view, with Copy', async () => {
    noteUnsent('ticket:t1', 'comment', 'comment while archiving')
    renderWithProviders(<TicketUnsent ticketId="t1" />)
    expect(await screen.findByRole('heading', { name: 'You can no longer edit this ticket' })).toBeTruthy()
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Your comment' }).value).toBe('comment while archiving')
    expect(screen.getByRole('button', { name: 'Copy Your comment' })).toBeTruthy()
    cleanup()
    forgetUnsent()
    const { container } = renderWithProviders(<TicketUnsent ticketId="t1" />)
    expect(container.textContent).toBe('')
  })
})

describe('a Ticket that takes a comment but no edit', () => {
  it('lists what has no box left, and not the comment being written in its box', async () => {
    noteUnsent('ticket:t1', 'title', 'a title typed before')
    renderWithProviders(<TicketUnsent ticketId="t1" commentBox />)
    act(() => noteUnsent('ticket:t1', 'comment', 'still being typed'))
    expect((await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Your title' })).value).toBe('a title typed before')
    expect(screen.queryByDisplayValue('still being typed')).toBeNull()
  })
})
