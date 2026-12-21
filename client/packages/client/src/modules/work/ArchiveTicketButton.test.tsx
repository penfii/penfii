import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ archiveTicket: vi.fn(), unarchiveTicket: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { ArchiveTicketButton } from './ArchiveTicketButton'
import { renderWithProviders } from '../../test/renderWithProviders'

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('Archiving a Ticket that still has open children (PFI-192)', () => {
  async function archive(error: ApiError) {
    api.archiveTicket.mockRejectedValue(error)
    renderWithProviders(<ArchiveTicketButton ticketId="t1" ticketKey="APO-1" projectId="p1" archived={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
    // The confirmation has its own Archive button, after the one that opened it.
    const buttons = await screen.findAllByRole('button', { name: 'Archive' })
    fireEvent.click(buttons[buttons.length - 1]!)
  }

  it('says how many unfinished child tickets there are', async () => {
    await archive(new ApiError(409, 'open_children', 'x', { openChildren: 3 }))
    expect(await screen.findByText('3 unfinished child ticket(s) must be finished before it can be archived.')).toBeTruthy()
  })

  it('falls back to the plain refusal when the server gives no count', async () => {
    await archive(new ApiError(409, 'open_children', 'x'))
    expect(await screen.findByText('It has unfinished child tickets, so it cannot be archived.')).toBeTruthy()
  })
})
