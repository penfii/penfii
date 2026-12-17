import { cleanup, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getSpace: vi.fn(), getDocTree: vi.fn(), getDocs: vi.fn() }))
vi.mock('../api', () => ({ api }))
vi.mock('./create', () => ({ useCreate: () => () => undefined }))

import { ContextSidebar } from './ContextSidebar'
import { renderWithProviders } from '../test/renderWithProviders'

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getDocTree.mockResolvedValue({ items: [] })
  api.getDocs.mockResolvedValue({ items: [] })
})
afterEach(cleanup)

// PFI-156: a Project in the trash is not in the Space. Its link opens the "in the trash" notice; the side list must not
// read the Project's documents (the server answers "not found" and the browser reports an error).
describe('the side list on the link of a Project that the Space does not list', () => {
  it('offers only the way back and asks for nothing of the Project', async () => {
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'other', name: 'Other', participating: true }], channels: [], dms: [] })
    renderWithProviders(<ContextSidebar workspaceId="w" section="projects" />, { route: '/w/w/projects/gone', path: '/w/:workspaceId/projects/:projectId' })
    await waitFor(() => expect(api.getSpace).toHaveBeenCalled())
    expect(await screen.findByRole('link', { name: 'Projects' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Documents|Chat/ })).toBeNull()
    expect(api.getDocTree).not.toHaveBeenCalled()
    expect(api.getDocs).not.toHaveBeenCalled()
  })

  it('asks for nothing of the Project before the Space has answered either (a cold load of its link)', async () => {
    api.getSpace.mockReturnValue(new Promise(() => undefined))
    renderWithProviders(<ContextSidebar workspaceId="w" section="projects" />, { route: '/w/w/projects/gone', path: '/w/:workspaceId/projects/:projectId' })
    await waitFor(() => expect(api.getSpace).toHaveBeenCalled())
    expect(await screen.findByRole('link', { name: 'Projects' })).toBeTruthy()
    expect(api.getDocTree).not.toHaveBeenCalled()
  })
})
