import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

import { renderWithProviders } from '../../test/renderWithProviders'
import { TicketTemplatesCard } from './TicketTemplatesCard'

// What the screen asks the server is answered here: a test never reaches the network.
const api = vi.hoisted(() => ({
  listTicketTemplates: vi.fn(),
  createTicketTemplate: vi.fn(),
  getProjectMembers: vi.fn(),
  getProjectTicketTypes: vi.fn(),
  getProjectLabels: vi.fn(),
  getProjectBoard: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.listTicketTemplates.mockResolvedValue([])
  api.getProjectMembers.mockResolvedValue([])
  api.getProjectTicketTypes.mockResolvedValue([])
  api.getProjectLabels.mockResolvedValue([
    { id: 'l-acme', name: 'Acme', color: null, groupId: 'g-customer' },
    { id: 'l-beta', name: 'Beta', color: null, groupId: 'g-customer' },
  ])
  api.getProjectBoard.mockResolvedValue({ estimateUnit: 'NONE' })
})
afterEach(cleanup)

describe('saving a template with two labels of a choose-one group', () => {
  it('says under the labels which group takes only one, and clears it once the labels change', async () => {
    api.createTicketTemplate.mockRejectedValue(new ApiError(422, 'label_group_single', 'two labels', { groupId: 'g-customer', groupName: 'Customer', labelIds: ['l-acme', 'l-beta'] }))
    renderWithProviders(<TicketTemplatesCard projectId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: /New template/ }))
    fireEvent.change(await screen.findByRole('textbox', { name: /^Name/ }), { target: { value: 'Both' } })
    fireEvent.submit(screen.getByRole('textbox', { name: /^Name/ }).closest('form') as HTMLFormElement)
    const alert = await screen.findByText('Only one label of the ‘Customer’ group can be chosen.')
    expect(alert.getAttribute('role')).toBe('alert')
    expect(api.createTicketTemplate).toHaveBeenCalledOnce()
    // Typing elsewhere keeps it; changing the labels takes it away.
    fireEvent.click(screen.getByRole('option', { name: 'Acme' }))
    await waitFor(() => expect(screen.queryByText(/can be chosen/)).toBeNull())
  })
})
