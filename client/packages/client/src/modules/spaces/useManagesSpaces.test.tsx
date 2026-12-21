import { screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getSpace: vi.fn(), listSpaceTrash: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { renderWithProviders } from '../../test/renderWithProviders'
import { useManagesSpaces } from './useWorkspaceRole'

function Probe() {
  return <p>{useManagesSpaces('w') ? 'manages' : 'does not manage'}</p>
}

const space = (projects: object[]) => ({ projects, channels: [], teams: [] })

describe('useManagesSpaces (PFI-194)', () => {
  beforeEach(() => {
    api.getSpace.mockReset()
    api.listSpaceTrash.mockReset()
  })

  it('is true for a person who runs a live Project, without reading the trash', async () => {
    api.getSpace.mockResolvedValue(space([{ id: 'p', canManage: true }]))
    renderWithProviders(<Probe />)
    expect(await screen.findByText('manages')).toBeTruthy()
    expect(api.listSpaceTrash).not.toHaveBeenCalled()
  })

  it('is true for a person whose only Project is in the trash, because the server lists it for them', async () => {
    api.getSpace.mockResolvedValue(space([{ id: 'p', canManage: false }]))
    api.listSpaceTrash.mockResolvedValue([{ kind: 'PROJECT', id: 'gone' }])
    renderWithProviders(<Probe />)
    await waitFor(() => expect(screen.getByText('manages')).toBeTruthy())
  })

  it('is false for a person with nothing to run and nothing in the trash that is theirs', async () => {
    api.getSpace.mockResolvedValue(space([{ id: 'p', canManage: false }]))
    api.listSpaceTrash.mockResolvedValue([])
    renderWithProviders(<Probe />)
    await waitFor(() => expect(api.listSpaceTrash).toHaveBeenCalled())
    expect(screen.getByText('does not manage')).toBeTruthy()
  })
})
