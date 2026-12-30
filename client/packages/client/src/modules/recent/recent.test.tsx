import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { createQueryClient } from '../../data/queryClient'
import { Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({
  getRecentVisits: vi.fn(), removeRecentVisit: vi.fn(), clearRecentVisits: vi.fn(), recordRecentVisit: vi.fn(),
  getRecentVisitSettings: vi.fn(), setRecentVisitSettings: vi.fn(), previewRecentVisitRetention: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { RecentPage } from './RecentPage'
import { RecentSettings } from './RecentSettings'
import { renderWithProviders } from '../../test/renderWithProviders'

const NOW = new Date().toISOString()
const visit = (kind: string, targetId: string, title: string, extra: object = {}) => ({ kind, targetId, title, projectId: 'p', projectName: 'Apollo', conversationKind: null, archived: false, lastVisitedAt: NOW, ...extra })
const settings = (extra: object = {}) => ({ enabled: true, retentionDays: 90, count: 2, maxCount: 500, ...extra })

function Where() {
  return <output data-testid="where">{useLocation().pathname}</output>
}
function page() {
  renderWithProviders(
    <Routes>
      <Route path="/w/:workspaceId/recent" element={<><RecentPage /><Where /></>} />
      <Route path="*" element={<Where />} />
    </Routes>,
    { route: '/w/w/recent' },
  )
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getRecentVisits.mockResolvedValue({ items: [visit('TICKET', 't1', 'AP-1 Fix it'), visit('DOC', 'd1', 'Notes', { projectId: null, projectName: null, archived: false })], nextCursor: null })
  api.getRecentVisitSettings.mockResolvedValue(settings())
  api.recordRecentVisit.mockResolvedValue(undefined)
})
afterEach(cleanup)

describe('Recent visits page', () => {
  it('lists the visits by day with where each opens, and filters by kind', async () => {
    page()
    const ticket = await screen.findByRole('link', { name: /AP-1 Fix it/ })
    expect(ticket.getAttribute('href')).toBe('/w/w/projects/p/work?panel=ticket:t1')
    expect(screen.getByRole('link', { name: /Notes/ }).getAttribute('href')).toBe('/w/w/docs?doc=d1')
    expect(screen.getByRole('heading', { name: 'Today' })).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Docs' }))
    await waitFor(() => expect(api.getRecentVisits).toHaveBeenLastCalledWith('w', { kind: 'DOC', limit: 50 }))
  })

  it('removes one row at once and puts it back with a notice when the server refuses', async () => {
    api.removeRecentVisit.mockRejectedValueOnce(new Error('down'))
    page()
    fireEvent.click(await screen.findByRole('button', { name: 'Remove AP-1 Fix it from history' }))
    await waitFor(() => expect(api.removeRecentVisit).toHaveBeenCalledWith('w', 'TICKET', 't1'))
    expect(await screen.findByRole('link', { name: /AP-1 Fix it/ })).toBeTruthy()
  })

  it('hides a row that can no longer be opened, with a notice, and stays on the page', async () => {
    api.recordRecentVisit.mockRejectedValue(new ApiError(404, 'not_found', 'gone'))
    page()
    fireEvent.click(await screen.findByRole('link', { name: /AP-1 Fix it/ }))
    await waitFor(() => expect(screen.queryByRole('link', { name: /AP-1 Fix it/ })).toBeNull())
    expect(screen.getByTestId('where').textContent).toBe('/w/w/recent')
    expect(screen.getByRole('link', { name: /Notes/ })).toBeTruthy()
  })

  it('opens a row that can be opened after the server has checked it again', async () => {
    page()
    fireEvent.click(await screen.findByRole('link', { name: /Notes/ }))
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/w/w/docs'))
    expect(api.recordRecentVisit).toHaveBeenCalledWith('DOC', 'd1')
  })

  it('clears everything only after the person confirms', async () => {
    api.clearRecentVisits.mockResolvedValue({ removed: 2 })
    page()
    fireEvent.click(await screen.findByRole('button', { name: 'Clear history' }))
    expect(api.clearRecentVisits).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole('button', { name: 'Clear all' }))
    await waitFor(() => expect(api.clearRecentVisits).toHaveBeenCalledWith('w'))
  })

  it('says when recording is paused and resumes it', async () => {
    api.getRecentVisitSettings.mockResolvedValue(settings({ enabled: false }))
    api.setRecentVisitSettings.mockResolvedValue({ ...settings(), removed: 0 })
    page()
    expect(await screen.findByText(/Visit history is paused/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
    await waitFor(() => expect(api.setRecentVisitSettings).toHaveBeenCalledWith('w', { enabled: true }))
  })

  it('reads the next page by cursor', async () => {
    api.getRecentVisits.mockResolvedValueOnce({ items: [visit('DOC', 'd1', 'First')], nextCursor: 'c1' })
    api.getRecentVisits.mockResolvedValueOnce({ items: [visit('DOC', 'd2', 'Second')], nextCursor: null })
    page()
    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }))
    expect(await screen.findByRole('link', { name: /Second/ })).toBeTruthy()
    expect(api.getRecentVisits).toHaveBeenLastCalledWith('w', { kind: undefined, cursor: 'c1', limit: 50 })
  })
})

