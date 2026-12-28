import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { queryKeys } from '../data/queryKeys'

const api = vi.hoisted(() => ({ getSpace: vi.fn(), listWorkspaces: vi.fn(), getFavorites: vi.fn() }))
const open = vi.hoisted(() => vi.fn())
vi.mock('../api', () => ({ api }))
vi.mock('./create', () => ({ useCreate: () => open }))

import { ContextSidebar } from './ContextSidebar'
import { renderWithProviders } from '../test/renderWithProviders'

function mount(path: string, section: string) {
  return renderWithProviders(
    <Routes>
      <Route path="/w/:workspaceId/projects/:projectId/*" element={<ContextSidebar workspaceId="w" section={section} />} />
      <Route path="/w/:workspaceId/*" element={<ContextSidebar workspaceId="w" section={section} />} />
    </Routes>,
    { route: path },
  ).client
}

const workspaces = (role: string) => [{ id: 'w', name: 'Ourspace', role }]
const space = (canManage: boolean) => ({
  teams: [],
  projects: [{ id: 'p1', name: 'Penfii App', teamIds: [], participating: true, canManage }],
  channels: [],
  dms: [],
})

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.getFavorites.mockResolvedValue([])
})
afterEach(() => {
  cleanup()
  open.mockClear()
})

describe('Create actions follow who the server lets create', () => {
  it.each([
    ['MEMBER', false],
    ['ADMIN', true],
    ['OWNER', true],
  ])('offers a Workspace channel to %s: %s', async (role, offered) => {
    api.listWorkspaces.mockResolvedValue(workspaces(role))
    api.getSpace.mockResolvedValue(space(false))
    const client = mount('/w/w/chat', 'chat')
    await waitFor(() => expect(client.getQueryData(queryKeys.workspaces)).toBeTruthy())
    // The Channels header's "+" (PFI-155): a new channel for who may create one, and a new section for everyone. Alone, a section is
    // started at once (the "+" has nothing to choose from); with a channel too it opens a menu of the two.
    fireEvent.click(await screen.findByRole('button', { name: 'Add a channel or section' }))
    if (offered) {
      await screen.findByRole('menuitem', { name: 'New section' })
      await screen.findByRole('menuitem', { name: 'New channel' })
    } else {
      expect((await screen.findByRole('textbox', { name: 'Section name' })).getAttribute('placeholder')).toBe('Section name')
      expect(screen.queryByRole('menuitem')).toBeNull()
    }
  })

  it('offers a new direct message and a group conversation from the Direct messages header', async () => {
    api.listWorkspaces.mockResolvedValue(workspaces('MEMBER'))
    api.getSpace.mockResolvedValue(space(false))
    mount('/w/w/chat', 'chat')
    fireEvent.click(await screen.findByRole('button', { name: 'Add a direct message' }))
    await screen.findByRole('menuitem', { name: 'New direct message' })
    await screen.findByRole('menuitem', { name: 'New group conversation' })
  })

  it.each([
    [true, true],
    [false, false],
  ])('offers a Project channel to the Project admin only (canManage %s)', async (canManage, offered) => {
    // A Workspace owner who does not manage the Project is not offered it.
    api.listWorkspaces.mockResolvedValue(workspaces('OWNER'))
    api.getSpace.mockResolvedValue(space(canManage))
    const client = mount('/w/w/projects/p1/chat', 'projects')
    await waitFor(() => expect(client.getQueryData(queryKeys.space('w'))).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Create channel' }) !== null).toBe(offered)
  })
})

describe('Creating a Project is offered to a Workspace owner or admin', () => {
  it.each([
    ['MEMBER', false],
    ['ADMIN', true],
    ['OWNER', true],
  ])('offers New project to %s: %s', async (role, offered) => {
    api.listWorkspaces.mockResolvedValue(workspaces(role))
    api.getSpace.mockResolvedValue(space(false))
    const client = mount('/w/w/projects', 'projects')
    await waitFor(() => expect(client.getQueryData(queryKeys.space('w'))).toBeTruthy())
    await waitFor(() => expect(client.getQueryData(queryKeys.workspaces)).toBeTruthy())
    expect(screen.queryByRole('button', { name: /\+ New project/ }) !== null).toBe(offered)
    // Teams are managed from the global Teams, never from the Projects navigation.
    expect(screen.queryByRole('button', { name: 'New team' })).toBeNull()
  })
})
