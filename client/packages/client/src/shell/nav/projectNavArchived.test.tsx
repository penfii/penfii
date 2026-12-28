import { cleanup, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Channel, Project } from '@penfii/contracts'

const api = vi.hoisted(() => ({ getSpace: vi.fn(), getFavorites: vi.fn(), getPeople: vi.fn(), listPeople: vi.fn(), me: vi.fn(), listWorkspaces: vi.fn() }))
vi.mock('../../api', () => ({ api }))
vi.mock('../../modules/docs/LazyDocTree', () => ({ LazyDocTree: () => createElement('p', null, 'DOCS'), preloadDocTree: () => undefined }))
vi.mock('../../modules/personal/SavedButtons', () => ({ FavoriteButton: () => null }))
vi.mock('../create', () => ({ useCreate: () => () => undefined }))

import { ProjectNav } from './ProjectNav'
import { renderWithProviders } from '../../test/renderWithProviders'

const at = '2026-12-01T09:00:00Z'
const channel = (id: string, name: string, extra: object = {}) => ({ id, name, conversationId: `conv-${id}`, projectId: 'p', unreadCount: 0, ...extra }) as unknown as Channel
const project = (extra: object = {}) => ({ id: 'p', workspaceId: 'w', name: 'Old', teamIds: [], participating: true, ...extra }) as unknown as Project

function nav(channels: Channel[], projectRecord: Project) {
  return renderWithProviders(
    <ProjectNav workspaceId="w" projectId="p" channels={channels} canCreate={false} projectCanManage={false} participating projectRecord={projectRecord} />,
    { route: '/w/w/projects/p' },
  )
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('penfii.locale', 'ko-KR')
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.getFavorites.mockResolvedValue([])
  api.getPeople.mockResolvedValue([])
  api.listPeople.mockResolvedValue([])
  api.me.mockResolvedValue({ id: 'u1' })
  api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'W', role: 'MEMBER' }])
})
afterEach(cleanup)

// The sidebar of an archived Project lists every channel of it in the archived group, so the active list is empty. It must not say
// "no channels you can see" next to a group that lists them (PFI-178).
describe('The channels of a Project in the sidebar (PFI-178)', () => {
  it('shows the archived group and not "no channels you can see" while the channels are archived', () => {
    nav([channel('c1', 'general'), channel('c2', 'retro')], project({ archivedAt: at }))
    expect(screen.getByRole('button', { name: /보관된 채널 2/ })).toBeTruthy()
    expect(screen.queryByText(/볼 수 있는 채널이 없습니다/)).toBeNull()
  })

  it('shows the archived group for one archived channel of an active Project, with its active channels listed', () => {
    nav([channel('c1', 'general'), channel('c2', 'retro', { archivedAt: at })], project())
    expect(screen.getByRole('button', { name: /보관된 채널 1/ })).toBeTruthy()
    expect(screen.getByText('general')).toBeTruthy()
    expect(screen.queryByText(/볼 수 있는 채널이 없습니다/)).toBeNull()
  })

  it('keeps "no channels you can see" for a Project that has none at all', () => {
    nav([], project())
    expect(screen.getByText(/볼 수 있는 채널이 없습니다/)).toBeTruthy()
  })
})

// ops 3-O-2: before the space is read there is no list to call empty.
describe('The channels of a Project whose list is not read yet', () => {
  const unread = (channelsUnread: 'loading' | 'failed') => renderWithProviders(
    <ProjectNav workspaceId="w" projectId="p" channels={[]} channelsUnread={channelsUnread} canCreate={false} projectCanManage={false} participating />,
    { route: '/w/w/projects/p' },
  )

  it('says loading, or nothing after a failure, never "no channels"', () => {
    unread('loading')
    expect(screen.queryByText(/볼 수 있는 채널이 없습니다/)).toBeNull()
    expect(screen.getByText('불러오는 중')).toBeTruthy()
    cleanup()
    unread('failed')
    expect(screen.queryByText(/볼 수 있는 채널이 없습니다/)).toBeNull()
  })
})
