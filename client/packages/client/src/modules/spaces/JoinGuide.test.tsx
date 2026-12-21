import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { Project } from '@penfii/contracts'

const api = vi.hoisted(() => ({
  getSpace: vi.fn(), me: vi.fn(), getProjectJoinGuide: vi.fn(), createDm: vi.fn(), getDraft: vi.fn(), sendMessage: vi.fn(), getFavorites: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { JoinContactStack, JoinGuideBody, JoinGuidePopover, type DmPrefill } from './JoinGuide'
import { renderWithProviders } from '../../test/renderWithProviders'

const contact = { userId: 'a1', displayName: 'Ada Admin', hasAvatar: false }
const guide = { projectId: 'p1', name: 'Apollo', archived: false, contactScope: 'PROJECT_ADMINS', contacts: [contact, { userId: 'a2', displayName: 'Bo Admin', hasAvatar: false }] }
const fallback = { ...guide, contactScope: 'WORKSPACE_ADMINS', contacts: [{ ...contact, role: 'OWNER' }, { userId: 'a2', displayName: 'Bo Admin', role: 'ADMIN', hasAvatar: false }] }
const dm = (memberIds: string[]) => ({ id: 'd1', conversationId: 'conv-dm', memberIds, peers: [], unreadCount: 0 })

function Landing() {
  const location = useLocation()
  const state = location.state as DmPrefill | null
  return <output data-testid="landing">{location.pathname + '|' + (state?.prefill ?? '') + '|' + (state?.joinNotice ?? '')}</output>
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
  it('lists the Project admins by name and nothing else (no role, no count)', async () => {
    mount()
    expect(await screen.findByText('Ada Admin')).toBeTruthy()
    expect(screen.getByText('Bo Admin')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Project admins' })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /Send a message to/ })).toHaveLength(2)
    expect(screen.queryByText(/Workspace (owner|admin)/)).toBeNull()
    expect(screen.queryByText(/\bmore\b|\+\d/)).toBeNull()
    expect(screen.getByText(/sent only when you check it and press Send/)).toBeTruthy()
  })

  it('names the Workspace admins with their role, and says why, when the Project has none to ask', async () => {
    api.getProjectJoinGuide.mockResolvedValue(fallback)
    mount()
    expect(await screen.findByRole('heading', { name: 'Workspace admins' })).toBeTruthy()
    expect(screen.getByText(/No admin of this Project can be contacted/)).toBeTruthy()
    expect(screen.getByText('Workspace owner')).toBeTruthy()
    expect(screen.getByText('Workspace admin')).toBeTruthy()
  })

  it('shows two neutral rows and a status while loading, and an alert with a retry on failure', async () => {
    api.getProjectJoinGuide.mockReturnValueOnce(new Promise(() => undefined))
    mount()
    expect(screen.getByRole('status').textContent).toContain('Loading the guide')
    cleanup()
    api.getProjectJoinGuide.mockRejectedValueOnce(new ApiError(503, 'unavailable', 'later')).mockResolvedValue(guide)
    mount()
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.queryByText('Ada Admin')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Ada Admin')).toBeTruthy()
  })

  it('marks the pressed button busy and disables the others, so no second DM is made', async () => {
    let release: (value: unknown) => void = () => undefined
    api.createDm.mockReturnValue(new Promise((resolve) => { release = resolve }))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Send a message to Ada Admin' }))
    const pressed = await screen.findByRole('button', { name: 'Send a message to Ada Admin' })
    expect(pressed.getAttribute('aria-busy')).toBe('true')
    expect(pressed.textContent).toBe('Opening…')
    expect((screen.getByRole('button', { name: 'Send a message to Bo Admin' }) as HTMLButtonElement).disabled).toBe(true)
    release(dm(['me', 'a1']))
    await screen.findByTestId('landing')
    expect(api.createDm).toHaveBeenCalledTimes(1)
  })

  it('says the person now takes part (and offers the Project) when the guide is gone and the Space says so', async () => {
    api.getProjectJoinGuide.mockRejectedValue(new ApiError(404, 'not_found', 'gone'))
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p1', name: 'Apollo', participating: true, teamIds: [] }], channels: [], dms: [] })
    mount()
    expect(await screen.findByText('You are now part of this Project.')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Open Project' }).getAttribute('href')).toBe('/w/w/projects/p1')
  })

  it('shows the plain not found when the guide is gone and the person still does not take part (trashed)', async () => {
    api.getProjectJoinGuide.mockRejectedValue(new ApiError(404, 'not_found', 'gone'))
    api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
    mount()
    expect(await screen.findByText('Not found')).toBeTruthy()
    expect(screen.queryByText('Ada Admin')).toBeNull()
  })

  it('opens the DM with the sentence prefilled and sends nothing', async () => {
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Send a message to Ada Admin' }))
    const landing = await screen.findByTestId('landing')
    expect(landing.textContent).toBe("/w/w/c/conv-dm|I would like to ask how to join the 'Apollo' Project. |inserted")
    expect(api.createDm).toHaveBeenCalledWith('w', { userIds: ['me', 'a1'] })
    expect(api.sendMessage).not.toHaveBeenCalled()
  })

  it('uses the DM that exists, and leaves a draft already written there alone', async () => {
    api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [dm(['a1', 'me'])] })
    api.getDraft.mockResolvedValue({ payload: { body: 'half a thought' } })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Send a message to Ada Admin' }))
    expect((await screen.findByTestId('landing')).textContent).toBe('/w/w/c/conv-dm||kept')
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

describe('The admins on a list row (PFI-171)', () => {
  const project = (names: string[]): Pick<Project, 'joinContacts'> => ({ joinContacts: { contactScope: 'PROJECT_ADMINS', contacts: names.map((name, index) => ({ userId: `u${String(index)}`, displayName: name, hasAvatar: false })) } })

  it('names each avatar by the display name, in the order given, and never counts or hides more', () => {
    renderWithProviders(<JoinContactStack project={project(['Ada', 'Bo', 'Cy'])} />)
    const stack = screen.getByRole('list', { name: 'Admins' })
    const names = within(stack).getAllByRole('listitem').map((item) => within(item).getByText(/^(Ada|Bo|Cy)$/).textContent)
    expect(names).toEqual(['Ada', 'Bo', 'Cy'])
    expect(screen.queryByText(/\+\d|more|외/)).toBeNull()
  })

  it('shows no stack for a Project without contactable admins (the guide then falls back to the Workspace admins)', () => {
    const { container } = renderWithProviders(<JoinContactStack project={{}} />)
    expect(container.textContent).toBe('')
  })

  it('opens the same guide in a dialog named after the Project, and Esc closes it and returns the focus to the button', async () => {
    renderWithProviders(<JoinGuidePopover workspaceId="w" projectId="p1" projectName="Apollo" />, { route: '/w/w/projects' })
    const button = screen.getByRole('button', { name: 'How to ask to join' })
    fireEvent.click(button)
    const dialog = await screen.findByRole('dialog', { name: 'Joining Apollo' })
    expect(await within(dialog).findByText('Ada Admin')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.activeElement).toBe(button)
  })
})
