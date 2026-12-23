import { cleanup, fireEvent, screen } from '@testing-library/react'
import { useLocation } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// PFI-243 B: a Ticket panel that cannot be drawn (its file did not load) must not take the app with it.
vi.mock('../modules/work/TicketPanel', () => ({
  TicketPanel: () => {
    throw new Error('chunk did not load')
  },
}))
vi.mock('../api', () => ({ api: {} }))

import { DetailPanel } from './DetailPanel'
import { renderWithProviders } from '../test/renderWithProviders'

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function Address() {
  return <output>{useLocation().search}</output>
}

it('keeps the page, says what failed in the panel\'s own frame and closes it', async () => {
  renderWithProviders(<><p>the page</p><DetailPanel /><Address /></>, { route: '/w/w/projects/p/work?panel=ticket:t1', path: '/w/:workspaceId/projects/:projectId/work' })
  const alert = await screen.findByRole('alert')
  expect(alert.closest('.detail-panel')).not.toBeNull()
  expect(screen.getByText('the page')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('status').textContent).toBe('')
})
