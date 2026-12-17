import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ listSpaceTrash: vi.fn(), projectLifecycle: vi.fn(), channelLifecycle: vi.fn(), getSpace: vi.fn(), getFavorites: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { SpaceTrashScreen } from './SpaceTrashScreen'
import { renderWithProviders } from '../../test/renderWithProviders'

const item = (over: object) => ({
  kind: 'PROJECT', id: 'p1', name: 'Apollo', ticketPrefix: 'APO', visibility: null, projectId: null, projectName: null,
  trashedAt: '2026-12-03T09:00:00Z', trashedBy: 'u1', trashedByName: 'Ada', restoresTo: 'ACTIVE', ...over,
})
const items = [
  item({}),
  item({ id: 'p2', name: 'Borealis', ticketPrefix: 'BOR', trashedAt: '2026-12-01T09:00:00Z', restoresTo: 'ARCHIVED' }),
  item({ kind: 'CHANNEL', id: 'c1', name: 'ops', ticketPrefix: null, visibility: 'PUBLIC', projectId: 'p9', projectName: 'Zephyr', trashedAt: '2026-12-02T09:00:00Z' }),
]
const lifecycle = { kind: 'PROJECT', archivedAt: null, trashedAt: null }

function mount() {
  return renderWithProviders(<SpaceTrashScreen workspaceId="w" />, { route: '/w/w/settings/space-trash' })
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.listSpaceTrash.mockResolvedValue(items)
  api.projectLifecycle.mockResolvedValue(lifecycle)
  api.channelLifecycle.mockResolvedValue(lifecycle)
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.getFavorites.mockResolvedValue([])
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('The trash of Projects and channels (PFI-156)', () => {
  it('lists what the server gave, newest first, with who moved it and where a restore returns it', async () => {
    mount()
    const rows = await screen.findAllByRole('listitem')
    expect(rows.map((row) => row.querySelector('strong')?.textContent)).toEqual(['Apollo', '# ops', 'Borealis'])
    expect(rows[2]?.textContent).toContain('archived')
  })

  it('filters by name and kind, and says when nothing matches', async () => {
    mount()
    await screen.findByText('Apollo')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search by name' }), { target: { value: 'zzz' } })
    expect(await screen.findByText('Nothing found.')).toBeTruthy()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search by name' }), { target: { value: 'bor' } })
    expect(screen.getByText('Borealis')).toBeTruthy()
    expect(screen.queryByText('Apollo')).toBeNull()
  })

  it('restores one item without asking, from the TRASHED state', async () => {
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Restore Apollo' }))
    await waitFor(() => expect(api.projectLifecycle).toHaveBeenCalledTimes(1))
    expect(api.projectLifecycle.mock.calls[0]?.slice(0, 2)).toEqual(['p1', 'restore-from-trash'])
    expect((api.projectLifecycle.mock.calls[0]?.[2] as { expectedState: string }).expectedState).toBe('TRASHED')
  })

  it('restores the chosen ones one by one and keeps the failed one chosen', async () => {
    api.projectLifecycle.mockImplementation((id: string) => (id === 'p2' ? Promise.reject(new ApiError(409, 'project_not_trashed', 'x')) : Promise.resolve(lifecycle)))
    mount()
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Apollo' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Borealis' }))
    const bar = screen.getByRole('group', { name: '2 selected' })
    fireEvent.click(within(bar).getByRole('button', { name: 'Restore' }))
    expect(await screen.findByText(/Restored 1 of 2/)).toBeTruthy()
    expect(api.projectLifecycle).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('group', { name: '1 selected' })).toBeTruthy()
  })

  it('says the trash is empty, and says so plainly when it cannot be read', async () => {
    api.listSpaceTrash.mockResolvedValueOnce([])
    mount()
    expect(await screen.findByText('The trash is empty.')).toBeTruthy()
    cleanup()
    api.listSpaceTrash.mockRejectedValue(new ApiError(503, 'unavailable', 'x'))
    mount()
    expect(await screen.findByText(/Could not load the trash/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })
})
