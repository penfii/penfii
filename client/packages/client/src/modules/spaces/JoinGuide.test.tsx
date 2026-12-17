import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({
  getSpace: vi.fn(), me: vi.fn(), getProjectJoinGuide: vi.fn(), createDm: vi.fn(), getDraft: vi.fn(), sendMessage: vi.fn(), getFavorites: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { JoinGuideBody, type DmPrefill } from './JoinGuide'
import { renderWithProviders } from '../../test/renderWithProviders'

const contact = { userId: 'a1', displayName: 'Ada Admin', role: 'OWNER', hasAvatar: false }
const guide = { projectId: 'p1', name: 'Apollo', archived: false, contacts: [contact, { userId: 'a2', displayName: 'Bo Admin', role: 'ADMIN', hasAvatar: false }] }
const dm = (memberIds: string[]) => ({ id: 'd1', conversationId: 'conv-dm', memberIds, peers: [], unreadCount: 0 })

function Landing() {
  const location = useLocation()
  const state = location.state as DmPrefill | null
  return <output data-testid="landing">{location.pathname + '|' + (state?.prefill ?? '')}</output>
}

function mount() {
  return renderWithProviders(
    <Routes>
      <Route path="/w/:workspaceId/projects/:projectId" element={<JoinGuideBody workspaceId="w" projectId="p1" projectName="Apollo" />} />
      <Route path="/w/:workspaceId/c/:conversationId" element={<Landing />} />
    </Routes>,
    { route: '/w/w/projects/p1' },
  )
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockResolvedValue({ id: 'me' })
  api.getProjectJoinGuide.mockResolvedValue(guide)
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.createDm.mockResolvedValue(dm(['me', 'a1']))
  api.getDraft.mockResolvedValue(null)
  api.getFavorites.mockResolvedValue([])
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('The access guide of a Project the person is not in (PFI-124)', () => {
  it('lists the Workspace admins and nothing else', async () => {
    mount()
    expect(await screen.findByText('Ada Admin')).toBeTruthy()
    expect(screen.getByText('Bo Admin')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /Send a message to/ })).toHaveLength(2)
  })

  it('opens the DM with the sentence prefilled and sends nothing', async () => {
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Send a message to Ada Admin' }))
    const landing = await screen.findByTestId('landing')
    expect(landing.textContent).toBe("/w/w/c/conv-dm|I would like to ask how to join the 'Apollo' Project. ")
    expect(api.createDm).toHaveBeenCalledWith('w', { userIds: ['me', 'a1'] })
    expect(api.sendMessage).not.toHaveBeenCalled()
  })

  it('uses the DM that exists, and leaves a draft already written there alone', async () => {
    api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [dm(['a1', 'me'])] })
    api.getDraft.mockResolvedValue({ payload: { body: 'half a thought' } })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Send a message to Ada Admin' }))
    expect((await screen.findByTestId('landing')).textContent).toBe('/w/w/c/conv-dm|')
    expect(api.createDm).not.toHaveBeenCalled()
  })

  it('says so when the person cannot be messaged, and reads the list again', async () => {
    api.createDm.mockRejectedValue(new ApiError(403, 'forbidden', 'no'))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Send a message to Ada Admin' }))
    expect(await screen.findByText('You cannot message this person right now.')).toBeTruthy()
    await waitFor(() => expect(api.getProjectJoinGuide.mock.calls.length).toBeGreaterThan(1))
  })

  it('offers a retry when the window could not be opened for another reason', async () => {
    api.createDm.mockRejectedValue(new ApiError(503, 'unavailable', 'later'))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Send a message to Ada Admin' }))
    expect(await screen.findByText(/Could not open the message window/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })
})
