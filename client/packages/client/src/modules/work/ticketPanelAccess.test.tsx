import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ me: vi.fn(), getTicket: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { TicketPanel } from './TicketPanel'
import { renderWithProviders } from '../../test/renderWithProviders'

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockResolvedValue({ id: 'u0', displayName: 'Me', email: 'me@example.com' })
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.clearAllMocks()
})

function open() {
  return renderWithProviders(<TicketPanel ticketId="t1" onClose={vi.fn()} onOpenTicket={vi.fn()} />, { route: '/w/w1/c/c1' })
}

describe('a Ticket opened over a conversation that cannot be read (PFI-107)', () => {
  it.each([403, 404])('answered %i it shows one generic notice, with no retry and nothing of the Ticket', async (status) => {
    api.getTicket.mockRejectedValue(new ApiError(status, status === 404 ? 'not_found' : 'forbidden', 'x'))
    open()
    const notice = await screen.findByRole('alert')
    expect(notice.textContent).toContain("Can't open this ticket")
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Back to the previous screen' })).toBeTruthy()
  })

  it('a network failure is a different notice and can be retried', async () => {
    api.getTicket.mockRejectedValueOnce(new ApiError(500, 'x', 'x'))
    open()
    expect((await screen.findByRole('alert')).textContent).toContain('Could not load the ticket')
    api.getTicket.mockRejectedValue(new ApiError(404, 'not_found', 'x'))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("Can't open this ticket"))
  })
})
