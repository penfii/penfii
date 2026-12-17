import { cleanup, screen } from '@testing-library/react'
import { Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ search: vi.fn(), getSpace: vi.fn(), getProjectWorkflow: vi.fn(), listFavorites: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { SearchPage } from './SearchPage'
import { renderWithProviders } from '../../test/renderWithProviders'

const hit = (id: string, title: string, archived: boolean | undefined, fields: Record<string, unknown>) => ({ kind: 'ticket', id, title, subtitle: null, snippet: [], createdAt: null, archived, fields })

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  // The Space does not list the Project the hit lives in (for example a Project the person left): only the server's mark tells.
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.listFavorites.mockResolvedValue({ items: [], folders: [] })
  api.search.mockResolvedValue({
    results: [hit('t1', 'Marked by the server', true, { projectId: 'gone' }), hit('t2', 'Live hit', false, { projectId: 'gone' })],
    nextCursor: null,
    status: { ready: true, stale: false, unavailableKinds: [] },
  })
})
afterEach(cleanup)

describe('an archived mark on a search hit (PFI-156)', () => {
  it('shows the chip for the hit the server marked, and only for that one', async () => {
    renderWithProviders(<Routes><Route path="/w/:workspaceId/search" element={<SearchPage />} /></Routes>, { route: '/w/w/search?q=plan&tab=all&archived=1' })
    const marked = (await screen.findByText('Marked by the server')).closest('li')
    const live = screen.getByText('Live hit').closest('li')
    expect(marked?.textContent).toMatch(/Archived/)
    expect(live?.textContent).not.toMatch(/Archived/)
  })
})
