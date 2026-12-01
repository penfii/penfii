import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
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
const where = () => screen.getByTestId('where').textContent ?? ''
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
      result('ticket', 't1', 'Plan ticket', { projectId: 'p1' }),
      result('doc', 'd1', 'Plan page', {}),
      result('file', 'f1', 'plan.pdf', { docId: 'd1', commentId: null }),
    ],
    nextCursor: null,
    status: { ready: true, stale: false, unavailableKinds: [] },
  })
})
afterEach(cleanup)

describe('Search results are links', () => {
  it('carries the real address, so the browser can open it in a new tab or window', async () => {
    mount()
    expect((await screen.findByRole('link', { name: /Plan ticket/ })).getAttribute('href')).toBe('/w/w/projects/p1/work?panel=ticket:t1')
    expect(screen.getByRole('link', { name: /Plan page/ }).getAttribute('href')).toBe('/w/w/docs?doc=d1')
    expect(screen.getByRole('link', { name: /plan\.pdf/ }).getAttribute('href')).toBe('/w/w/docs?doc=d1&file=f1')
  })

  it.each([
    ['Ctrl', { ctrlKey: true }],
    ['Cmd', { metaKey: true }],
    ['Shift', { shiftKey: true }],
    ['the middle button', { button: 1 }],
  ])('leaves a click with %s to the browser: the search stays where it is', async (_, init) => {
    mount()
    const link = await screen.findByRole('link', { name: /Plan ticket/ })
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...init })
    link.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(where()).toBe('/w/w/search?q=plan&tab=all')
  })

  it('opens the result in the app on a plain click', async () => {
    mount()
    fireEvent.click(await screen.findByRole('link', { name: /plan\.pdf/ }))
    await waitFor(() => expect(where()).toBe('/w/w/docs?doc=d1&file=f1'))
  })
})
