import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({
  getSpace: vi.fn(), projectLifecycle: vi.fn(), getProjectBoard: vi.fn(), getDocTree: vi.fn(), listAutomationRules: vi.fn(),
  getProjectPlanning: vi.fn(), getProjectPermissions: vi.fn(), getFavorites: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { ProjectLifecycleCard } from './ProjectLifecycleCard'
import { renderWithProviders } from '../../test/renderWithProviders'

const space = (project: object = {}) => ({
  teams: [],
  projects: [{ id: 'p1', workspaceId: 'w', name: 'Apollo', teamIds: [], participating: true, canManage: true, archivedAt: null, ...project }],
  channels: [{ id: 'c1', projectId: 'p1', name: 'general' }, { id: 'c2', projectId: 'p1', name: 'ops', archivedAt: '2026-11-01T00:00:00Z' }],
  dms: [],
})
const state = (kind: string) => ({ kind: 'PROJECT', id: 'p1', archivedAt: kind === 'ARCHIVED' ? '2026-12-02T00:00:00Z' : null, archivedBy: null, trashedAt: null, trashedBy: null })

function mount() {
  return renderWithProviders(<ProjectLifecycleCard workspaceId="w" projectId="p1" />, { route: '/w/w/projects/p1/settings' })
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.getSpace.mockResolvedValue(space())
  api.getProjectBoard.mockResolvedValue({ columns: [{ ticketCount: 5 }, { ticketCount: 2 }], states: [], canEdit: true })
  api.getDocTree.mockResolvedValue([{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }])
  api.listAutomationRules.mockResolvedValue({ rules: [{ state: 'ACTIVE' }, { state: 'PAUSED' }] })
  api.getProjectPlanning.mockResolvedValue({ sprints: [{ name: 'Sprint 7', state: 'ACTIVE' }] })
  api.getProjectPermissions.mockResolvedValue({ members: [{}, {}, {}] })
  api.getFavorites.mockResolvedValue([])
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('The Archive and delete card of a Project (PFI-156)', () => {
  it('asks first, names what changes with the counts, and archives from the state it showed', async () => {
    api.projectLifecycle.mockResolvedValue(state('ARCHIVED'))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Archive Project' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText("Archive the 'Apollo' Project?")).toBeTruthy()
    // Tickets 7, Docs 3, channels 2: counted from what the person sees.
    await waitFor(() => expect(within(dialog).getByText('Tickets: 7 · Docs: 3 · Channels: 2')).toBeTruthy())
    expect(api.projectLifecycle).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Archive Project' }))
    await waitFor(() => expect(api.projectLifecycle).toHaveBeenCalledTimes(1))
    const [id, command, options] = api.projectLifecycle.mock.calls[0] as [string, string, { expectedState: string; idempotencyKey: string }]
    expect([id, command, options.expectedState]).toEqual(['p1', 'archive', 'ACTIVE'])
    expect(options.idempotencyKey.length).toBeGreaterThan(8)
  })

  it('leaves the screen as soon as the Project is in the trash, before any list is read again', async () => {
    api.projectLifecycle.mockResolvedValue({ ...state('ACTIVE'), trashedAt: '2026-12-02T00:00:00Z' })
    api.getSpace.mockResolvedValueOnce(space())
    // Every read after the command stays unanswered: the card must already be gone while they are open.
    api.getSpace.mockReturnValue(new Promise(() => undefined))
    renderWithProviders(<ProjectLifecycleCard workspaceId="w" projectId="p1" />, { route: '/w/w/projects/p1/settings', path: '/w/:workspaceId/projects/:projectId/settings' })
    fireEvent.click(await screen.findByRole('button', { name: 'Move to the trash' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Move to the trash' }))
    await waitFor(() => expect(api.projectLifecycle).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Move to the trash' })).toBeNull())
  })

  it('runs nothing when the confirmation is cancelled', async () => {
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Archive Project' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }))
    expect(api.projectLifecycle).not.toHaveBeenCalled()
  })

  it('says so when the state moved meanwhile and does not overwrite it', async () => {
    api.projectLifecycle.mockRejectedValue(new ApiError(409, 'state_changed', 'x'))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Archive Project' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Archive Project' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(api.projectLifecycle).toHaveBeenCalledTimes(1)
  })

  it('offers Unarchive, which runs at once from ARCHIVED, for an archived Project', async () => {
    api.getSpace.mockResolvedValue(space({ archivedAt: '2026-12-02T00:00:00Z' }))
    api.projectLifecycle.mockResolvedValue(state('ACTIVE'))
    mount()
    expect(screen.queryByRole('button', { name: 'Archive Project' })).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: 'Unarchive' }))
    await waitFor(() => expect(api.projectLifecycle).toHaveBeenCalledTimes(1))
    expect(api.projectLifecycle.mock.calls[0]?.[1]).toBe('unarchive')
    expect((api.projectLifecycle.mock.calls[0]?.[2] as { expectedState: string }).expectedState).toBe('ARCHIVED')
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
