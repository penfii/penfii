import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ search: vi.fn(), getSpace: vi.fn(), getRecentVisits: vi.fn(), getRecentVisitSettings: vi.fn(), listTicketTemplates: vi.fn() }))
vi.mock('../api', () => ({ api }))

import { OPEN_PALETTE_EVENT } from '../modules/attention/paletteTrigger'
import { renderWithProviders } from '../test/renderWithProviders'
import { QuickJump } from './QuickJump'

// The palette is a chunk of its own; its first import in a test run transforms the whole palette, so the test settles that first
// instead of racing it with a timeout.
beforeAll(async () => {
  await import('./QuickJumpPalette')
})

// The first ask draws a component that suspends until the palette's module is in: that has to happen inside an awaited `act`, or
// React is not told to draw it again (a plain `fireEvent` leaves the suspended draw for good, however long the test waits). Every
// test that asks for the palette goes through these two, so none depends on what an earlier test already loaded.
async function press() {
  await act(async () => {
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true })
  })
}
async function askByButton() {
  await act(async () => {
    window.dispatchEvent(new Event(OPEN_PALETTE_EVENT))
  })
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.search.mockResolvedValue({ results: [] })
  api.getSpace.mockResolvedValue({ projects: [], channels: [], dms: [], teams: [] })
  api.getRecentVisits.mockResolvedValue({ items: [], nextCursor: null })
  api.getRecentVisitSettings.mockResolvedValue({ enabled: true, retentionDays: 90, count: 0, maxCount: 500 })
  api.listTicketTemplates.mockResolvedValue([])
})
afterEach(cleanup)

describe('Quick jump on the first screen', () => {
  it('draws nothing until it is asked for', () => {
    renderWithProviders(<QuickJump workspaceId="w" />, { route: '/w/w' })
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('loads the palette and opens it on the first Ctrl+K', async () => {
    renderWithProviders(<QuickJump workspaceId="w" />, { route: '/w/w' })
    await press()
    expect(await screen.findByRole('combobox')).toBeTruthy()
  })

  it('loads the palette and opens it on the event of the buttons', async () => {
    renderWithProviders(<QuickJump workspaceId="w" />, { route: '/w/w' })
    await askByButton()
    expect(await screen.findByRole('combobox')).toBeTruthy()
  })

  it('leaves a chord another handler took alone, so the page keeps what it did with it', () => {
    renderWithProviders(<QuickJump workspaceId="w" />, { route: '/w/w' })
    const taken = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true, bubbles: true })
    taken.preventDefault()
    document.dispatchEvent(taken)
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('closes with Ctrl+K again once the palette is there, and opens again after that', async () => {
    renderWithProviders(<QuickJump workspaceId="w" />, { route: '/w/w' })
    await press()
    await screen.findByRole('combobox')
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true })
    expect(screen.queryByRole('combobox')).toBeNull()
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true })
    expect(await screen.findByRole('combobox')).toBeTruthy()
  })
})
