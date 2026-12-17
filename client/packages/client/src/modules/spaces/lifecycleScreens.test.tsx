import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { Channel } from '@penfii/contracts'

const api = vi.hoisted(() => ({
  getSpace: vi.fn(), getProjectLifecycle: vi.fn(), getChannelLifecycle: vi.fn(), projectLifecycle: vi.fn(), channelLifecycle: vi.fn(), getFavorites: vi.fn(), getPeople: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { ArchivedChannelsGroup } from '../../shell/nav/ArchivedChannelsGroup'
import { navFoldKey } from '../../shell/layoutPrefs'
import { ChannelReadOnlyBar } from './ArchivedBanner'
import { SpaceUnavailable } from './SpaceUnavailable'
import { renderWithProviders } from '../../test/renderWithProviders'

const at = '2026-12-01T09:00:00Z'
const channel = (id: string, name: string, extra: object = {}) => ({ id, name, conversationId: `conv-${id}`, projectId: null, unreadCount: 4, archivedAt: at, ...extra }) as unknown as Channel

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('penfii.locale', 'en-US')
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.getFavorites.mockResolvedValue([])
  api.getPeople.mockResolvedValue([])
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('The "Archived channels" group of the sidebar (PFI-156)', () => {
  const props = { workspaceId: 'w', place: 'chat', canManageSettings: () => false }

  it('is not there when no readable channel is archived', () => {
    renderWithProviders(<ArchivedChannelsGroup {...props} channels={[]} />, { route: '/w/w/chat' })
    expect(screen.queryByText('Archived channels')).toBeNull()
  })

  it('starts closed, opens on press, and shows no unread count and no create button', () => {
    renderWithProviders(<ArchivedChannelsGroup {...props} channels={[channel('c1', 'old-news'), channel('c2', 'retro')]} />, { route: '/w/w/chat' })
    const toggle = screen.getByRole('button', { name: /Archived channels/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('old-news')).toBeNull()
    fireEvent.click(toggle)
    expect(screen.getByText('old-news')).toBeTruthy()
    expect(screen.getByText('retro')).toBeTruthy()
    // 4 unread messages are not shown for an archived channel; nothing in the group makes a channel.
    expect(screen.queryByText('4')).toBeNull()
    expect(screen.queryByRole('button', { name: /New|Create|\+/ })).toBeNull()
    expect(localStorage.getItem(navFoldKey('w', 'archived:chat'))).toBe('1')
  })
})

describe('The "Archived channels" section is one of the sidebar sections (PFI-156)', () => {
  it('shows the channel the person is on under its folded header, like the other sections', () => {
    const open = { ...channel('c1', 'old-news'), conversationId: 'conv1' }
    renderWithProviders(
      <Routes><Route path="/w/:workspaceId/c/:conversationId" element={<ArchivedChannelsGroup workspaceId="w" place="chat" canManageSettings={() => false} channels={[open, channel('c2', 'retro')]} />} /></Routes>,
      { route: '/w/w/c/conv1' },
    )
    expect(screen.getByRole('button', { name: /Archived channels/ }).getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByText('old-news')).toBeTruthy()
    expect(screen.queryByText('retro')).toBeNull()
  })
})

describe('The read-only bar of a channel (PFI-156)', () => {
  const archived = { id: 'c1', name: 'retro', archivedAt: at, archivedBy: null }

  it('names the Project, with no way to unarchive from here', () => {
    renderWithProviders(<ChannelReadOnlyBar workspaceId="w" channel={archived} by="PROJECT" canChange />, { route: '/w/w/c/x' })
    expect(screen.getByText('The Project is archived, so this channel is read-only.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Unarchive' })).toBeNull()
  })

  it('offers Unarchive to the person who may, and only to them', async () => {
    api.channelLifecycle.mockResolvedValue({ kind: 'CHANNEL' })
    renderWithProviders(<ChannelReadOnlyBar workspaceId="w" channel={archived} by="CHANNEL" canChange />, { route: '/w/w/c/x' })
    fireEvent.click(screen.getByRole('button', { name: 'Unarchive' }))
    await waitFor(() => expect(api.channelLifecycle).toHaveBeenCalledTimes(1))
    expect(api.channelLifecycle.mock.calls[0]?.slice(0, 2)).toEqual(['c1', 'unarchive'])
    cleanup()
    renderWithProviders(<ChannelReadOnlyBar workspaceId="w" channel={archived} by="CHANNEL" canChange={false} />, { route: '/w/w/c/x' })
    expect(screen.queryByRole('button', { name: 'Unarchive' })).toBeNull()
  })
})

describe('A link to a Project that is not in the Space (PFI-156)', () => {
  const lifecycle = (canRestore: boolean, trashed: boolean) => ({
    lifecycle: { kind: 'PROJECT', id: 'p1' }, name: 'Apollo', canRestore,
    trashed: trashed ? { kind: 'PROJECT', id: 'p1', name: 'Apollo', trashedAt: at, trashedByName: 'Ada', restoresTo: 'ACTIVE' } : null,
  })
  const mount = () => renderWithProviders(<SpaceUnavailable kind="PROJECT" id="p1" workspaceId="w" fallback={<p>NOT FOUND</p>} />, { route: '/w/w/projects/p1' })

  it('offers Restore and the trash to someone who may restore it', async () => {
    api.getProjectLifecycle.mockResolvedValue(lifecycle(true, true))
    api.projectLifecycle.mockResolvedValue({ kind: 'PROJECT' })
    mount()
    expect(await screen.findByRole('heading', { name: 'This Project is in the trash' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
    await waitFor(() => expect(api.projectLifecycle).toHaveBeenCalledTimes(1))
    expect(api.projectLifecycle.mock.calls[0]?.[1]).toBe('restore-from-trash')
    expect(within(document.body).getByRole('button', { name: 'View trash' })).toBeTruthy()
  })

  it('restores the Project that a link to its channel is answered with, not the channel', async () => {
    api.getChannelLifecycle.mockResolvedValue(lifecycle(true, true))
    api.projectLifecycle.mockResolvedValue({ kind: 'PROJECT' })
    renderWithProviders(<SpaceUnavailable kind="CHANNEL" id="c9" workspaceId="w" fallback={<p>NOT FOUND</p>} />, { route: '/w/w/c/c9' })
    expect(await screen.findByRole('heading', { name: 'This Project is in the trash' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
    await waitFor(() => expect(api.projectLifecycle).toHaveBeenCalledTimes(1))
    expect(api.projectLifecycle.mock.calls[0]?.slice(0, 2)).toEqual(['p1', 'restore-from-trash'])
    expect(api.channelLifecycle).not.toHaveBeenCalled()
  })

  it.each([
    ['somebody who may not restore it', () => api.getProjectLifecycle.mockResolvedValue(lifecycle(false, true))],
    ['a Project that is not in the trash', () => api.getProjectLifecycle.mockResolvedValue(lifecycle(true, false))],
    ['a Project that is not found', () => api.getProjectLifecycle.mockRejectedValue(new ApiError(404, 'not_found', 'x'))],
  ])('is the usual "not found" for %s, so the trash shows nothing to the others', async (_name, arrange) => {
    arrange()
    mount()
    expect(await screen.findByText('NOT FOUND')).toBeTruthy()
    expect(screen.queryByText('Apollo')).toBeNull()
  })
})
