import { cleanup, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// PFI-243 B: the texts of a screen are a file of their own. When it cannot be fetched (the file is gone after an upgrade,
// or the person is offline for a moment) the screen says so instead of staying empty.
vi.mock('../../i18n/catalog', async (original) => {
  const actual = await original<typeof import('../../i18n/catalog')>()
  return {
    ...actual,
    partLoaded: (locale: never, name: never) => name !== 'automation' && actual.partLoaded(locale, name),
    loadCatalogPart: (locale: never, name: never) => (name === 'automation' ? Promise.reject(new TypeError('404')) : actual.loadCatalogPart(locale, name)),
  }
})
vi.mock('../../api', () => ({ api: {} }))

import { AutomationScreen } from './AutomationScreen'
import { renderWithProviders } from '../../test/renderWithProviders'

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(cleanup)

it('shows the failure instead of an empty page when the screen\'s texts cannot be fetched', async () => {
  renderWithProviders(<AutomationScreen />, { route: '/w/w/automation', path: '/w/:workspaceId/automation' })
  expect((await screen.findByRole('alert')).textContent).toContain('This screen could not be shown')
  expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy()
})
