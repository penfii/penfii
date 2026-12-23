import { cleanup, fireEvent, screen } from '@testing-library/react'
import { useLocation } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { renderWithProviders } from '../../test/renderWithProviders'
import { SettingsBoundary } from './SettingsBoundary'

function Broken(): never {
  throw new Error('chunk did not load')
}

function Address() {
  return <output>{useLocation().pathname}</output>
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

// PFI-243 B
it('keeps the screen behind a settings window that cannot be drawn, and closes the window', async () => {
  renderWithProviders(<><p>the screen behind</p><SettingsBoundary workspaceId="w"><Broken /></SettingsBoundary><Address /></>, { route: '/w/w/settings', path: '/w/*' })
  expect((await screen.findByRole('alert')).closest('dialog, [role="dialog"]')).not.toBeNull()
  expect(screen.getByText('the screen behind')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(screen.getByRole('status').textContent).toBe('/w/w')
})
