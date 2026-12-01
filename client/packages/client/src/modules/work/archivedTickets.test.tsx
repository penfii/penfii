import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ listProjectArchive: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { ArchivedTickets } from './ArchivedTickets'
import { renderWithProviders } from '../../test/renderWithProviders'

const row = (key: string, title: string, kind = 'TASK', trashed = false) => ({ id: key, key, title, hierarchyKind: kind, archivedAt: '2026-11-01T00:00:00Z', archivedBy: null, archivedByName: 'felix', trashed })
const page = (items: ReturnType<typeof row>[], nextCursor: string | null, matched: number, total = matched) => ({ items, nextCursor, matched, total })

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.listProjectArchive.mockReset()
})
afterEach(cleanup)

describe('Archived tickets list', () => {
  const mount = (onOpen = vi.fn()) => renderWithProviders(<ArchivedTickets projectId="p" onOpen={onOpen} onClose={() => undefined} />)
  const keys = () => screen.getAllByRole('button', { name: /^PEN-/ }).map((button) => button.textContent?.split(' ')[0])
  const lastQuery = () => api.listProjectArchive.mock.calls.at(-1)?.[1] as Record<string, unknown>

  it('asks the server for the search, kind and sort over the whole archive and shows its counts, not the loaded rows', async () => {
    api.listProjectArchive.mockResolvedValue(page([row('PEN-10', 'New feature epic', 'EPIC'), row('PEN-3', 'Fix login', 'SUBTASK', true)], 'next', 640))
    const onOpen = vi.fn()
    mount(onOpen)
    await screen.findByText('Fix login')
    expect(api.listProjectArchive).toHaveBeenCalledWith('p', { q: undefined, kind: undefined, sort: 'recent', cursor: undefined, limit: 100 })
    expect(screen.getByText('640 of 640')).toBeTruthy()
    expect(screen.getByText('Restore it from the trash', { exact: false })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Sort'), { target: { value: 'key' } })
    await waitFor(() => expect(lastQuery()).toMatchObject({ sort: 'key', cursor: undefined }))
    api.listProjectArchive.mockResolvedValue(page([row('PEN-10', 'New feature epic', 'EPIC')], null, 1, 640))
    fireEvent.change(screen.getByLabelText('Kind'), { target: { value: 'EPIC' } })
    fireEvent.change(screen.getByLabelText('Search archived tickets'), { target: { value: '  pen-10 ' } })
    await waitFor(() => expect(lastQuery()).toMatchObject({ q: 'pen-10', kind: 'EPIC', sort: 'key' }))
    expect(await screen.findByText('1 of 640')).toBeTruthy()
    expect(keys()).toEqual(['PEN-10'])
    fireEvent.click(screen.getByRole('button', { name: /PEN-10/ }))
    expect(onOpen).toHaveBeenCalledWith('PEN-10')
    api.listProjectArchive.mockResolvedValue(page([], null, 0, 640))
    fireEvent.change(screen.getByLabelText('Search archived tickets'), { target: { value: 'zzz' } })
    expect(await screen.findByText('No tickets match.')).toBeTruthy()
  })

  it('loads the next page with the cursor, keeps what was loaded when a page fails, and retries it', async () => {
    api.listProjectArchive.mockImplementation((_project: string, query: { cursor?: string }) => {
      if (!query.cursor) return Promise.resolve(page([row('PEN-1', 'First')], 'c1', 3))
      if (query.cursor === 'c1') return Promise.resolve(page([row('PEN-2', 'Second')], 'c2', 3))
      return Promise.reject(new Error('offline'))
    })
    mount()
    await screen.findByText('First')
    // The list is its own scroll area, reachable by keyboard.
    expect(screen.getByRole('region', { name: 'Archived ticket list' }).getAttribute('tabindex')).toBe('0')
    fireEvent.click(screen.getByRole('button', { name: 'Show more (1 of 3 shown)' }))
    expect(await screen.findByText('Second')).toBeTruthy()
    expect(api.listProjectArchive).toHaveBeenLastCalledWith('p', expect.objectContaining({ cursor: 'c1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Show more (2 of 3 shown)' }))
    expect(await screen.findByText('Could not load more archived tickets.')).toBeTruthy()
    expect(keys()).toEqual(['PEN-1', 'PEN-2'])
    api.listProjectArchive.mockImplementation(() => Promise.resolve(page([row('PEN-3', 'Third')], null, 3)))
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Third')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Show more/ })).toBeNull()
  })

  it('has an empty state, and a retry when the first page fails', async () => {
    api.listProjectArchive.mockResolvedValue(page([], null, 0))
    mount()
    expect(await screen.findByText('No archived tickets')).toBeTruthy()
    expect(screen.queryByLabelText('Search archived tickets')).toBeNull()
    cleanup()
    api.listProjectArchive.mockRejectedValueOnce(new Error('offline'))
    api.listProjectArchive.mockResolvedValueOnce(page([row('PEN-1', 'Back')], null, 1))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }, { timeout: 5000 }))
    expect(await screen.findByText('Back')).toBeTruthy()
  })
})
