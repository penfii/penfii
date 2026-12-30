import { cleanup, fireEvent, screen } from '@testing-library/react'
import { Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ search: vi.fn(), getSpace: vi.fn(), getFavorites: vi.fn(), getProjectWorkflow: vi.fn(), searchDirectory: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { renderWithProviders } from '../../test/renderWithProviders'
import { SearchPage } from './SearchPage'

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.getFavorites.mockResolvedValue([])
})
afterEach(cleanup)

const refused = (token: string) => {
  api.search.mockRejectedValue(new ApiError(400, 'unsupported_syntax', 'refused', { token }))
  renderWithProviders(<Routes><Route path="/w/:workspaceId/search" element={<SearchPage />} /></Routes>, { route: `/w/w/search?q=${encodeURIComponent(token)}` })
}

// UI-1-R-13: the grammar stays; the refusal has to say how to search for the text itself.
describe('a search the grammar does not read', () => {
  it('says to put the word in double quotes', async () => {
    refused('(final)')
    expect((await screen.findByRole('alert')).textContent).toContain('Put it in double quotes to search for it as it is: "(final)"')
  })

  it('says that a quote was left open instead', async () => {
    refused('"final')
    expect((await screen.findByRole('alert')).textContent).toContain('The quotation mark is not closed')
  })
})

describe('a search that failed', () => {
  it('keeps the focus in the search field when it is tried again, as the button goes away', async () => {
    api.search.mockRejectedValueOnce(new ApiError(500, 'internal', 'x')).mockResolvedValue({ items: [], nextCursor: null })
    renderWithProviders(<Routes><Route path="/w/:workspaceId/search" element={<SearchPage />} /></Routes>, { route: '/w/w/search?q=payment' })
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(document.activeElement).toBe(screen.getByDisplayValue('payment'))
  })
})
