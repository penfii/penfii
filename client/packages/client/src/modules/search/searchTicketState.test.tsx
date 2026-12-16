import { cleanup, screen } from '@testing-library/react'
import { Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ search: vi.fn(), getSpace: vi.fn(), getProjectWorkflow: vi.fn(), listFavorites: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { SearchPage } from './SearchPage'
import { renderWithProviders } from '../../test/renderWithProviders'

function Where() {
  const { pathname, search } = useLocation()
  return <output data-testid="where">{decodeURIComponent(pathname + search)}</output>
}
const SEARCH = '/w/w/search?q=plan&tab=all'

function mount() {
  renderWithProviders(
    <>
      <Routes>
        <Route path="/w/:workspaceId/search" element={<SearchPage />} />
        <Route path="*" element={<p>elsewhere</p>} />
      </Routes>
      <Where />
    </>,
    { route: SEARCH },
  )
}

const result = (kind: string, id: string, title: string, fields: Record<string, unknown>) => ({ kind, id, title, subtitle: null, snippet: [], createdAt: null, fields })

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.listFavorites.mockResolvedValue({ items: [], folders: [] })
  api.search.mockResolvedValue({
    results: [
      result('ticket', 't1', 'Same title', { projectId: 'p1', statusName: 'In Progress', statusCategory: 'IN_PROGRESS' }),
      result('ticket', 't2', 'Same title', { projectId: 'p1', statusName: 'Waiting for the customer to confirm the long custom state', statusCategory: 'TODO' }),
      result('ticket', 't3', 'Same title', { projectId: 'p1', statusName: 'Canceled', statusCategory: 'CANCELED' }),
      result('doc', 'd1', 'Same title', { statusName: 'Not a ticket' }),
      result('ticket', 't4', 'No state in the answer', { projectId: 'p1' }),
    ],
    nextCursor: null,
    status: { ready: true, stale: false, unavailableKinds: [] },
  })
})
afterEach(cleanup)

describe('A ticket result shows its real state (PFI-108)', () => {
  it('tells tickets of the same title apart by the state name, with the board\'s chip and category class', async () => {
    mount()
    const first = (await screen.findAllByRole('link', { name: /Same title/ }))[0]
    expect(first.querySelector('.state-chip')?.textContent).toBe('In Progress')
    expect(first.querySelector('.state-chip')?.className).toContain('state-in_progress')
    expect(screen.getByText('Waiting for the customer to confirm the long custom state').className).toContain('state-todo')
    const links = await screen.findAllByRole('link', { name: /Same title/ })
    expect(links[2].querySelector('.state-chip')?.className).toContain('state-canceled')
  })

  it('adds no state to a result that is not a ticket or whose answer has none', async () => {
    mount()
    await screen.findAllByRole('link', { name: /Same title/ })
    expect(screen.queryByText('Not a ticket')).toBeNull()
    const none = screen.getByRole('link', { name: /No state in the answer/ })
    expect(none.querySelector('.state-chip')).toBeNull()
  })
})
