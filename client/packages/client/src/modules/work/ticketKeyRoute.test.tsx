import { cleanup, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ getTicketByKey: vi.fn(), listWorkspaces: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { TicketKeyRoute, TicketLinkRoute } from './TicketKeyRoute'
import { renderWithProviders } from '../../test/renderWithProviders'

function Where() {
  const location = useLocation()
  return <p data-testid="where">{location.pathname + location.search}</p>
}
const open = (key: string) =>
  renderWithProviders(
    <MemoryRouter initialEntries={[`/w/w1/tickets/${key}`]}>
      <Routes>
        <Route path="/w/:workspaceId/tickets/:key" element={<TicketKeyRoute />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  )

beforeEach(() => { localStorage.setItem('penfii.locale', 'en-US'); sessionStorage.clear(); api.getTicketByKey.mockReset(); api.listWorkspaces.mockReset() })
afterEach(cleanup)

describe('Ticket key URL', () => {
  it('opens the ticket where it lives now, also for a previous key', async () => {
    api.getTicketByKey.mockResolvedValue({ ticket: { id: 't1', projectId: 'p2' }, requestedKey: 'AAA-1', matchedBy: 'PREVIOUS' })
    open('AAA-1')
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/w/w1/projects/p2?panel=ticket:t1'))
  })
  it('shows the usual not-found state when there is no such ticket or no access', async () => {
    api.getTicketByKey.mockRejectedValue(new ApiError(404, 'not_found', 'x', {}))
    open('NOPE-1')
    await waitFor(() => expect(document.querySelector('[data-state="not-found"]')).not.toBeNull())
  })
})

const follow = (key: string) =>
  renderWithProviders(
    <MemoryRouter initialEntries={[`/t/${key}`]}>
      <Routes>
        <Route path="/t/:key" element={<TicketLinkRoute />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  )
const missing = () => new ApiError(404, 'not_found', 'x', {})

describe('The /t/:key address a rule writes ({{ticket.url}})', () => {
  it('opens the ticket from the workspace the person was last in first', async () => {
    api.listWorkspaces.mockResolvedValue([{ id: 'w1' }, { id: 'w2' }])
    sessionStorage.setItem('penfii.lastWorkspace', 'w2')
    api.getTicketByKey.mockResolvedValue({ ticket: { id: 't9', projectId: 'p9' }, requestedKey: 'QPW-1', matchedBy: 'CURRENT' })
    follow('QPW-1')
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/w/w2/projects/p9?panel=ticket:t9'))
    expect(api.getTicketByKey).toHaveBeenCalledTimes(1)
    expect(api.getTicketByKey).toHaveBeenCalledWith('w2', 'QPW-1')
  })

  it('looks in the other workspaces when the last one does not know the key, also for a previous key', async () => {
    api.listWorkspaces.mockResolvedValue([{ id: 'w1' }, { id: 'w2' }])
    sessionStorage.setItem('penfii.lastWorkspace', 'w1')
    api.getTicketByKey.mockImplementation((workspaceId: string) => workspaceId === 'w1'
      ? Promise.reject(missing())
      : Promise.resolve({ ticket: { id: 't2', projectId: 'p2' }, requestedKey: 'OLD-3', matchedBy: 'PREVIOUS' }))
    follow('OLD-3')
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/w/w2/projects/p2?panel=ticket:t2'))
    expect(api.getTicketByKey.mock.calls.map((call) => call[0])).toEqual(['w1', 'w2'])
  })

  it('shows the not-found state when no workspace of the person knows the key', async () => {
    api.listWorkspaces.mockResolvedValue([{ id: 'w1' }, { id: 'w2' }])
    api.getTicketByKey.mockRejectedValue(missing())
    follow('NOPE-1')
    await waitFor(() => expect(document.querySelector('[data-state="not-found"]')).not.toBeNull())
    expect(api.getTicketByKey).toHaveBeenCalledTimes(2)
  })
})
