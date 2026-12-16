import { cleanup, fireEvent, screen } from '@testing-library/react'
import { Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ listWorkspaces: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { renderWithProviders } from '../../test/renderWithProviders'
import { settingsBackgroundOf } from '../settings/useOpenSettings'
import { SettingsNav } from './SectionNavs'

function Behind() {
  const location = useLocation()
  return <output aria-label="behind">{settingsBackgroundOf(location.state)?.pathname ?? 'none'}</output>
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'W', role: 'OWNER' }])
})
afterEach(cleanup)

/** PR-30: the settings sidebar beside a settings screen (Automation) opens a category over that screen, not over Home. */
describe('the settings sidebar on a settings screen', () => {
  it('opens a category with the screen it was on behind it, so closing returns there', async () => {
    renderWithProviders(
      <Routes>
        <Route path="/w/:workspaceId/automation" element={<SettingsNav workspaceId="w" />} />
        <Route path="/w/:workspaceId/settings/*" element={<Behind />} />
      </Routes>,
      { route: '/w/w/automation' },
    )
    fireEvent.click(await screen.findByRole('link', { name: 'Profile' }))
    expect(screen.getByLabelText('behind').textContent).toBe('/w/w/automation')
  })
})
