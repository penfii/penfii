import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryRouter, Link, RouterProvider } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  getSpace: vi.fn(), listWorkspaces: vi.fn(), me: vi.fn(), listPeople: vi.fn(), listDepartments: vi.fn(),
  listTeamMembers: vi.fn(), searchDirectory: vi.fn(), placeTeam: vi.fn(),
}))
vi.mock('../api', () => ({ api }))

import { TeamsPage } from './TeamsPage'
import { I18nProvider } from '../i18n/I18nProvider'

const departments = [
  { id: 'd1', workspaceId: 'w', parentId: null, name: 'Product', position: 0 },
  { id: 'd2', workspaceId: 'w', parentId: null, name: 'Design', position: 1 },
]
const teams = [{ id: 't1', name: 'Frontend', archivedAt: null, description: null, departmentId: 'd1' }]

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) { this.removeAttribute('open') }
  api.getSpace.mockResolvedValue({ teams, projects: [], channels: [], dms: [] })
  api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'Ourspace', role: 'OWNER' }])
  api.me.mockResolvedValue({ id: 'me' })
  api.listPeople.mockResolvedValue([])
  api.listDepartments.mockResolvedValue(departments)
  api.searchDirectory.mockResolvedValue({ results: [] })
})
afterEach(cleanup)

describe('staged moves of the organization chart', () => {
  it('are asked about before the screen is left or reloaded', async () => {
    const router = createMemoryRouter(
      [
        { path: '/w/:workspaceId/directory', element: <><Link to="/away">away</Link><TeamsPage /></> },
        { path: '/away', element: <p>elsewhere</p> },
      ],
      { initialEntries: ['/w/w/directory'] },
    )
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <I18nProvider><RouterProvider router={router} /></I18nProvider>
      </QueryClientProvider>,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Edit structure' }))
    fireEvent.change(await screen.findByLabelText('Frontend: department'), { target: { value: 'd2' } })

    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)
    fireEvent.click(screen.getByRole('link', { name: 'away' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }))
    expect(screen.getByText('1 changes')).toBeTruthy()

    fireEvent.click(screen.getByRole('link', { name: 'away' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(screen.getByText('elsewhere')).toBeTruthy())
  })
})