describe('Recent visits setting', () => {
  function settingsPage() {
    renderWithProviders(<RecentSettings workspaceId="w" />, { route: '/w/w/settings/recent', path: '/w/:workspaceId/settings/recent' })
  }

  it('stops and resumes recording', async () => {
    api.setRecentVisitSettings.mockResolvedValue({ ...settings({ enabled: false }), removed: 0 })
    settingsPage()
    fireEvent.click(await screen.findByRole('switch', { name: 'Keep a visit history' }))
    await waitFor(() => expect(api.setRecentVisitSettings).toHaveBeenCalledWith('w', { enabled: false }))
  })

  it('asks before a shorter retention and says how many records go', async () => {
    api.previewRecentVisitRetention.mockResolvedValue({ count: 12 })
    api.setRecentVisitSettings.mockResolvedValue({ ...settings({ retentionDays: 30 }), removed: 12 })
    settingsPage()
    fireEvent.click(await screen.findByRole('radio', { name: '30 days' }))
    expect(await screen.findByText(/12 visits older than 30 days are removed now/)).toBeTruthy()
    expect(api.setRecentVisitSettings).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole('button', { name: 'Shorten' }))
    await waitFor(() => expect(api.setRecentVisitSettings).toHaveBeenCalledWith('w', { retentionDays: 30 }))
  })

  it('asks only about the retention chosen last, however late the earlier count comes (PFI-359)', async () => {
    let release = () => {}
    api.previewRecentVisitRetention.mockImplementation((_workspace: string, days: number) => days === 30
      ? new Promise((resolve) => { release = () => resolve({ count: 12 }) })
      : Promise.resolve({ count: 3 }))
    api.setRecentVisitSettings.mockResolvedValue({ ...settings({ retentionDays: 7 }), removed: 3 })
    settingsPage()
    fireEvent.click(await screen.findByRole('radio', { name: '30 days' }))
    fireEvent.click(screen.getByRole('radio', { name: '7 days' }))
    expect(await screen.findByText(/3 visits older than 7 days are removed now/)).toBeTruthy()
    await act(async () => release())
    expect(screen.getByText(/3 visits older than 7 days are removed now/)).toBeTruthy()
    expect(screen.queryByText(/older than 30 days/)).toBeNull()
  })

  it('does not ask about a shorter retention on top of the question about clearing (PFI-359)', async () => {
    let release = () => {}
    api.previewRecentVisitRetention.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ count: 12 }) }))
    settingsPage()
    fireEvent.click(await screen.findByRole('radio', { name: '30 days' }))
    fireEvent.click(screen.getByRole('button', { name: 'Clear all visit history' }))
    const question = await screen.findByRole('dialog')
    await act(async () => release())
    expect(screen.getAllByRole('dialog')).toEqual([question])
    expect(screen.queryByText(/older than 30 days/)).toBeNull()
  })

  it('saves a longer retention without asking and says nothing comes back', async () => {
    api.getRecentVisitSettings.mockResolvedValue(settings({ retentionDays: 7 }))
    api.setRecentVisitSettings.mockResolvedValue({ ...settings({ retentionDays: 30 }), removed: 0 })
    settingsPage()
    fireEvent.click(await screen.findByRole('radio', { name: '30 days' }))
    await waitFor(() => expect(api.setRecentVisitSettings).toHaveBeenCalledWith('w', { retentionDays: 30 }))
    expect(api.previewRecentVisitRetention).not.toHaveBeenCalled()
    expect(await screen.findByText(/does not bring back records already removed/)).toBeTruthy()
  })

  it('keeps the old value and says so when saving fails', async () => {
    api.setRecentVisitSettings.mockRejectedValue(new Error('down'))
    settingsPage()
    const toggle = await screen.findByRole('switch', { name: 'Keep a visit history' })
    fireEvent.click(toggle)
    expect(await screen.findByRole('alert')).toBeTruthy()
    await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(true))
  })
})

describe('recent visits that may no longer be read (PFI-241)', () => {
  it('leave with the pages read after the first', async () => {
    api.getRecentVisits.mockImplementation((_w: string, query: { cursor?: string }) => Promise.resolve(query.cursor
      ? { items: [visit('DOC', 'd2', 'From the second page')], nextCursor: null }
      : { items: [visit('TICKET', 't1', 'AP-1 Fix it')], nextCursor: 'next' }))
    const client = createQueryClient()
    renderWithProviders(<RecentPage />, { route: '/w/w/recent', path: '/w/:workspaceId/recent', client })
    fireEvent.click(await screen.findByRole('button', { name: /more/i }))
    expect(await screen.findByText('From the second page')).toBeTruthy()
    api.getRecentVisits.mockRejectedValue(new ApiError(403, 'forbidden', 'forbidden'))
    await act(async () => { await client.invalidateQueries({ queryKey: ['recent-visits'] }); await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(screen.queryByText('AP-1 Fix it')).toBeNull()
    expect(screen.queryByText('From the second page')).toBeNull()
  })
})
