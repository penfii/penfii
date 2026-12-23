import { cleanup, fireEvent, screen, waitFor, act, render } from '@testing-library/react'
import { I18nProvider } from '../../i18n/I18nProvider'
import { RouterProvider, createMemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

import { renderWithProviders } from '../../test/renderWithProviders'
import { TicketTemplatesCard } from './TicketTemplatesCard'

// What the screen asks the server is answered here: a test never reaches the network.
const api = vi.hoisted(() => ({
  listTicketTemplates: vi.fn(),
  createTicketTemplate: vi.fn(),
  updateTicketTemplate: vi.fn(),
  getTicketTemplate: vi.fn(),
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

describe('a template somebody else saved first (PFI-253)', () => {
  const template = (over: object = {}) => ({
    id: 't1', projectId: 'p1', name: 'Bug', summary: 'old summary', title: '', descriptionMd: '', typeId: null, priority: null, assigneeId: null,
    labelIds: [], estimate: null, isDefault: false, unavailable: [], version: 1, ...over,
  })

  it('applies only what I changed on theirs: the fields I left alone keep their values', async () => {
    api.listTicketTemplates.mockResolvedValue([template()])
    api.updateTicketTemplate.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'stale')).mockResolvedValue({})
    api.getTicketTemplate.mockResolvedValue(template({ version: 2, summary: 'their summary' }))
    renderWithProviders(<TicketTemplatesCard projectId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.change(await screen.findByRole('textbox', { name: /^Name/ }), { target: { value: 'My name' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Apply my changes to the latest' }))
    await screen.findByText(/Check them, then save/)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateTicketTemplate).toHaveBeenCalledTimes(2))
    expect(api.updateTicketTemplate.mock.calls[1]![1]).toMatchObject({ name: 'My name', summary: 'their summary', expectedVersion: 2 })
  })
})


describe('a template being written, and Back or a link (PFI-258)', () => {
  it('asks before the typed template is left behind', async () => {
    api.listTicketTemplates.mockResolvedValue([])
    const router = createMemoryRouter(
      [{ path: '/settings', element: <TicketTemplatesCard projectId="p1" /> }, { path: '/other', element: <p>other page</p> }],
      { initialEntries: ['/settings'] },
    )
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><I18nProvider><RouterProvider router={router} /></I18nProvider></QueryClientProvider>)
    fireEvent.click(await screen.findByRole('button', { name: /New template/ }))
    fireEvent.change(await screen.findByRole('textbox', { name: /^Name/ }), { target: { value: 'Mine' } })
    await act(() => router.navigate('/other'))
    expect(router.state.location.pathname).toBe('/settings')
  })
})
